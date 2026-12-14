-- Optional demo catalog for local development.
-- Run with: supabase db reset   (local only)
-- Do NOT run this against production unless you want demo products.

with s as (
  select id from public.stores order by created_at limit 1
),
c as (
  select id, name from public.categories
  where store_id = (select id from s)
)
insert into public.products (
  store_id, category_id, name, code, description,
  purchase_price, sell_price, quantity, low_stock_threshold, is_published
)
select
  s.id,
  (select id from c where name = 'مواد غذائية' limit 1),
  v.name, v.code, v.description, v.purchase, v.sell, v.qty, 5, true
from s
cross join (values
  ('زيت المائدة 5 لتر', 'OIL5', 'زيت نباتي للطبخ', 850.00, 990.00, 24),
  ('سكر 1 كغ', 'SUGAR1', 'سكر أبيض', 95.00, 120.00, 60),
  ('فرينة 5 كغ', 'FAR5', 'فرينة ممتازة', 320.00, 390.00, 30),
  ('قهوة 250 غ', 'COF250', 'قهوة مطحونة', 180.00, 240.00, 18),
  ('مشروب غازي 2 لتر', 'SODA2', 'مشروب غازي بارد', 120.00, 160.00, 40),
  ('ماء معدني 1.5 لتر', 'WATER15', 'ماء معدني', 25.00, 40.00, 96),
  ('صابون غسيل 5 كغ', 'SOAP5', 'مسحوق غسيل', 420.00, 520.00, 14),
  ('شامبو 400 مل', 'SHAM400', 'شامبو للشعر', 210.00, 290.00, 11)
) as v(name, code, description, purchase, sell, qty)
where not exists (
  select 1 from public.products p where p.store_id = s.id
);
