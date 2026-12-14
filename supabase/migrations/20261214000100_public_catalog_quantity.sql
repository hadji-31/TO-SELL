-- Expose available quantity to the customer shop.
-- p.quantity is already net of accepted-order reservations.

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
  end as stock_status,
  p.quantity as available_quantity
from public.products p
join public.stores s on s.id = p.store_id and s.is_active
left join public.categories c on c.id = p.category_id
cross join lateral private.product_price(p.id) price
where p.is_published;

comment on view public.public_catalog is
  'Customer-safe catalog. Exposes available quantity and availability status, never purchase price.';

grant select on public.public_catalog to anon, authenticated;

notify pgrst, 'reload schema';
