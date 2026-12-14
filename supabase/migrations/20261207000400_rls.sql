-- Tosell — Row Level Security and storage policies

-- ---------------------------------------------------------------------------
-- Enable RLS
-- ---------------------------------------------------------------------------
alter table public.stores enable row level security;
alter table public.profiles enable row level security;
alter table public.categories enable row level security;
alter table public.products enable row level security;
alter table public.product_images enable row level security;
alter table public.customers enable row level security;
alter table public.promotions enable row level security;
alter table public.promotion_targets enable row level security;
alter table public.invoices enable row level security;
alter table public.invoice_items enable row level security;
alter table public.payments enable row level security;
alter table public.stock_movements enable row level security;
alter table public.orders enable row level security;
alter table public.order_items enable row level security;
alter table public.loyalty_settings enable row level security;
alter table public.loyalty_ledger enable row level security;

-- ---------------------------------------------------------------------------
-- Stores / profiles
-- ---------------------------------------------------------------------------
drop policy if exists stores_select_member on public.stores;
create policy stores_select_member on public.stores
  for select to authenticated
  using (private.is_store_member(id));

drop policy if exists stores_update_member on public.stores;
create policy stores_update_member on public.stores
  for update to authenticated
  using (private.is_store_member(id))
  with check (private.is_store_member(id));

drop policy if exists profiles_select_self on public.profiles;
create policy profiles_select_self on public.profiles
  for select to authenticated
  using (id = auth.uid());

drop policy if exists profiles_update_self on public.profiles;
create policy profiles_update_self on public.profiles
  for update to authenticated
  using (id = auth.uid())
  with check (id = auth.uid());

-- ---------------------------------------------------------------------------
-- Catalog
-- ---------------------------------------------------------------------------
drop policy if exists categories_member_all on public.categories;
create policy categories_member_all on public.categories
  for all to authenticated
  using (private.is_store_member(store_id))
  with check (private.is_store_member(store_id));

drop policy if exists products_member_all on public.products;
create policy products_member_all on public.products
  for all to authenticated
  using (private.is_store_member(store_id))
  with check (private.is_store_member(store_id));

drop policy if exists product_images_member_all on public.product_images;
create policy product_images_member_all on public.product_images
  for all to authenticated
  using (
    exists (
      select 1 from public.products p
      where p.id = product_id
        and private.is_store_member(p.store_id)
    )
  )
  with check (
    exists (
      select 1 from public.products p
      where p.id = product_id
        and private.is_store_member(p.store_id)
    )
  );

-- ---------------------------------------------------------------------------
-- Customers
-- ---------------------------------------------------------------------------
drop policy if exists customers_member_all on public.customers;
create policy customers_member_all on public.customers
  for all to authenticated
  using (private.is_store_member(store_id))
  with check (private.is_store_member(store_id));

-- ---------------------------------------------------------------------------
-- Promotions
-- ---------------------------------------------------------------------------
drop policy if exists promotions_member_all on public.promotions;
create policy promotions_member_all on public.promotions
  for all to authenticated
  using (private.is_store_member(store_id))
  with check (private.is_store_member(store_id));

drop policy if exists promotion_targets_member_all on public.promotion_targets;
create policy promotion_targets_member_all on public.promotion_targets
  for all to authenticated
  using (
    exists (
      select 1 from public.promotions pr
      where pr.id = promotion_id
        and private.is_store_member(pr.store_id)
    )
  )
  with check (
    exists (
      select 1 from public.promotions pr
      where pr.id = promotion_id
        and private.is_store_member(pr.store_id)
    )
  );

-- ---------------------------------------------------------------------------
-- Invoices / payments / stock
-- Writes are intentionally RPC-only (security definer), so no insert/update
-- policies are defined here.
-- ---------------------------------------------------------------------------
drop policy if exists invoices_member_select on public.invoices;
create policy invoices_member_select on public.invoices
  for select to authenticated
  using (private.is_store_member(store_id));

drop policy if exists invoice_items_member_select on public.invoice_items;
create policy invoice_items_member_select on public.invoice_items
  for select to authenticated
  using (
    exists (
      select 1 from public.invoices i
      where i.id = invoice_id
        and private.is_store_member(i.store_id)
    )
  );

drop policy if exists payments_member_select on public.payments;
create policy payments_member_select on public.payments
  for select to authenticated
  using (private.is_store_member(store_id));

drop policy if exists stock_movements_member_select on public.stock_movements;
create policy stock_movements_member_select on public.stock_movements
  for select to authenticated
  using (private.is_store_member(store_id));

-- ---------------------------------------------------------------------------
-- Orders
-- ---------------------------------------------------------------------------
drop policy if exists orders_member_select on public.orders;
create policy orders_member_select on public.orders
  for select to authenticated
  using (private.is_store_member(store_id));

drop policy if exists order_items_member_select on public.order_items;
create policy order_items_member_select on public.order_items
  for select to authenticated
  using (
    exists (
      select 1 from public.orders o
      where o.id = order_id
        and private.is_store_member(o.store_id)
    )
  );

-- ---------------------------------------------------------------------------
-- Loyalty
-- ---------------------------------------------------------------------------
drop policy if exists loyalty_settings_member_all on public.loyalty_settings;
create policy loyalty_settings_member_all on public.loyalty_settings
  for all to authenticated
  using (private.is_store_member(store_id))
  with check (private.is_store_member(store_id));

drop policy if exists loyalty_ledger_member_select on public.loyalty_ledger;
create policy loyalty_ledger_member_select on public.loyalty_ledger
  for select to authenticated
  using (private.is_store_member(store_id));

-- ---------------------------------------------------------------------------
-- Storage: public product images, seller-only uploads
-- ---------------------------------------------------------------------------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'product-images',
  'product-images',
  true,
  5242880,
  array['image/jpeg', 'image/png', 'image/webp', 'image/gif']
)
on conflict (id) do update
set public = excluded.public,
    file_size_limit = excluded.file_size_limit,
    allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists product_images_public_read on storage.objects;
create policy product_images_public_read on storage.objects
  for select
  using (bucket_id = 'product-images');

drop policy if exists product_images_seller_insert on storage.objects;
create policy product_images_seller_insert on storage.objects
  for insert to authenticated
  with check (
    bucket_id = 'product-images'
    and (storage.foldername(name))[1] = private.current_store_id()::text
  );

drop policy if exists product_images_seller_update on storage.objects;
create policy product_images_seller_update on storage.objects
  for update to authenticated
  using (
    bucket_id = 'product-images'
    and (storage.foldername(name))[1] = private.current_store_id()::text
  )
  with check (
    bucket_id = 'product-images'
    and (storage.foldername(name))[1] = private.current_store_id()::text
  );

drop policy if exists product_images_seller_delete on storage.objects;
create policy product_images_seller_delete on storage.objects
  for delete to authenticated
  using (
    bucket_id = 'product-images'
    and (storage.foldername(name))[1] = private.current_store_id()::text
  );
