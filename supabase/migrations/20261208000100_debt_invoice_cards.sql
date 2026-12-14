-- Tosell — partial debt down-payments, invoice editing, debt follow-ups, loyalty cards.

-- ---------------------------------------------------------------------------
-- Store / customer / card fields
-- ---------------------------------------------------------------------------
alter table public.stores
  add column if not exists shop_url text;

-- Backfill loyalty codes for customers created before the code generator existed.
do $$
declare
  v_customer record;
  v_code text;
begin
  for v_customer in
    select id, store_id
    from public.customers
    where loyalty_code is null or btrim(loyalty_code) = ''
  loop
    loop
      v_code := private.generate_loyalty_code();
      exit when not exists (
        select 1 from public.customers c
        where c.store_id = v_customer.store_id
          and private.normalize_code(c.loyalty_code) = private.normalize_code(v_code)
      );
    end loop;

    update public.customers
    set loyalty_code = v_code
    where id = v_customer.id;
  end loop;
end;
$$;

-- ---------------------------------------------------------------------------
-- Customer card totals
-- ---------------------------------------------------------------------------
drop view if exists public.seller_customers;

create view public.seller_customers
with (security_invoker = true) as
select
  c.id,
  c.store_id,
  c.name,
  c.phone,
  c.notes,
  c.loyalty_code,
  c.created_at,
  c.updated_at,
  coalesce((
    select count(*)::integer
    from public.invoices i
    where i.customer_id = c.id
  ), 0) as purchases,
  coalesce((
    select sum(i.total)
    from public.invoices i
    where i.customer_id = c.id
  ), 0) as total_spent,
  coalesce((
    select sum(i.remaining)
    from public.invoices i
    where i.customer_id = c.id
  ), 0) as debt,
  private.customer_points(c.id) as points_balance
from public.customers c;

grant select on public.seller_customers to authenticated;

-- ---------------------------------------------------------------------------
-- Public store: expose shop_url (used by the loyalty card QR link)
-- ---------------------------------------------------------------------------
drop view if exists public.public_store;

create view public.public_store as
select
  s.id,
  s.name,
  s.currency,
  s.phone,
  s.whatsapp,
  s.address,
  s.opening_hours,
  s.logo_path,
  s.shop_url,
  s.created_at,
  coalesce(ls.is_active, false) as loyalty_enabled,
  coalesce(ls.points_per_100, 1) as points_per_100,
  coalesce(ls.point_value, 1) as point_value,
  coalesce(ls.min_redeem_points, 100) as min_redeem_points,
  ls.expiry_days
from public.stores s
left join public.loyalty_settings ls on ls.store_id = s.id
where s.is_active;

grant select on public.public_store to anon, authenticated;

-- ---------------------------------------------------------------------------
-- Debt dashboard view
-- ---------------------------------------------------------------------------
create or replace view public.seller_debts
with (security_invoker = true) as
select
  i.id as invoice_id,
  i.store_id,
  i.invoice_number,
  i.customer_id,
  c.name as customer_name,
  c.phone as customer_phone,
  c.loyalty_code,
  i.total,
  i.paid,
  i.remaining,
  i.due_date,
  i.created_at,
  i.status,
  case
    when i.due_date is null then null
    else (current_date - i.due_date)
  end as days_overdue,
  case
    when i.due_date is null then 'no_date'
    when current_date > i.due_date then 'overdue'
    when current_date >= i.due_date - 7 then 'due_soon'
    else 'upcoming'
  end as debt_state,
  (
    select max(p.paid_at)
    from public.payments p
    where p.invoice_id = i.id
  ) as last_payment_at
from public.invoices i
left join public.customers c on c.id = i.customer_id
where i.remaining > 0;

grant select on public.seller_debts to authenticated;

-- ---------------------------------------------------------------------------
-- Debt follow-ups
-- ---------------------------------------------------------------------------
create table if not exists public.debt_followups (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores (id) on delete cascade,
  invoice_id uuid not null references public.invoices (id) on delete cascade,
  customer_id uuid references public.customers (id) on delete set null,
  note text,
  follow_up_at date not null,
  status text not null default 'open' check (status in ('open', 'done')),
  created_by uuid references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),
  completed_at timestamptz
);

