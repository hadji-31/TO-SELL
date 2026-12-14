-- Tosell — core schema
-- Single-store friendly, multi-store ready.
-- Money = numeric(12,2), stock = numeric(12,3), dates = timestamptz.

create extension if not exists pgcrypto;
create schema if not exists private;

-- ---------------------------------------------------------------------------
-- Stores / staff
-- ---------------------------------------------------------------------------
create table public.stores (
  id uuid primary key default gen_random_uuid(),
  name text not null default 'متجر البائع',
  currency text not null default 'دج',
  low_stock_threshold integer not null default 5 check (low_stock_threshold >= 0),
  phone text,
  whatsapp text,
  address text,
  opening_hours text,
  logo_path text,
  is_active boolean not null default true,
  invoice_seq bigint not null default 1000,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  store_id uuid not null references public.stores (id) on delete cascade,
  role text not null default 'owner' check (role in ('owner', 'staff')),
  full_name text,
  created_at timestamptz not null default now()
);

create index profiles_store_idx on public.profiles (store_id);

-- ---------------------------------------------------------------------------
-- Catalog
-- ---------------------------------------------------------------------------
create table public.categories (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores (id) on delete cascade,
  name text not null,
  sort_order integer not null default 0,
  created_at timestamptz not null default now()
);

create unique index categories_store_name_uidx
  on public.categories (store_id, lower(name));

