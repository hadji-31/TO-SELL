-- Tosell — reserve stock when an order is accepted.
--
-- quantity          = stock available to sell right now
-- reserved_quantity = stock held for accepted orders
-- physical stock    = quantity + reserved_quantity
--
-- Acceptance moves stock from available to reserved.
-- Delivery releases the reservation and then create_sale deducts the physical sale.
-- Cancellation releases the reservation back to available.

alter table public.products
  add column if not exists reserved_quantity numeric(12, 3) not null default 0
    check (reserved_quantity >= 0);

alter table public.orders
  add column if not exists stock_reserved boolean not null default false;

-- Release the reservation for every item on an order.
-- Callers must only invoke this when orders.stock_reserved is true.
create or replace function private.order_release_stock(p_order_id uuid)
returns void
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_item record;
  v_product public.products;
begin
  for v_item in
    select oi.product_id, oi.quantity
    from public.order_items oi
    where oi.order_id = p_order_id
  loop
    if v_item.product_id is null then
      continue;
    end if;

    select * into v_product
    from public.products
    where id = v_item.product_id
    for update;

    if v_product.id is null then
      continue;
    end if;

    update public.products
    set quantity = quantity + v_item.quantity,
        reserved_quantity = greatest(0, reserved_quantity - v_item.quantity),
        updated_at = now()
    where id = v_item.product_id;

    insert into public.stock_movements (store_id, product_id, delta, reason, created_by)
    values (v_product.store_id, v_item.product_id, v_item.quantity, 'order_release', auth.uid());
  end loop;
end;
$$;

-- ---------------------------------------------------------------------------
-- Accept: reserve stock, create no invoice, award no points.
-- ---------------------------------------------------------------------------
create or replace function public.confirm_order(
  p_order_id uuid,
  p_paid numeric default null,
  p_pay_method text default 'cash',
  p_redeem_points integer default 0,
  p_due_date date default null,
  p_items jsonb default null,
  p_discount numeric default 0
)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_order public.orders;
  v_item record;
  v_product public.products;