create index if not exists debt_followups_store_idx
  on public.debt_followups (store_id, follow_up_at);
create index if not exists debt_followups_invoice_idx
  on public.debt_followups (invoice_id);

alter table public.debt_followups enable row level security;

drop policy if exists debt_followups_member_all on public.debt_followups;
create policy debt_followups_member_all on public.debt_followups
  for all to authenticated
  using (private.is_store_member(store_id))
  with check (private.is_store_member(store_id));

grant select, insert, update, delete on public.debt_followups to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Sales: allow a down payment while choosing "دين"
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
  if v_paid is null then
    v_paid := case when v_pay_method = 'debt' then 0 else v_total end;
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
    insert into public.payments (store_id, invoice_id, amount, method, paid_at, client_id, note, created_by)
    values (
      v_store_id, v_invoice_id, v_paid,
      case when v_pay_method = 'debt' then 'cash' else v_pay_method end,
      now(), gen_random_uuid(),
      case when v_pay_method = 'debt' then 'دفعة أولى من فاتورة دين' else null end,
      auth.uid()
    );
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
-- Public loyalty card lookup: add total spent + member since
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
    'total_spent', coalesce((
      select sum(i.total)
      from public.invoices i
      where i.customer_id = v_customer.id
    ), 0),
    'member_since', v_customer.created_at,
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
-- Invoice editing
-- ---------------------------------------------------------------------------
create or replace function public.update_sale(p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_invoice_id uuid := nullif(p_payload->>'invoice_id', '')::uuid;
  v_invoice public.invoices;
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
  v_paid numeric := 0;
  v_remaining numeric := 0;
  v_pay_method text;
  v_due_date date;
  v_redeem integer := 0;
  v_earn integer := 0;
  v_points_base numeric := 0;
  v_status text;
  v_note text;
  v_old_item record;
  v_overpaid numeric := 0;
begin
  if auth.uid() is null then
    return jsonb_build_object('ok', false, 'error', 'auth_required');
  end if;

  select * into v_invoice
  from public.invoices
  where id = v_invoice_id
  for update;

  if v_invoice.id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found');
  end if;
  if not private.is_store_member(v_invoice.store_id) then
    return jsonb_build_object('ok', false, 'error', 'forbidden');
  end if;

  v_store_id := v_invoice.store_id;

  if p_payload ? 'customer_id' then
    v_customer_id := nullif(p_payload->>'customer_id', '')::uuid;
  else
    v_customer_id := v_invoice.customer_id;
  end if;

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

  select jsonb_agg(jsonb_build_object('product_id', t.pid, 'quantity', t.qty))
  into v_items
  from (
    select elem->>'product_id' as pid,
           sum(coalesce(nullif(elem->>'quantity', '')::numeric, 0)) as qty
    from jsonb_array_elements(v_items) elem
    group by elem->>'product_id'
  ) t;

  if p_payload ? 'pay_method' then
    v_pay_method := coalesce(nullif(p_payload->>'pay_method', ''), v_invoice.pay_method);
  else
    v_pay_method := v_invoice.pay_method;
  end if;
  if v_pay_method not in ('cash', 'baridimob', 'debt') then
    v_pay_method := v_invoice.pay_method;
  end if;

  if p_payload ? 'due_date' then
    v_due_date := nullif(p_payload->>'due_date', '')::date;
  else
    v_due_date := v_invoice.due_date;
  end if;

  if p_payload ? 'note' then
    v_note := left(coalesce(p_payload->>'note', ''), 500);
  else
    v_note := v_invoice.note;
  end if;

  v_redeem := greatest(0, coalesce(nullif(p_payload->>'redeem_points', '')::integer, v_invoice.points_redeemed));

  perform private.reverse_loyalty(v_invoice_id, 'تعديل فاتورة');

  for v_old_item in select * from public.invoice_items where invoice_id = v_invoice_id loop
    if v_old_item.product_id is not null then
      update public.products
      set quantity = quantity + v_old_item.quantity, updated_at = now()
      where id = v_old_item.product_id;

      insert into public.stock_movements (store_id, product_id, delta, reason, invoice_id, created_by)
      values (v_store_id, v_old_item.product_id, v_old_item.quantity, 'sale_edit_return', v_invoice_id, auth.uid());
    end if;
  end loop;

  delete from public.invoice_items where invoice_id = v_invoice_id;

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

  if p_payload ? 'discount' then
    v_discount := least(
      greatest(coalesce(nullif(p_payload->>'discount', '')::numeric, 0), 0),
      v_subtotal
    );
  else
    v_discount := least(greatest(coalesce(v_invoice.discount, 0), 0), v_subtotal);
  end if;

  v_total := greatest(0, round(v_subtotal - v_discount, 2));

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

  v_paid := greatest(coalesce(v_invoice.paid, 0), 0);
  if v_paid > v_total then
    v_overpaid := round(v_paid - v_total, 2);
    v_remaining := 0;
    v_status := 'paid';
  else
    v_remaining := greatest(0, round(v_total - v_paid, 2));
    v_status := case
      when v_remaining = 0 then 'paid'
      when v_paid > 0 then 'partial'
      else 'debt'
    end;
  end if;

  update public.invoices
  set customer_id = v_customer_id,
      original_subtotal = round(v_original_subtotal, 2),
      subtotal = round(v_subtotal, 2),
      discount = v_discount,
      points_discount = v_points_discount,
      total = v_total,
      paid = v_paid,
      remaining = v_remaining,
      pay_method = v_pay_method,
      status = v_status,
      due_date = v_due_date,
      points_earned = 0,
      points_redeemed = v_redeem,
      note = v_note
  where id = v_invoice_id;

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
    values (v_store_id, v_product.id, -v_qty, 'sale_edit', v_invoice_id, auth.uid());
  end loop;

  if v_customer_id is not null and coalesce(v_settings.is_active, false) then
    if v_redeem > 0 then
      insert into public.loyalty_ledger (
        store_id, customer_id, invoice_id, points, kind, note, created_by
      ) values (
        v_store_id, v_customer_id, v_invoice_id, -v_redeem, 'redeem', 'استبدال نقاط (تعديل فاتورة)', auth.uid()
      );
    end if;

    v_points_base := least(v_paid, v_total);
    v_earn := floor((v_points_base / 100.0) * coalesce(v_settings.points_per_100, 0))::integer;

    if v_earn > 0 then
      insert into public.loyalty_ledger (
        store_id, customer_id, invoice_id, points, kind, note, expires_at, created_by
      ) values (
        v_store_id, v_customer_id, v_invoice_id, v_earn, 'earn', 'نقاط الشراء (بعد التعديل)',
        null,
        auth.uid()
      );

      update public.invoices set points_earned = v_earn where id = v_invoice_id;
    end if;
  end if;

  update public.orders
  set subtotal = round(v_subtotal, 2), total = v_total
  where invoice_id = v_invoice_id;

  return jsonb_build_object(
    'ok', true,
    'invoice_id', v_invoice_id,
    'invoice_number', v_invoice.invoice_number,
    'original_subtotal', round(v_original_subtotal, 2),
    'subtotal', round(v_subtotal, 2),
    'discount', v_discount,
    'points_discount', v_points_discount,
    'total', v_total,
    'paid', v_paid,
    'overpaid', v_overpaid,
    'remaining', v_remaining,
    'status', v_status,
    'points_earned', v_earn,
    'points_redeemed', v_redeem
  );
exception
  when others then
    raise warning 'update_sale failed: %', sqlerrm;
    return jsonb_build_object('ok', false, 'error', 'server_error', 'detail', sqlerrm);
end;
$$;

-- ---------------------------------------------------------------------------
-- Grants
-- ---------------------------------------------------------------------------
revoke all on function public.create_sale(jsonb) from public, anon;
revoke all on function public.update_sale(jsonb) from public, anon;
revoke all on function public.get_loyalty(text) from public;

grant execute on function public.create_sale(jsonb) to authenticated;
grant execute on function public.update_sale(jsonb) to authenticated;
grant execute on function public.get_loyalty(text) to anon, authenticated;

notify pgrst, 'reload schema';
