-- Tosell — helpers, pricing, loyalty balance, auth profile hook

-- ---------------------------------------------------------------------------
-- Identity helpers
-- ---------------------------------------------------------------------------
create or replace function private.current_store_id()
returns uuid
language sql
stable
security definer
set search_path = public
as $$
  select store_id
  from public.profiles
  where id = auth.uid()
  limit 1;
$$;

create or replace function private.is_store_member(p_store_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.profiles
    where id = auth.uid()
      and store_id = p_store_id
  );
$$;

-- ---------------------------------------------------------------------------
-- Text / code helpers
-- ---------------------------------------------------------------------------
create or replace function private.normalize_phone(p_phone text)
returns text
language sql
immutable
as $$
  select regexp_replace(coalesce(p_phone, ''), '\D', '', 'g');
$$;

create or replace function private.normalize_code(p_code text)
returns text
language sql
immutable
as $$
  select upper(regexp_replace(coalesce(p_code, ''), '[^A-Za-z0-9]', '', 'g'));
$$;

create or replace function private.mask_name(p_name text)
returns text
language sql
immutable
as $$
  select case
    when p_name is null or btrim(p_name) = '' then 'زبون'
    when split_part(btrim(p_name), ' ', 2) = '' then split_part(btrim(p_name), ' ', 1)
    else split_part(btrim(p_name), ' ', 1) || ' ' || left(split_part(btrim(p_name), ' ', 2), 1) || '.'
  end;
$$;

create or replace function private.generate_code(p_length integer)
returns text
language plpgsql
volatile
as $$
declare
  v_alphabet constant text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  v_result text := '';
  i integer;
begin
  for i in 1..greatest(p_length, 1) loop
    v_result := v_result || substr(v_alphabet, floor(random() * length(v_alphabet))::integer + 1, 1);
  end loop;
  return v_result;
end;
$$;

create or replace function private.generate_loyalty_code()
returns text
language sql
volatile
as $$
  select private.generate_code(4) || '-' || private.generate_code(4);
$$;

-- ---------------------------------------------------------------------------
-- Loyalty balance
-- ---------------------------------------------------------------------------
create or replace function private.customer_points(p_customer_id uuid)
returns integer
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(sum(points), 0)::integer
  from public.loyalty_ledger
  where customer_id = p_customer_id;
$$;

-- ---------------------------------------------------------------------------
-- Best current price for one product.
-- Candidates: regular, manual sale price, active store/category/product promo.
-- Lowest price wins; ties prefer the most specific offer.
-- ---------------------------------------------------------------------------
create or replace function private.product_price(p_product_id uuid)
returns table (
  original_price numeric,
  final_price numeric,
  discount_percent integer,
  promotion_id uuid,
  promo_ends_at timestamptz,
  offer_label text
)
language sql
stable
security definer
set search_path = public
as $$
  with p as (
    select *
    from public.products
    where id = p_product_id
  ),
  candidates as (
    select
      p.sell_price as price,
      null::uuid as promo_id,
      null::timestamptz as ends_at,
      'regular'::text as label,
      9 as rank
    from p

    union all

    select
      p.sale_price,
      null::uuid,
      p.sale_ends_at,
      'sale'::text,
      1
    from p
    where p.sale_price is not null
      and (p.sale_starts_at is null or p.sale_starts_at <= now())
      and (p.sale_ends_at is null or p.sale_ends_at >= now())

    union all

    select
      case
        when pr.kind = 'percent'
          then greatest(0, round(p.sell_price * (1 - pr.value / 100.0), 2))
        else greatest(0, p.sell_price - pr.value)
      end,
      pr.id,
      pr.ends_at,
      pr.name,
      case pr.scope
        when 'product' then 2
        when 'category' then 3
        else 4
      end
    from p
    join public.promotions pr
      on pr.store_id = p.store_id
     and pr.is_active
     and (pr.starts_at is null or pr.starts_at <= now())
     and (pr.ends_at is null or pr.ends_at >= now())
    where pr.scope = 'store'
       or (
         pr.scope = 'product'
         and exists (
           select 1 from public.promotion_targets t
           where t.promotion_id = pr.id
             and t.product_id = p.id
         )
       )
       or (
         pr.scope = 'category'
         and p.category_id is not null
         and exists (
           select 1 from public.promotion_targets t
           where t.promotion_id = pr.id
             and t.category_id = p.category_id
         )
       )
  ),
  best as (
    select *
    from candidates
    order by price asc, rank asc
    limit 1
  )
  select
    p.sell_price,
    coalesce(best.price, p.sell_price),
    case
      when p.sell_price > 0 and coalesce(best.price, p.sell_price) < p.sell_price
        then greatest(0, round((1 - coalesce(best.price, p.sell_price) / p.sell_price) * 100)::integer)
      else 0
    end,
    best.promo_id,
    best.ends_at,
    coalesce(best.label, 'regular')
  from p
  cross join best;
$$;

-- ---------------------------------------------------------------------------
-- First auth user becomes owner of the first store.
-- For a multi-store setup, replace this with explicit profile creation.
-- ---------------------------------------------------------------------------
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_store_id uuid;
begin
  select id into v_store_id
  from public.stores
  order by created_at
  limit 1;

  if v_store_id is not null then
    -- Only bootstrap the first seller. Additional users need an explicit
    -- profile row (staff) and should never become owners automatically.
    if not exists (
      select 1 from public.profiles where store_id = v_store_id
    ) then
      insert into public.profiles (id, store_id, role, full_name)
      values (new.id, v_store_id, 'owner', new.email)
      on conflict (id) do nothing;
    end if;
  end if;

  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- ---------------------------------------------------------------------------
-- Grants for helpers used outside security-definer functions
-- ---------------------------------------------------------------------------
grant usage on schema private to anon, authenticated, service_role;
grant execute on function private.current_store_id() to authenticated, service_role;
grant execute on function private.is_store_member(uuid) to authenticated, service_role;
grant execute on function private.customer_points(uuid) to authenticated, service_role;
grant execute on function private.product_price(uuid) to anon, authenticated, service_role;