create table public.products (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores (id) on delete cascade,
  category_id uuid references public.categories (id) on delete set null,
  name text not null,
  code text,
  description text,
  purchase_price numeric(12, 2) not null default 0 check (purchase_price >= 0),
  sell_price numeric(12, 2) not null default 0 check (sell_price >= 0),
  -- Optional manual sale price. Promotions can also lower the price.
  sale_price numeric(12, 2) check (sale_price is null or sale_price >= 0),
  sale_starts_at timestamptz,
  sale_ends_at timestamptz,
  quantity numeric(12, 3) not null default 0 check (quantity >= 0),
  low_stock_threshold integer check (low_stock_threshold is null or low_stock_threshold >= 0),
  image_path text,
  is_published boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index products_store_idx on public.products (store_id, is_published);
create index products_store_category_idx on public.products (store_id, category_id);
create unique index products_store_code_uidx
  on public.products (store_id, lower(code))
  where code is not null and btrim(code) <> '';

create table public.product_images (
  id uuid primary key default gen_random_uuid(),
  product_id uuid not null references public.products (id) on delete cascade,
  storage_path text not null,
  sort_order integer not null default 0,
  created_at timestamptz not null default now()
);

create index product_images_product_idx on public.product_images (product_id, sort_order);

-- ---------------------------------------------------------------------------
-- Customers
-- ---------------------------------------------------------------------------
create table public.customers (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores (id) on delete cascade,
  name text not null,
  phone text,
  notes text,
  loyalty_code text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index customers_store_idx on public.customers (store_id);
create index customers_store_phone_idx
  on public.customers (store_id, regexp_replace(coalesce(phone, ''), '\D', '', 'g'));
create unique index customers_store_loyalty_code_uidx
  on public.customers (store_id, upper(regexp_replace(loyalty_code, '[^A-Za-z0-9]', '', 'g')))
  where loyalty_code is not null;

-- ---------------------------------------------------------------------------
-- Promotions
-- ---------------------------------------------------------------------------
create table public.promotions (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores (id) on delete cascade,
  name text not null,
  kind text not null check (kind in ('percent', 'fixed')),
  value numeric(12, 2) not null check (value > 0),
  scope text not null default 'store' check (scope in ('store', 'category', 'product')),
  starts_at timestamptz,
  ends_at timestamptz,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (ends_at is null or starts_at is null or ends_at > starts_at)
);

create index promotions_store_active_idx
  on public.promotions (store_id, is_active, starts_at, ends_at);

create table public.promotion_targets (
  id uuid primary key default gen_random_uuid(),
  promotion_id uuid not null references public.promotions (id) on delete cascade,
  category_id uuid references public.categories (id) on delete cascade,
  product_id uuid references public.products (id) on delete cascade,
  check ((category_id is null) <> (product_id is null))
);

create index promotion_targets_promotion_idx on public.promotion_targets (promotion_id);
create index promotion_targets_product_idx on public.promotion_targets (product_id);
create index promotion_targets_category_idx on public.promotion_targets (category_id);

-- ---------------------------------------------------------------------------
-- Invoices / payments
-- ---------------------------------------------------------------------------
create table public.invoices (
  id uuid primary key,
  store_id uuid not null references public.stores (id) on delete cascade,
  invoice_number bigint not null,
  customer_id uuid references public.customers (id) on delete set null,
  created_by uuid references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),
  original_subtotal numeric(12, 2) not null default 0,
  subtotal numeric(12, 2) not null default 0,
  discount numeric(12, 2) not null default 0,
  points_discount numeric(12, 2) not null default 0,
  total numeric(12, 2) not null default 0,
  paid numeric(12, 2) not null default 0,
  remaining numeric(12, 2) not null default 0,
  pay_method text not null default 'cash' check (pay_method in ('cash', 'baridimob', 'debt')),
  status text not null default 'paid' check (status in ('paid', 'partial', 'debt')),
  due_date date,
  promotion_id uuid references public.promotions (id) on delete set null,
  points_earned integer not null default 0,
  points_redeemed integer not null default 0,
  note text,
  source text not null default 'seller' check (source in ('seller', 'shop')),
  created_at_local text,
  unique (store_id, invoice_number)
);

create index invoices_store_created_idx on public.invoices (store_id, created_at desc);
create index invoices_store_customer_idx on public.invoices (store_id, customer_id);
create index invoices_store_status_idx on public.invoices (store_id, status);

create table public.invoice_items (
  id uuid primary key default gen_random_uuid(),
  invoice_id uuid not null references public.invoices (id) on delete cascade,
  product_id uuid references public.products (id) on delete set null,
  name_snapshot text not null,
  quantity numeric(12, 3) not null check (quantity > 0),
  unit_price numeric(12, 2) not null check (unit_price >= 0),
  original_price numeric(12, 2) not null default 0,
  purchase_price_snapshot numeric(12, 2) not null default 0,
  line_total numeric(12, 2) not null
);

create index invoice_items_invoice_idx on public.invoice_items (invoice_id);

create table public.payments (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores (id) on delete cascade,
  invoice_id uuid not null references public.invoices (id) on delete cascade,
  amount numeric(12, 2) not null check (amount > 0),
  method text not null default 'cash',
  paid_at timestamptz not null default now(),
  client_id uuid not null unique,
  note text,
  created_by uuid references auth.users (id) on delete set null
);

create index payments_invoice_idx on public.payments (invoice_id);
create index payments_store_paid_idx on public.payments (store_id, paid_at desc);

create table public.stock_movements (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores (id) on delete cascade,
  product_id uuid not null references public.products (id) on delete cascade,
  delta numeric(12, 3) not null,
  reason text not null,
  invoice_id uuid references public.invoices (id) on delete set null,
  created_by uuid references auth.users (id) on delete set null,
  created_at timestamptz not null default now()
);

create index stock_movements_product_idx on public.stock_movements (product_id, created_at desc);
create index stock_movements_store_idx on public.stock_movements (store_id, created_at desc);

-- ---------------------------------------------------------------------------
-- Shop order requests
-- ---------------------------------------------------------------------------
create table public.orders (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores (id) on delete cascade,
  order_code text not null,
  client_id uuid unique,
  customer_id uuid references public.customers (id) on delete set null,
  customer_name text not null,
  customer_phone text not null,
  note text,
  fulfillment text not null default 'pickup' check (fulfillment in ('pickup', 'delivery')),
  address text,
  status text not null default 'pending'
    check (status in ('pending', 'confirmed', 'rejected', 'completed', 'cancelled', 'expired')),
  subtotal numeric(12, 2) not null default 0,
  discount numeric(12, 2) not null default 0,
  total numeric(12, 2) not null default 0,
  source text not null default 'shop',
  created_at timestamptz not null default now(),
  confirmed_at timestamptz,
  confirmed_by uuid references auth.users (id) on delete set null,
  invoice_id uuid references public.invoices (id) on delete set null,
  unique (store_id, order_code)
);

create index orders_store_status_idx on public.orders (store_id, status, created_at desc);
create index orders_store_phone_idx
  on public.orders (store_id, regexp_replace(customer_phone, '\D', '', 'g'), created_at desc);
create unique index orders_client_id_uidx on public.orders (client_id) where client_id is not null;

create table public.order_items (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references public.orders (id) on delete cascade,
  product_id uuid references public.products (id) on delete set null,
  name_snapshot text not null,
  quantity numeric(12, 3) not null check (quantity > 0),
  unit_price numeric(12, 2) not null check (unit_price >= 0),
  original_price numeric(12, 2) not null default 0,
  line_total numeric(12, 2) not null
);

create index order_items_order_idx on public.order_items (order_id);

-- ---------------------------------------------------------------------------
-- Loyalty
-- ---------------------------------------------------------------------------
create table public.loyalty_settings (
  store_id uuid primary key references public.stores (id) on delete cascade,
  is_active boolean not null default true,
  points_per_100 numeric(10, 2) not null default 1 check (points_per_100 >= 0),
  point_value numeric(10, 2) not null default 1 check (point_value >= 0),
  min_redeem_points integer not null default 100 check (min_redeem_points >= 0),
  expiry_days integer check (expiry_days is null or expiry_days > 0),
  updated_at timestamptz not null default now()
);

create table public.loyalty_ledger (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores (id) on delete cascade,
  customer_id uuid not null references public.customers (id) on delete cascade,
  invoice_id uuid references public.invoices (id) on delete set null,
  points integer not null,
  kind text not null check (kind in ('earn', 'redeem', 'adjust', 'expire', 'reversal')),
  note text,
  expires_at timestamptz,
  reversed_at timestamptz,
  created_by uuid references auth.users (id) on delete set null,
  created_at timestamptz not null default now()
);

create index loyalty_ledger_customer_idx on public.loyalty_ledger (customer_id, created_at desc);
create index loyalty_ledger_invoice_idx on public.loyalty_ledger (invoice_id);
create index loyalty_ledger_store_idx on public.loyalty_ledger (store_id, created_at desc);

-- ---------------------------------------------------------------------------
-- updated_at helper
-- ---------------------------------------------------------------------------
create or replace function private.set_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

create trigger stores_set_updated_at
  before update on public.stores
  for each row execute function private.set_updated_at();

create trigger products_set_updated_at
  before update on public.products
  for each row execute function private.set_updated_at();

create trigger customers_set_updated_at
  before update on public.customers
  for each row execute function private.set_updated_at();

create trigger promotions_set_updated_at
  before update on public.promotions
  for each row execute function private.set_updated_at();

create trigger loyalty_settings_set_updated_at
  before update on public.loyalty_settings
  for each row execute function private.set_updated_at();