begin
  if auth.uid() is null then
    return jsonb_build_object('ok', false, 'error', 'auth_required');
  end if;

  select * into v_order from public.orders where id = p_order_id for update;

  if v_order.id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found');
  end if;
  if not private.is_store_member(v_order.store_id) then
    return jsonb_build_object('ok', false, 'error', 'forbidden');
  end if;
  if v_order.status <> 'pending' then
    return jsonb_build_object('ok', false, 'error', 'not_pending');
  end if;

  for v_item in
    select oi.product_id, oi.quantity
    from public.order_items oi
    where oi.order_id = v_order.id
  loop
    if v_item.product_id is null then
      return jsonb_build_object('ok', false, 'error', 'product_not_found');
    end if;

    select * into v_product
    from public.products
    where id = v_item.product_id
      and store_id = v_order.store_id
    for update;

    if v_product.id is null then
      return jsonb_build_object('ok', false, 'error', 'product_not_found');
    end if;
    if v_product.quantity < v_item.quantity then
      return jsonb_build_object('ok', false, 'error', 'insufficient_stock');
    end if;

    update public.products
    set quantity = quantity - v_item.quantity,
        reserved_quantity = reserved_quantity + v_item.quantity,
        updated_at = now()
    where id = v_item.product_id;

    insert into public.stock_movements (store_id, product_id, delta, reason, created_by)
    values (v_order.store_id, v_item.product_id, -v_item.quantity, 'order_reserved', auth.uid());
  end loop;

  update public.orders
  set status = 'confirmed',
      confirmed_at = now(),
      confirmed_by = auth.uid(),
      stock_reserved = true
  where id = v_order.id;

  return jsonb_build_object(
    'ok', true,
    'order_code', v_order.order_code,
    'status', 'confirmed',
    'total', v_order.total,
    'invoice_id', null
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- Complete: release the reservation, then run the final sale.
-- ---------------------------------------------------------------------------
create or replace function public.complete_order(
  p_order_id uuid,
  p_paid numeric default null,
  p_pay_method text default 'cash',
  p_redeem_points integer default 0,
  p_due_date date default null,
  p_items jsonb default null,
  p_discount numeric default 0
)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_order public.orders;
  v_existing_invoice public.invoices;
  v_items jsonb;
  v_result jsonb;
  v_accepted_at timestamptz;
begin
  if auth.uid() is null then
    return jsonb_build_object('ok', false, 'error', 'auth_required');
  end if;

  select * into v_order from public.orders where id = p_order_id for update;

  if v_order.id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found');
  end if;
  if not private.is_store_member(v_order.store_id) then
    return jsonb_build_object('ok', false, 'error', 'forbidden');
  end if;

  v_accepted_at := v_order.confirmed_at;

  if v_order.status = 'completed' or v_order.invoice_id is not null then
    return jsonb_build_object(
      'ok', true,
      'duplicate', true,
      'order_code', v_order.order_code,
      'status', 'completed',
      'invoice_id', v_order.invoice_id
    );
  end if;

  if v_order.status <> 'confirmed' then
    return jsonb_build_object('ok', false, 'error', 'not_accepted');
  end if;

  -- If a deterministic invoice already exists, the sale was already recorded.
  select * into v_existing_invoice
  from public.invoices
  where id = v_order.id
    and store_id = v_order.store_id;

  if v_existing_invoice.id is not null then
    update public.orders
    set status = 'completed',
        invoice_id = v_existing_invoice.id,
        confirmed_at = coalesce(v_accepted_at, confirmed_at),
        completed_at = coalesce(completed_at, now()),
        completed_by = coalesce(completed_by, auth.uid()),
        stock_reserved = false
    where id = v_order.id;

    return jsonb_build_object(
      'ok', true,
      'duplicate', true,
      'order_code', v_order.order_code,
      'status', 'completed',
      'invoice_id', v_existing_invoice.id,
      'invoice_number', v_existing_invoice.invoice_number
    );
  end if;

  if v_order.stock_reserved then
    perform private.order_release_stock(v_order.id);
    update public.orders set stock_reserved = false where id = v_order.id;
  end if;

  v_items := coalesce(
    p_items,
    (
      select jsonb_agg(jsonb_build_object(
        'product_id', oi.product_id,
        'quantity', oi.quantity
      ) order by oi.id)
      from public.order_items oi
      where oi.order_id = v_order.id
    )
  );

  if v_items is null then
    return jsonb_build_object('ok', false, 'error', 'order_empty');
  end if;

  -- Deterministic invoice id makes delivery retries idempotent.
  v_result := public.create_sale(jsonb_build_object(
    'store_id', v_order.store_id,
    'client_id', v_order.id,
    'customer_id', v_order.customer_id,
    'items', v_items,
    'discount', coalesce(p_discount, 0),
    'paid', p_paid,
    'pay_method', coalesce(p_pay_method, 'cash'),
    'due_date', p_due_date,
    'redeem_points', coalesce(p_redeem_points, 0),
    'source', 'shop',
    'order_id', v_order.id,
    'note', v_order.note
  ));

  if not coalesce((v_result->>'ok')::boolean, false) then
    return v_result;
  end if;

  update public.orders
  set status = 'completed',
      invoice_id = (v_result->>'invoice_id')::uuid,
      confirmed_at = coalesce(v_accepted_at, confirmed_at),
      completed_at = now(),
      completed_by = auth.uid(),
      stock_reserved = false
  where id = v_order.id;

  return v_result || jsonb_build_object(
    'order_code', v_order.order_code,
    'status', 'completed'
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- Cancel: release a reservation if one exists.
-- ---------------------------------------------------------------------------
create or replace function public.cancel_order(p_order_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_order public.orders;
begin
  if auth.uid() is null then
    return jsonb_build_object('ok', false, 'error', 'auth_required');
  end if;

  select * into v_order from public.orders where id = p_order_id for update;

  if v_order.id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found');
  end if;
  if not private.is_store_member(v_order.store_id) then
    return jsonb_build_object('ok', false, 'error', 'forbidden');
  end if;
  if v_order.status = 'completed' or v_order.invoice_id is not null then
    return jsonb_build_object('ok', false, 'error', 'cannot_cancel');
  end if;
  if v_order.status not in ('pending', 'confirmed') then
    return jsonb_build_object('ok', false, 'error', 'not_pending');
  end if;

  if v_order.stock_reserved then
    perform private.order_release_stock(v_order.id);
    update public.orders set stock_reserved = false where id = v_order.id;
  end if;

  update public.orders set status = 'cancelled' where id = v_order.id;

  return jsonb_build_object(
    'ok', true,
    'order_code', v_order.order_code,
    'status', 'cancelled'
  );
end;
$$;

revoke all on function private.order_release_stock(uuid) from public;
revoke all on function public.confirm_order(uuid, numeric, text, integer, date, jsonb, numeric) from public, anon;
revoke all on function public.complete_order(uuid, numeric, text, integer, date, jsonb, numeric) from public, anon;
revoke all on function public.cancel_order(uuid) from public, anon;

grant execute on function public.confirm_order(uuid, numeric, text, integer, date, jsonb, numeric) to authenticated;
grant execute on function public.complete_order(uuid, numeric, text, integer, date, jsonb, numeric) to authenticated;
grant execute on function public.cancel_order(uuid) to authenticated;

notify pgrst, 'reload schema';
