-- Tosell — base data for a fresh project.
-- The first auth user automatically becomes the owner of the first store.

insert into public.stores (name, currency, low_stock_threshold, invoice_seq)
select 'متجر البائع', 'دج', 5, 1000
where not exists (select 1 from public.stores);

insert into public.loyalty_settings (store_id)
select id from public.stores
on conflict (store_id) do nothing;

insert into public.categories (store_id, name, sort_order)
select s.id, 'مواد غذائية', 1
from public.stores s
where not exists (
  select 1 from public.categories c
  where c.store_id = s.id and lower(c.name) = lower('مواد غذائية')
);

insert into public.categories (store_id, name, sort_order)
select s.id, 'مشروبات', 2
from public.stores s
where not exists (
  select 1 from public.categories c
  where c.store_id = s.id and lower(c.name) = lower('مشروبات')
);

insert into public.categories (store_id, name, sort_order)
select s.id, 'تنظيف', 3
from public.stores s
where not exists (
  select 1 from public.categories c
  where c.store_id = s.id and lower(c.name) = lower('تنظيف')
);

insert into public.categories (store_id, name, sort_order)
select s.id, 'أخرى', 4
from public.stores s
where not exists (
  select 1 from public.categories c
  where c.store_id = s.id and lower(c.name) = lower('أخرى')
);
