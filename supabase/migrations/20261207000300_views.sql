-- Tosell — public views (safe for the customer shop) and seller helper views

-- Store card shown on the shop. Deliberately excludes internal fields.
create or replace view public.public_store as
select
  s.id,
  s.name,
  s.currency,
  s.phone,
  s.whatsapp,
  s.address,
  s.opening_hours,
  s.logo_path,
  s.created_at,
  coalesce(ls.is_active, false) as loyalty_enabled,
  coalesce(ls.points_per_100, 1) as points_per_100,
  coalesce(ls.point_value, 1) as point_value,
  coalesce(ls.min_redeem_points, 100) as min_redeem_points,
  ls.expiry_days
from public.stores s
left join public.loyalty_settings ls on ls.store_id = s.id
where s.is_active;

comment on view public.public_store is
  'Safe store profile for the customer shop. No costs, customers, or invoices.';

-- Catalog with final prices and availability status (no exact quantity).
create or replace view public.public_catalog as
select
  p.id,
  p.store_id,
  p.name,
  p.description,
  p.category_id,
  c.name as category,
  price.original_price,
  price.final_price,
  price.discount_percent,
  price.promotion_id,
  price.promo_ends_at,
  price.offer_label,
  p.image_path,
  p.updated_at,
  case
    when p.quantity <= 0 then 'out'
    when p.quantity <= coalesce(p.low_stock_threshold, s.low_stock_threshold, 5) then 'low'
    else 'in'
  end as stock_status
from public.products p
join public.stores s on s.id = p.store_id and s.is_active
left join public.categories c on c.id = p.category_id
cross join lateral private.product_price(p.id) price
where p.is_published;

comment on view public.public_catalog is
  'Customer-safe catalog. Exposes availability status, never exact stock or purchase price.';

-- Active promotions for the offers strip.
create or replace view public.public_promotions as
select
  pr.id,
  pr.store_id,
  pr.name,
  pr.kind,
  pr.value,
  pr.scope,
  pr.starts_at,
  pr.ends_at
from public.promotions pr
join public.stores s on s.id = pr.store_id and s.is_active
where pr.is_active
  and (pr.starts_at is null or pr.starts_at <= now())
  and (pr.ends_at is null or pr.ends_at >= now());

-- Seller-side customer list with derived counters (RLS still applies).
create or replace view public.seller_customers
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
    select sum(i.remaining)
    from public.invoices i
    where i.customer_id = c.id
  ), 0) as debt,
  private.customer_points(c.id) as points_balance
from public.customers c;

grant select on public.public_store to anon, authenticated;
grant select on public.public_catalog to anon, authenticated;
grant select on public.public_promotions to anon, authenticated;
grant select on public.seller_customers to authenticated;

comment on view public.seller_customers is
  'Seller customer list with purchase count, debt, and loyalty balance.';
