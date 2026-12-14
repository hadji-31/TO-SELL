-- Tosell — separate order acceptance from the final sale.
--
-- Orders now move:
--   pending -> confirmed (accepted; no invoice, no stock deduction)
--   confirmed -> completed (delivery/handover; creates the invoice, deducts stock, awards points)
--   pending/confirmed -> cancelled or rejected (no invoice, no stock movement)
--
-- Existing orders that were "confirmed" with an invoice are migrated to "completed".

alter table public.orders
  add column if not exists completed_at timestamptz,
  add column if not exists completed_by uuid references auth.users (id) on delete set null;

update public.orders
set status = 'completed',
    completed_at = coalesce(completed_at, confirmed_at, created_at),
    completed_by = coalesce(completed_by, confirmed_by)
where status = 'confirmed'
  and invoice_id is not null;

update public.orders
set completed_at = coalesce(completed_at, confirmed_at, created_at)
where status = 'completed'
  and completed_at is null;

-- ---------------------------------------------------------------------------
-- Accept an order: no invoice, no stock deduction, no points.
-- The legacy payment parameters are kept for client compatibility and ignored.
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
  v_stock numeric;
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

  -- Early availability check. This is not a reservation; the final sale
  -- re-validates and deducts stock when the order is delivered.
  for v_item in
    select oi.product_id, oi.quantity
    from public.order_items oi
    where oi.order_id = v_order.id
  loop
    if v_item.product_id is null then
      return jsonb_build_object('ok', false, 'error', 'product_not_found');
    end if;

    select p.quantity into v_stock
    from public.products p
    where p.id = v_item.product_id
      and p.store_id = v_order.store_id;

    if v_stock is null then
      return jsonb_build_object('ok', false, 'error', 'product_not_found');
    end if;
    if v_stock < v_item.quantity then
      return jsonb_build_object('ok', false, 'error', 'insufficient_stock');
    end if;
  end loop;

  update public.orders
  set status = 'confirmed',
      confirmed_at = now(),
      confirmed_by = auth.uid()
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
-- Complete an accepted order: this is the final sale.
-- Creates the invoice, deducts stock, records payment, awards/redeems points.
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
      completed_by = auth.uid()
  where id = v_order.id;

  return v_result || jsonb_build_object(
    'order_code', v_order.order_code,
    'status', 'completed'
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- Cancel an accepted order (or a pending one). No stock was reserved.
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

  update public.orders set status = 'cancelled' where id = v_order.id;

  return jsonb_build_object(
    'ok', true,
    'order_code', v_order.order_code,
    'status', 'cancelled'
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- Public tracking: expose the completion time too.
-- ---------------------------------------------------------------------------
create or replace function public.get_order_status(p_code text)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, extensions
as $$
declare
  v_code text := private.normalize_code(p_code);
  v_order public.orders;
begin
  if length(v_code) < 6 then
    return jsonb_build_object('ok', false, 'error', 'code_invalid');
  end if;

  select o.* into v_order
  from public.orders o
  where private.normalize_code(o.order_code) = v_code
    and exists (
      select 1 from public.stores s
      where s.id = o.store_id and s.is_active
    )
  limit 1;

  if v_order.id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found');
  end if;

  return jsonb_build_object(
    'ok', true,
    'order_code', v_order.order_code,
    'status', v_order.status,
    'customer_name', private.mask_name(v_order.customer_name),
    'fulfillment', v_order.fulfillment,
    'subtotal', v_order.subtotal,
    'discount', v_order.discount,
    'total', v_order.total,
    'created_at', v_order.created_at,
    'confirmed_at', v_order.confirmed_at,
    'completed_at', v_order.completed_at,
    'items', coalesce((
      select jsonb_agg(jsonb_build_object(
        'name', oi.name_snapshot,
        'quantity', oi.quantity,
        'unit_price', oi.unit_price,
        'line_total', oi.line_total
      ) order by oi.id)
      from public.order_items oi
      where oi.order_id = v_order.id
    ), '[]'::jsonb)
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- Grants
-- ---------------------------------------------------------------------------
revoke all on function public.confirm_order(uuid, numeric, text, integer, date, jsonb, numeric) from public, anon;
revoke all on function public.complete_order(uuid, numeric, text, integer, date, jsonb, numeric) from public, anon;
revoke all on function public.cancel_order(uuid) from public, anon;
revoke all on function public.get_order_status(text) from public;

grant execute on function public.confirm_order(uuid, numeric, text, integer, date, jsonb, numeric) to authenticated;
grant execute on function public.complete_order(uuid, numeric, text, integer, date, jsonb, numeric) to authenticated;
grant execute on function public.cancel_order(uuid) to authenticated;
grant execute on function public.get_order_status(text) to anon, authenticated;

notify pgrst, 'reload schema';
