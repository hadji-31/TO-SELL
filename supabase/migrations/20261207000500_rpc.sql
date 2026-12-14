-- Tosell — business RPCs
-- All price/stock/points math happens here, never in the browser.

-- Reverse loyalty entries for an invoice without deleting history.
create or replace function private.reverse_loyalty(p_invoice_id uuid, p_note text default 'عكس نقاط')
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.loyalty_ledger (
    store_id, customer_id, invoice_id, points, kind, note, expires_at, reversed_at, created_by
  )
  select
    store_id, customer_id, invoice_id, -points, 'reversal', p_note, expires_at, now(), auth.uid()
  from public.loyalty_ledger
  where invoice_id = p_invoice_id
    and reversed_at is null
    and points <> 0;

  update public.loyalty_ledger
  set reversed_at = now()
  where invoice_id = p_invoice_id
    and reversed_at is null;
end;
$$;

-- ---------------------------------------------------------------------------
-- Atomic sale creation (online or synced from the offline outbox)
-- ---------------------------------------------------------------------------
create or replace function public.create_sale(p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_store_id uuid;
  v_customer_id uuid;
  v_customer public.customers;
  v_settings public.loyalty_settings;
  v_items jsonb;
  v_item jsonb;
  v_product public.products;
  v_price record;
  v_qty numeric;
  v_original_subtotal numeric := 0;
  v_subtotal numeric := 0;
  v_discount numeric := 0;
  v_points_discount numeric := 0;
  v_total numeric := 0;
  v_paid numeric;
  v_remaining numeric := 0;
  v_pay_method text;
  v_due_date date;
  v_redeem integer := 0;
  v_invoice_id uuid;
  v_invoice_number bigint;
  v_existing public.invoices;
  v_earn integer := 0;
  v_status text;
  v_source text;
  v_order_id uuid;
  v_note text;
begin
  if auth.uid() is null then
    return jsonb_build_object('ok', false, 'error', 'auth_required');
  end if;

  v_store_id := nullif(p_payload->>'store_id', '')::uuid;
  if v_store_id is null or not private.is_store_member(v_store_id) then
    return jsonb_build_object('ok', false, 'error', 'forbidden');
  end if;

  v_invoice_id := nullif(p_payload->>'client_id', '')::uuid;
  if v_invoice_id is null then
    v_invoice_id := gen_random_uuid();
  end if;

  select * into v_existing
  from public.invoices
  where id = v_invoice_id
    and store_id = v_store_id;
  if v_existing.id is not null then
    return jsonb_build_object(
      'ok', true,
      'duplicate', true,
      'invoice_id', v_existing.id,
      'invoice_number', v_existing.invoice_number,
      'subtotal', v_existing.subtotal,
      'discount', v_existing.discount,
      'points_discount', v_existing.points_discount,
      'total', v_existing.total,
      'paid', v_existing.paid,
      'remaining', v_existing.remaining,
      'status', v_existing.status,
      'points_earned', v_existing.points_earned,
      'points_redeemed', v_existing.points_redeemed
    );
  end if;

  v_customer_id := nullif(p_payload->>'customer_id', '')::uuid;
  if v_customer_id is not null then
    select * into v_customer
    from public.customers
    where id = v_customer_id and store_id = v_store_id;

    if v_customer.id is null then
      return jsonb_build_object('ok', false, 'error', 'customer_not_found');
    end if;
  end if;

  v_items := p_payload->'items';
  if v_items is null or jsonb_typeof(v_items) <> 'array' or jsonb_array_length(v_items) = 0 then
    return jsonb_build_object('ok', false, 'error', 'cart_empty');
  end if;
  if jsonb_array_length(v_items) > 100 then
    return jsonb_build_object('ok', false, 'error', 'too_many_items');
  end if;

  -- Merge duplicate product lines so stock validation cannot be bypassed.
  select jsonb_agg(jsonb_build_object('product_id', t.pid, 'quantity', t.qty))
  into v_items
  from (
    select elem->>'product_id' as pid,
           sum(coalesce(nullif(elem->>'quantity', '')::numeric, 0)) as qty
    from jsonb_array_elements(v_items) elem
    group by elem->>'product_id'
  ) t;

  v_source := coalesce(nullif(p_payload->>'source', ''), 'seller');
  if v_source not in ('seller', 'shop') then
    v_source := 'seller';
  end if;

  v_order_id := nullif(p_payload->>'order_id', '')::uuid;
  v_note := left(coalesce(p_payload->>'note', ''), 500);

  v_pay_method := coalesce(nullif(p_payload->>'pay_method', ''), 'cash');
  if v_pay_method not in ('cash', 'baridimob', 'debt') then
    v_pay_method := 'cash';
  end if;
  if v_pay_method = 'debt' and v_customer_id is null then
    return jsonb_build_object('ok', false, 'error', 'customer_required');
  end if;

  v_due_date := nullif(p_payload->>'due_date', '')::date;
  v_redeem := greatest(0, coalesce(nullif(p_payload->>'redeem_points', '')::integer, 0));

  -- Lock rows, validate stock, compute totals from server-side prices.
  for v_item in select * from jsonb_array_elements(v_items) loop
    v_qty := coalesce(nullif(v_item->>'quantity', '')::numeric, 0);
    if v_qty <= 0 then
      return jsonb_build_object('ok', false, 'error', 'quantity_invalid');
    end if;

    select * into v_product
    from public.products
    where id = (v_item->>'product_id')::uuid
      and store_id = v_store_id
    for update;

    if v_product.id is null then
      return jsonb_build_object('ok', false, 'error', 'product_not_found');
    end if;
    if v_product.quantity < v_qty then
      return jsonb_build_object(
        'ok', false,
        'error', 'insufficient_stock',
        'product', v_product.name,
        'available', v_product.quantity
      );
    end if;

    select * into v_price from private.product_price(v_product.id);
    v_original_subtotal := v_original_subtotal + round(v_price.original_price * v_qty, 2);
    v_subtotal := v_subtotal + round(v_price.final_price * v_qty, 2);
  end loop;

  v_discount := least(
    greatest(coalesce(nullif(p_payload->>'discount', '')::numeric, 0), 0),
    v_subtotal
  );
  v_total := greatest(0, round(v_subtotal - v_discount, 2));

  -- Loyalty redemption
  select * into v_settings from public.loyalty_settings where store_id = v_store_id;

  if v_redeem > 0 then
    if v_customer_id is null or not coalesce(v_settings.is_active, false) then
      v_redeem := 0;
    else
      if v_redeem < coalesce(v_settings.min_redeem_points, 0) then
        return jsonb_build_object(
          'ok', false,
          'error', 'below_min_redeem',
          'min', coalesce(v_settings.min_redeem_points, 0)
        );
      end if;
      if v_redeem > private.customer_points(v_customer_id) then
        return jsonb_build_object('ok', false, 'error', 'insufficient_points');
      end if;

      v_points_discount := least(v_total, round(v_redeem * coalesce(v_settings.point_value, 1), 2));
      v_total := greatest(0, round(v_total - v_points_discount, 2));
    end if;
  end if;

  -- Payment
  v_paid := nullif(p_payload->>'paid', '')::numeric;
  if v_pay_method = 'debt' then
    v_paid := 0;
  elsif v_paid is null then
    v_paid := v_total;
  end if;

  v_paid := least(greatest(coalesce(v_paid, 0), 0), v_total);
  v_remaining := greatest(0, round(v_total - v_paid, 2));
  v_status := case
    when v_remaining = 0 then 'paid'
    when v_paid > 0 then 'partial'
    else 'debt'
  end;

  update public.stores
  set invoice_seq = invoice_seq + 1
  where id = v_store_id
  returning invoice_seq into v_invoice_number;

  insert into public.invoices (
    id, store_id, invoice_number, customer_id, created_by, created_at,
    original_subtotal, subtotal, discount, points_discount, total,
    paid, remaining, pay_method, status, due_date,
    points_earned, points_redeemed, note, source
  ) values (
    v_invoice_id, v_store_id, v_invoice_number, v_customer_id, auth.uid(), now(),
    round(v_original_subtotal, 2), round(v_subtotal, 2), v_discount, v_points_discount, v_total,
    v_paid, v_remaining, v_pay_method, v_status, v_due_date,
    0, v_redeem, v_note, v_source
  );

  for v_item in select * from jsonb_array_elements(v_items) loop
    v_qty := (v_item->>'quantity')::numeric;

    select * into v_product
    from public.products
    where id = (v_item->>'product_id')::uuid;

    select * into v_price from private.product_price(v_product.id);

    insert into public.invoice_items (
      invoice_id, product_id, name_snapshot, quantity,
      unit_price, original_price, purchase_price_snapshot, line_total
    ) values (
      v_invoice_id, v_product.id, v_product.name, v_qty,
      v_price.final_price, v_price.original_price, v_product.purchase_price,
      round(v_price.final_price * v_qty, 2)
    );

    update public.products
    set quantity = quantity - v_qty, updated_at = now()
    where id = v_product.id;

    insert into public.stock_movements (store_id, product_id, delta, reason, invoice_id, created_by)
    values (v_store_id, v_product.id, -v_qty, 'sale', v_invoice_id, auth.uid());
  end loop;

  if v_paid > 0 then
    insert into public.payments (store_id, invoice_id, amount, method, paid_at, client_id, created_by)
    values (v_store_id, v_invoice_id, v_paid, v_pay_method, now(), gen_random_uuid(), auth.uid());
  end if;

  -- Loyalty earn on money actually paid
  if v_customer_id is not null and coalesce(v_settings.is_active, false) then
    if v_redeem > 0 then
      insert into public.loyalty_ledger (
        store_id, customer_id, invoice_id, points, kind, note, created_by
      ) values (
        v_store_id, v_customer_id, v_invoice_id, -v_redeem, 'redeem', 'استبدال نقاط', auth.uid()
      );
    end if;

    v_earn := floor((v_paid / 100.0) * coalesce(v_settings.points_per_100, 0))::integer;

    if v_earn > 0 then
      insert into public.loyalty_ledger (
        store_id, customer_id, invoice_id, points, kind, note, expires_at, created_by
      ) values (
        v_store_id, v_customer_id, v_invoice_id, v_earn, 'earn', 'نقاط الشراء',
        null,
        auth.uid()
      );

      update public.invoices set points_earned = v_earn where id = v_invoice_id;
    end if;
  end if;

  if v_order_id is not null then
    update public.orders
    set status = 'confirmed',
        confirmed_at = now(),
        confirmed_by = auth.uid(),
        invoice_id = v_invoice_id
    where id = v_order_id and store_id = v_store_id;
  end if;

  return jsonb_build_object(
    'ok', true,
    'invoice_id', v_invoice_id,
    'invoice_number', v_invoice_number,
    'original_subtotal', round(v_original_subtotal, 2),
    'subtotal', round(v_subtotal, 2),
    'discount', v_discount,
    'points_discount', v_points_discount,
    'total', v_total,
    'paid', v_paid,
    'remaining', v_remaining,
    'status', v_status,
    'points_earned', v_earn,
    'points_redeemed', v_redeem
  );
exception
  when others then
    raise warning 'create_sale failed: %', sqlerrm;
    return jsonb_build_object('ok', false, 'error', 'server_error', 'detail', sqlerrm);
end;
$$;

-- ---------------------------------------------------------------------------
-- Public: submit an order request
-- ---------------------------------------------------------------------------
create or replace function public.submit_order(p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_store_id uuid;
  v_client_id uuid;
  v_name text;
  v_phone text;
  v_phone_norm text;
  v_note text;
  v_fulfillment text;
  v_address text;
  v_loyalty_code text;
  v_items jsonb;
  v_item jsonb;
  v_product public.products;
  v_price record;
  v_qty numeric;
  v_subtotal numeric := 0;
  v_customer public.customers;
  v_loyalty_created boolean := false;
  v_new_code text;
  v_order_id uuid := gen_random_uuid();
  v_order_code text;
  v_existing public.orders;
  v_pending integer;
begin
  v_store_id := nullif(p_payload->>'store_id', '')::uuid;
  if v_store_id is null then
    select id into v_store_id
    from public.stores
    where is_active
    order by created_at
    limit 1;
  end if;

  if v_store_id is null or not exists (
    select 1 from public.stores where id = v_store_id and is_active
  ) then
    return jsonb_build_object('ok', false, 'error', 'store_unavailable');
  end if;

  v_client_id := nullif(p_payload->>'client_id', '')::uuid;
  if v_client_id is not null then
    select * into v_existing
    from public.orders
    where client_id = v_client_id
      and store_id = v_store_id
    limit 1;
    if v_existing.id is not null then
      return jsonb_build_object(
        'ok', true,
        'duplicate', true,
        'order_code', v_existing.order_code,
        'total', v_existing.total,
        'status', v_existing.status
      );
    end if;
  end if;

  v_name := btrim(coalesce(p_payload->>'customer_name', ''));
  v_phone := btrim(coalesce(p_payload->>'customer_phone', ''));
  v_phone_norm := private.normalize_phone(v_phone);

  if length(v_name) < 2 then
    return jsonb_build_object('ok', false, 'error', 'name_required');
  end if;
  if length(v_phone_norm) < 8 or length(v_phone_norm) > 15 then
    return jsonb_build_object('ok', false, 'error', 'phone_invalid');
  end if;

  v_note := left(coalesce(p_payload->>'note', ''), 500);
  v_fulfillment := coalesce(nullif(p_payload->>'fulfillment', ''), 'pickup');
  if v_fulfillment not in ('pickup', 'delivery') then
    v_fulfillment := 'pickup';
  end if;
  v_address := left(coalesce(p_payload->>'address', ''), 500);
  if v_fulfillment = 'delivery' and length(btrim(v_address)) < 5 then
    return jsonb_build_object('ok', false, 'error', 'address_required');
  end if;

  v_loyalty_code := private.normalize_code(p_payload->>'loyalty_code');

  -- Light abuse protection. The edge function adds Turnstile/rate limits later.
  select count(*) into v_pending
  from public.orders
  where store_id = v_store_id
    and status = 'pending'
    and regexp_replace(customer_phone, '\D', '', 'g') = v_phone_norm
    and created_at > now() - interval '1 day';

  if v_pending >= 3 then
    return jsonb_build_object('ok', false, 'error', 'too_many_orders');
  end if;

  if exists (
    select 1 from public.orders
    where store_id = v_store_id
      and regexp_replace(customer_phone, '\D', '', 'g') = v_phone_norm
      and created_at > now() - interval '30 seconds'
  ) then
    return jsonb_build_object('ok', false, 'error', 'too_fast');
  end if;

  v_items := p_payload->'items';
  if v_items is null or jsonb_typeof(v_items) <> 'array' or jsonb_array_length(v_items) = 0 then
    return jsonb_build_object('ok', false, 'error', 'cart_empty');
  end if;
  if jsonb_array_length(v_items) > 50 then
    return jsonb_build_object('ok', false, 'error', 'too_many_items');
  end if;

  -- Merge duplicate product lines.
  select jsonb_agg(jsonb_build_object('product_id', t.pid, 'quantity', t.qty))
  into v_items
  from (
    select elem->>'product_id' as pid,
           sum(coalesce(nullif(elem->>'quantity', '')::numeric, 0)) as qty
    from jsonb_array_elements(v_items) elem
    group by elem->>'product_id'
  ) t;

  -- Find the customer by loyalty code first, then by phone.
  if v_loyalty_code <> '' then
    select * into v_customer
    from public.customers
    where store_id = v_store_id
      and private.normalize_code(loyalty_code) = v_loyalty_code
    limit 1;
  end if;

  if v_customer.id is null then
    select * into v_customer
    from public.customers
    where store_id = v_store_id
      and private.normalize_phone(phone) = v_phone_norm
    order by created_at
    limit 1;
  end if;

  for v_item in select * from jsonb_array_elements(v_items) loop
    v_qty := coalesce(nullif(v_item->>'quantity', '')::numeric, 0);
    if v_qty <= 0 or v_qty > 100 then
      return jsonb_build_object('ok', false, 'error', 'quantity_invalid');
    end if;

    select * into v_product
    from public.products
    where id = (v_item->>'product_id')::uuid
      and store_id = v_store_id
      and is_published;

    if v_product.id is null then
      return jsonb_build_object('ok', false, 'error', 'product_unavailable');
    end if;
    if v_product.quantity <= 0 then
      return jsonb_build_object('ok', false, 'error', 'out_of_stock');
    end if;
    if v_qty > v_product.quantity then
      return jsonb_build_object('ok', false, 'error', 'insufficient_stock');
    end if;

    select * into v_price from private.product_price(v_product.id);
    v_subtotal := v_subtotal + round(v_price.final_price * v_qty, 2);
  end loop;

  loop
    v_order_code := 'TS-' || private.generate_code(6);
    exit when not exists (
      select 1 from public.orders
      where store_id = v_store_id and order_code = v_order_code
    );
  end loop;

  if v_customer.id is null then
    loop
      v_new_code := private.generate_loyalty_code();
      exit when not exists (
        select 1 from public.customers
        where store_id = v_store_id
          and private.normalize_code(loyalty_code) = private.normalize_code(v_new_code)
      );
    end loop;

    insert into public.customers (store_id, name, phone, loyalty_code)
    values (v_store_id, v_name, v_phone, v_new_code)
    returning * into v_customer;

    v_loyalty_created := true;
  end if;

  insert into public.orders (
    id, store_id, order_code, client_id, customer_id,
    customer_name, customer_phone, note, fulfillment, address,
    status, subtotal, total, source, created_at
  ) values (
    v_order_id, v_store_id, v_order_code, v_client_id, v_customer.id,
    v_name, v_phone, v_note, v_fulfillment, v_address,
    'pending', round(v_subtotal, 2), round(v_subtotal, 2), 'shop', now()
  );

  for v_item in select * from jsonb_array_elements(v_items) loop
    v_qty := (v_item->>'quantity')::numeric;

    select * into v_product
    from public.products
    where id = (v_item->>'product_id')::uuid;

    select * into v_price from private.product_price(v_product.id);

    insert into public.order_items (
      order_id, product_id, name_snapshot, quantity,
      unit_price, original_price, line_total
    ) values (
      v_order_id, v_product.id, v_product.name, v_qty,
      v_price.final_price, v_price.original_price,
      round(v_price.final_price * v_qty, 2)
    );
  end loop;

  return jsonb_build_object(
    'ok', true,
    'order_code', v_order_code,
    'order_id', v_order_id,
    'status', 'pending',
    'subtotal', round(v_subtotal, 2),
    'total', round(v_subtotal, 2),
    'loyalty_code', case when v_loyalty_created then v_customer.loyalty_code else null end,
    'loyalty_created', v_loyalty_created,
    'customer_name', private.mask_name(v_customer.name)
  );
exception
  when others then
    raise warning 'submit_order failed: %', sqlerrm;
    return jsonb_build_object('ok', false, 'error', 'server_error');
end;
$$;

-- ---------------------------------------------------------------------------
-- Public: loyalty card lookup
-- ---------------------------------------------------------------------------
create or replace function public.get_loyalty(p_code text)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_code text := private.normalize_code(p_code);
  v_customer public.customers;
  v_settings public.loyalty_settings;
  v_balance integer;
begin
  if length(v_code) < 6 then
    return jsonb_build_object('ok', false, 'error', 'code_invalid');
  end if;

  select c.* into v_customer
  from public.customers c
  where private.normalize_code(c.loyalty_code) = v_code
    and exists (
      select 1 from public.stores s
      where s.id = c.store_id and s.is_active
    )
  limit 1;

  if v_customer.id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found');
  end if;

  select * into v_settings
  from public.loyalty_settings
  where store_id = v_customer.store_id;

  v_balance := private.customer_points(v_customer.id);

  return jsonb_build_object(
    'ok', true,
    'name', private.mask_name(v_customer.name),
    'code', v_customer.loyalty_code,
    'balance', v_balance,
    'settings', jsonb_build_object(
      'enabled', coalesce(v_settings.is_active, false),
      'points_per_100', coalesce(v_settings.points_per_100, 1),
      'point_value', coalesce(v_settings.point_value, 1),
      'min_redeem_points', coalesce(v_settings.min_redeem_points, 100),
      'expiry_days', v_settings.expiry_days
    ),
    'history', coalesce((
      select jsonb_agg(jsonb_build_object(
        'points', h.points,
        'kind', h.kind,
        'created_at', h.created_at,
        'expires_at', h.expires_at
      ) order by h.created_at desc)
      from (
        select points, kind, created_at, expires_at
        from public.loyalty_ledger
        where customer_id = v_customer.id
        order by created_at desc
        limit 20
      ) h
    ), '[]'::jsonb)
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- Public: order status by code
-- ---------------------------------------------------------------------------
create or replace function public.get_order_status(p_code text)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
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
-- Seller: confirm / reject an order request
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
set search_path = public
as $$
declare
  v_order public.orders;
  v_items jsonb;
  v_result jsonb;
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

  v_result := public.create_sale(jsonb_build_object(
    'store_id', v_order.store_id,
    'client_id', gen_random_uuid(),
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
  set status = 'confirmed',
      confirmed_at = now(),
      confirmed_by = auth.uid(),
      invoice_id = (v_result->>'invoice_id')::uuid
  where id = v_order.id;

  return v_result || jsonb_build_object('order_code', v_order.order_code);
end;
$$;

create or replace function public.reject_order(p_order_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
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
  if v_order.status <> 'pending' then
    return jsonb_build_object('ok', false, 'error', 'not_pending');
  end if;

  update public.orders set status = 'rejected' where id = p_order_id;
  return jsonb_build_object('ok', true, 'order_code', v_order.order_code);
end;
$$;

-- ---------------------------------------------------------------------------
-- Seller: debt payment
-- ---------------------------------------------------------------------------
create or replace function public.pay_invoice(p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_invoice_id uuid := nullif(p_payload->>'invoice_id', '')::uuid;
  v_amount numeric := coalesce(nullif(p_payload->>'amount', '')::numeric, 0);
  v_method text := coalesce(nullif(p_payload->>'method', ''), 'cash');
  v_note text := left(coalesce(p_payload->>'note', ''), 300);
  v_client_id uuid := coalesce(nullif(p_payload->>'client_id', '')::uuid, gen_random_uuid());
  v_invoice public.invoices;
  v_existing public.payments;
  v_pay_now numeric;
  v_settings public.loyalty_settings;
  v_earn integer := 0;
begin
  if auth.uid() is null then
    return jsonb_build_object('ok', false, 'error', 'auth_required');
  end if;

  select * into v_existing from public.payments where client_id = v_client_id;
  if v_existing.id is not null then
    return jsonb_build_object('ok', true, 'duplicate', true, 'invoice_id', v_existing.invoice_id);
  end if;

  select * into v_invoice from public.invoices where id = v_invoice_id for update;

  if v_invoice.id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found');
  end if;
  if not private.is_store_member(v_invoice.store_id) then
    return jsonb_build_object('ok', false, 'error', 'forbidden');
  end if;
  if v_invoice.remaining <= 0 then
    return jsonb_build_object('ok', false, 'error', 'no_remaining');
  end if;

  v_pay_now := least(greatest(v_amount, 0), v_invoice.remaining);
  if v_pay_now <= 0 then
    return jsonb_build_object('ok', false, 'error', 'amount_invalid');
  end if;

  insert into public.payments (store_id, invoice_id, amount, method, paid_at, client_id, note, created_by)
  values (v_invoice.store_id, v_invoice.id, v_pay_now, v_method, now(), v_client_id, v_note, auth.uid());

  update public.invoices
  set paid = paid + v_pay_now,
      remaining = greatest(0, remaining - v_pay_now),
      status = case when remaining - v_pay_now <= 0 then 'paid' else 'partial' end
  where id = v_invoice.id
  returning * into v_invoice;

  select * into v_settings from public.loyalty_settings where store_id = v_invoice.store_id;

  if v_invoice.customer_id is not null and coalesce(v_settings.is_active, false) then
    v_earn := floor((v_pay_now / 100.0) * coalesce(v_settings.points_per_100, 0))::integer;

    if v_earn > 0 then
      insert into public.loyalty_ledger (
        store_id, customer_id, invoice_id, points, kind, note, expires_at, created_by
      ) values (
        v_invoice.store_id, v_invoice.customer_id, v_invoice.id, v_earn, 'earn', 'نقاط تسديد دين',
        null,
        auth.uid()
      );

      update public.invoices
      set points_earned = points_earned + v_earn
      where id = v_invoice.id;
    end if;
  end if;

  return jsonb_build_object(
    'ok', true,
    'invoice_id', v_invoice.id,
    'paid', v_invoice.paid,
    'remaining', v_invoice.remaining,
    'status', v_invoice.status,
    'points_earned', v_earn
  );
exception
  when others then
    raise warning 'pay_invoice failed: %', sqlerrm;
    return jsonb_build_object('ok', false, 'error', 'server_error');
end;
$$;

-- ---------------------------------------------------------------------------
-- Seller: delete a sale (restores stock and reverses points)
-- ---------------------------------------------------------------------------
create or replace function public.delete_sale(p_invoice_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_invoice public.invoices;
  v_item record;
begin
  if auth.uid() is null then
    return jsonb_build_object('ok', false, 'error', 'auth_required');
  end if;

  select * into v_invoice from public.invoices where id = p_invoice_id for update;

  if v_invoice.id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found');
  end if;
  if not private.is_store_member(v_invoice.store_id) then
    return jsonb_build_object('ok', false, 'error', 'forbidden');
  end if;

  for v_item in
    select * from public.invoice_items where invoice_id = p_invoice_id
  loop
    if v_item.product_id is not null then
      update public.products
      set quantity = quantity + v_item.quantity, updated_at = now()
      where id = v_item.product_id;

      insert into public.stock_movements (store_id, product_id, delta, reason, invoice_id, created_by)
      values (v_invoice.store_id, v_item.product_id, v_item.quantity, 'sale_return', p_invoice_id, auth.uid());
    end if;
  end loop;

  perform private.reverse_loyalty(p_invoice_id, 'حذف فاتورة');

  update public.orders
  set status = 'pending',
      confirmed_at = null,
      confirmed_by = null,
      invoice_id = null
  where invoice_id = p_invoice_id;

  delete from public.invoices where id = p_invoice_id;

  return jsonb_build_object('ok', true, 'invoice_id', p_invoice_id);
end;
$$;

-- ---------------------------------------------------------------------------
-- Seller: adjust loyalty points manually
-- ---------------------------------------------------------------------------
create or replace function public.adjust_loyalty(
  p_customer_id uuid,
  p_points integer,
  p_note text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_customer public.customers;
  v_balance integer;
begin
  if auth.uid() is null then
    return jsonb_build_object('ok', false, 'error', 'auth_required');
  end if;

  select * into v_customer from public.customers where id = p_customer_id;

  if v_customer.id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found');
  end if;
  if not private.is_store_member(v_customer.store_id) then
    return jsonb_build_object('ok', false, 'error', 'forbidden');
  end if;
  if p_points = 0 then
    return jsonb_build_object('ok', false, 'error', 'amount_invalid');
  end if;

  v_balance := private.customer_points(p_customer_id);

  if v_balance + p_points < 0 then
    return jsonb_build_object('ok', false, 'error', 'insufficient_points');
  end if;

  insert into public.loyalty_ledger (
    store_id, customer_id, points, kind, note, created_by
  ) values (
    v_customer.store_id, p_customer_id, p_points, 'adjust', left(coalesce(p_note, 'تعديل يدوي'), 300), auth.uid()
  );

  return jsonb_build_object(
    'ok', true,
    'customer_id', p_customer_id,
    'balance', v_balance + p_points
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- Grants: public read-only RPCs
-- ---------------------------------------------------------------------------
revoke all on function public.submit_order(jsonb) from public;
revoke all on function public.get_loyalty(text) from public;
revoke all on function public.get_order_status(text) from public;

grant execute on function public.submit_order(jsonb) to anon, authenticated;
grant execute on function public.get_loyalty(text) to anon, authenticated;
grant execute on function public.get_order_status(text) to anon, authenticated;

-- Seller-only RPCs
revoke all on function public.create_sale(jsonb) from public, anon;
revoke all on function public.confirm_order(uuid, numeric, text, integer, date, jsonb, numeric) from public, anon;
revoke all on function public.reject_order(uuid) from public, anon;
revoke all on function public.pay_invoice(jsonb) from public, anon;
revoke all on function public.delete_sale(uuid) from public, anon;
revoke all on function public.adjust_loyalty(uuid, integer, text) from public, anon;

grant execute on function public.create_sale(jsonb) to authenticated;
grant execute on function public.confirm_order(uuid, numeric, text, integer, date, jsonb, numeric) to authenticated;
grant execute on function public.reject_order(uuid) to authenticated;
grant execute on function public.pay_invoice(jsonb) to authenticated;
grant execute on function public.delete_sale(uuid) to authenticated;
grant execute on function public.adjust_loyalty(uuid, integer, text) to authenticated;
