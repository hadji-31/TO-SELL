# Tosell — cloud store + customer shop

Two static sites sharing one Supabase backend:

- `apps/shop` — public catalog with offers, cart, order requests, order tracking, and a loyalty card.
- `apps/seller` — seller workspace: auth, POS, offline sale queue, orders, promotions, customers, loyalty, invoices, debts, and financials.
- `supabase/` — schema, RLS, public views, and atomic RPCs for sales, orders, and loyalty.

The existing `../seller-store.html` is not modified. It remains the local fallback.

## What already works

- Complete Postgres schema: stores, staff, products, categories, promotions, customers, invoices, payments, order requests, loyalty ledger.
- Row Level Security on every table.
- Public views that expose **only** the catalog, prices, availability status, store info, and promotions. Cost prices, customers, invoices, and phone numbers are not exposed.
- Atomic `create_sale` RPC: server-side pricing, stock locks, invoice numbering, payments, loyalty earn/redeem.
- Public `submit_order`, `get_order_status`, `get_loyalty` RPCs.
- Seller-only `confirm_order` (accept), `complete_order` (deliver/final sale), `cancel_order`, `reject_order`, `pay_invoice`, `delete_sale`, `adjust_loyalty` RPCs.
- Two-step order flow: accepting an order **reserves stock** but does **not** create an invoice or award points. Cancelling releases the reservation. Delivery/handover releases the reservation and creates the final sale atomically.
- Customer shop UI: catalog, search, categories, offer badges, cart, checkout, order tracking, loyalty card.
- Seller app UI: auth, POS, product/customer CRUD, image upload, promotions, orders, invoices, debt payments, loyalty, financials, and an offline sale queue.
- One-time migration script for the old local backup.
- Partial debt down-payments: the paid amount stays writable when you choose “دين”.
- Invoice editing: customer, items, quantities, discount, due date, note, and points (payments stay in the payment history).
- Debt dashboard: aging, overdue badges, WhatsApp reminders, follow-up dates, and payment progress.
- Per-customer loyalty cards: front/back flip, QR + Code128 barcode, both-side print (85×54 mm), combined PNG, WhatsApp share, and a shop card page.
- Customer accounts: register once with the loyalty code + phone, then log in with phone/card + PIN. The account shows the card, points, and loyalty history. PINs are bcrypt-hashed and sessions last 30 days; the seller can reset a PIN or revoke the account.
- Loyalty v2: a locked `loyalty_accounts` balance, `balance_after` on every ledger row, idempotent manual adjustments with per-operation/daily caps, a rewards catalog, customer redemption requests, seller fulfillment/cancellation with automatic point refunds, an audit log, and a seller loyalty dashboard.
- The seller loyalty page lists customers with active loyalty accounts and their current points.
- The shop shows available quantity for each product (after accepted-order reservations).
- The customer account shows points, all previous invoices with items, and the total outstanding debt. Loyalty cards no longer show the customer's personal points balance; points are shown inside the account.

## Quick start

### 1. Create a Supabase project

Create a project in [Supabase](https://supabase.com) (choose a region close to Algeria, e.g. Frankfurt/Paris). Then:

```bash
npx supabase login
npx supabase link --project-ref YOUR_PROJECT_REF
npx supabase db push
```

This applies the migrations in `supabase/migrations`.

### 2. Create the seller account

In Supabase Dashboard → **Authentication → Users → Add user**:

- email: the seller's email
- password: a real password
- **Auto Confirm User**: enabled

The `on_auth_user_created` trigger makes the first auth user the owner of the first store.

### 3. Set store details

In the SQL editor:

```sql
update public.stores
set name = 'اسم المتجر',
    phone = '05xxxxxxxx',
    whatsapp = '2135xxxxxxxx',
    address = 'العنوان',
    opening_hours = 'من 8:00 إلى 20:00'
where id = (select id from public.stores order by created_at limit 1);

update public.loyalty_settings
set points_per_100 = 1,      -- points per 100 DZD paid
    point_value = 1,         -- DZD per point
    min_redeem_points = 100,
    expiry_days = null       -- points do not expire in v1
where store_id = (select id from public.stores order by created_at limit 1);
```

### 4. Configure the shop

Edit `apps/shop/config.js`:

```js
window.TOSELL_CONFIG = {
  supabaseUrl: 'https://YOUR-PROJECT.supabase.co',
  supabaseAnonKey: 'YOUR-ANON-KEY',
  storeId: '',
  turnstileSiteKey: ''
};
```

Use the **anon public** key from Project Settings → API. Never put the `service_role` key in a client file.

### 5. Run locally

Any static server works:

```bash
npx serve apps/shop
# or
python -m http.server 8080 --directory apps/shop
```

Open the printed URL. If Supabase is not configured, the shop shows a setup banner.

### 6. Deploy to Cloudflare Pages

Create two Pages projects from the same repository:

| Project | Root directory | Build command | Output directory |
|---|---|---|---|
| `tosell-shop` | `apps/shop` | *(empty)* | `.` |
| `tosell-seller` | `apps/seller` | *(empty)* | `.` |

Or deploy directly:

```bash
npx wrangler pages deploy apps/shop --project-name tosell-shop
npx wrangler pages deploy apps/seller --project-name tosell-seller
```

Add the resulting `*.pages.dev` URLs (and custom domains) to Supabase → **Authentication → URL Configuration → Redirect URLs** when the seller app starts using auth.

### 7. Verify security with the anon key

```bash
# Must return [] / no rows (RLS blocks it)
curl "https://YOUR-PROJECT.supabase.co/rest/v1/customers?select=*" \
  -H "apikey: YOUR-ANON-KEY" \
  -H "Authorization: Bearer YOUR-ANON-KEY"

# Must return the public catalog
curl "https://YOUR-PROJECT.supabase.co/rest/v1/public_catalog?select=name,final_price,stock_status" \
  -H "apikey: YOUR-ANON-KEY" \
  -H "Authorization: Bearer YOUR-ANON-KEY"
```

## Project layout

```
tosell/
  apps/
    shop/
      index.html
      styles.css
      config.js
      src/
        supabase.js
        app.js
    seller/              # cloud seller workspace
  supabase/
    migrations/          # schema, helpers, views, RLS, RPCs, debts, accounts
    seed.sql             # optional demo products (local only)
  scripts/
    migrate-backup.mjs   # one-time import from the old local app
```

## Backend regression test

The SQL has a real Postgres test suite (embedded Postgres + Supabase stubs):

```bash
cd scripts
npm install
npm run test:sql
```

It applies every migration, seeds the demo catalog, then verifies:

- anon can read the public views but not `customers` / cost columns;
- a seller can read their store, and a second auth user sees nothing;
- `create_sale` is atomic, numbering is correct, and retries are idempotent;
- partial debt down-payments and debt payments work;
- invoice editing restores/applies stock, reverses/reapplies loyalty, and handles overpayment;
- `seller_debts` and `debt_followups` work under RLS;
- promotions pick the best price;
- loyalty earn, redeem, debt payments, and reversal on invoice deletion work;
- `submit_order` / `get_order_status` / `confirm_order` (accept) / `complete_order` (final sale) / `cancel_order` work, including stock timing and rate limiting;
- customer account register/login by phone and card code, rate limiting, PIN reset, session revocation, and account RPC isolation work;
- loyalty accounts stay non-negative under concurrent-style redeems; `balance_after` and idempotent adjustments are correct;
- rewards can be created, redeemed idempotently, fulfilled, cancelled with a point refund, and restocked; out-of-stock and double-spend paths are rejected;
- the public card no longer returns history or total spend; the audit log records seller loyalty actions;
- anon cannot read `customer_accounts` / `customer_sessions`, write to `loyalty_rewards`, or write to base tables.

## Migrating the old local app

1. In the old `seller-store.html`, use the existing export button to download the JSON backup.
2. Run the migration script with a **service_role** key (server-side only):

```bash
cd scripts
npm install
SUPABASE_URL="https://YOUR-PROJECT.supabase.co" \
SUPABASE_SERVICE_ROLE_KEY="YOUR-SERVICE-ROLE-KEY" \
STORE_ID="YOUR-STORE-UUID" \
node migrate-backup.mjs "C:\path\to\tosell_backup.json"
```

The script imports products, customers, invoices, items, and payments **without touching current stock** (the local app's quantity is already post-sale). Product images are not in the old JSON export; re-upload them from the seller app.

## Security model

- `anon` can only:
  - read `public_store`, `public_catalog`, `public_promotions`
  - call `submit_order`, `get_order_status`, `get_loyalty` (the public card has no history or total spend)
  - call `customer_register`, `customer_login`, `customer_get_account`, `customer_logout`
  - call `customer_list_rewards`, `customer_list_redemptions`, `redeem_reward` with a valid customer session token (scoped to that customer)
- `authenticated` seller can read/write only their `store_id`.
- `loyalty_accounts`, `loyalty_rewards`, `loyalty_redemptions`, and `loyalty_audit_log` are **select-only** for sellers; all writes go through security-definer RPCs.
- The loyalty ledger is append-only. A trigger locks the customer account row, enforces a non-negative spendable balance, stamps `balance_after`, and converts a reversal shortfall into internal point debt instead of a negative balance.
- Manual adjustments are idempotent and limited per transaction and per day. Reward redemptions are idempotent and lock both the account and the reward row.
- Invoice and stock mutations go through `security definer` RPCs. Direct writes are not granted.
- The `product-images` bucket is public for reads; uploads are restricted to `store_id/...`.
- The customer shop never receives cost prices, customer records, invoices, or phone numbers.

## Loyalty cards, debts, and invoice editing

Run the newest migration once:

```bash
npx supabase db push
```

Then in the seller app → **الإعدادات** set **رابط صفحة التسوق** (for example `https://shop.yourdomain.com` or `http://localhost:4175`). The loyalty card QR and share link use this URL.

- **Loyalty cards:** every customer gets a card automatically. Seller → **الزبائن** → the ID-card icon. The card flips between a front (name, code, points, QR) and a back (Code128 barcode, loyalty rules, store phone/address/hours). You can print both sides at 85×54 mm, download a combined PNG, share it, copy its link, or regenerate the code. The shop opens the same card from `?loyalty=CODE`.
- **Customer accounts:** the customer opens **حسابي** in the shop and either creates an account (loyalty code + phone + PIN) or logs in (phone or card code + PIN). The account shows the flip card (without a personal points balance), points, cash value, all previous invoices with items, total outstanding debt, rewards, redemption requests, and last 50 loyalty movements. It does not expose cost prices, other customers, or seller data.
- **Forgotten PIN:** seller → **الزبائن** → the key icon next to an account-enabled customer. This revokes the old PIN and all sessions; the customer creates a new PIN from the shop with the same card code and phone.
- **Account badge:** the customer list shows **حساب مفعل** or **لا يوجد حساب** beside each name.
- **Rewards:** seller → **الولاء** → **مكافأة جديدة**. Set the name, description, points cost, stock (empty = unlimited), and category. Customers see active rewards in **حسابي** and can redeem them with points.
- **Redemption lifecycle:** a customer redemption starts as **قيد التسليم**. The seller can **تم التسليم** or cancel it. Cancelling refunds the points and restores stock. Fulfilled requests cannot be cancelled.
- **Loyalty dashboard:** seller → **الولاء** shows members, points issued/redeemed, outstanding point liability, pending redemptions, recent requests, and top rewards.
- **Manual adjustment safety:** adjustments are idempotent and capped by **حد تعديل النقاط لكل عملية** and **حد تعديل النقاط اليومي** in **الإعدادات**.
- **Public card privacy:** opening `?loyalty=CODE` shows the card and member-since date, but **not** points, total spend, or points history. Points, invoices, debt, rewards, and history require the PIN account.
- **Debts:** seller → **الديون**. Shows total, overdue, due-soon, aging, WhatsApp reminders, follow-up dates, and a payment-progress bar.
- **Debt down-payments:** choose **دين (آجل)** and type any amount in **المبلغ المدفوع**. Empty means full debt; a value is a down payment and the rest stays debt.
- **Invoice editing:** invoice details → **تعديل**. Items, customer, discount, due date, note, and redeemed points can change. Paid amounts remain in the payment history; use **تسديد دين** for additional payments. If the new total is lower than what was already paid, the invoice is marked paid with an overpayment warning.

## Order flow

Orders are requests, not sales, until handover:

- **pending** — the customer submitted a request. The seller can accept or reject it.
- **confirmed** — the seller accepted. The order quantity is moved from **available stock** to **reserved stock**. No invoice, no sale, no points yet. The seller sees **بانتظار التسليم**.
- **completed** — the seller delivered/handed over the order. The reservation is released, then `complete_order` creates the invoice, deducts the sold stock, records the payment, and awards/redeems points atomically. The seller sees **تم التسليم**.
- **cancelled / rejected** — no invoice, no points. Cancelling an accepted order releases its reserved stock.
- Delivery is idempotent: retrying the same order returns the existing invoice instead of charging twice.
- **Stock model:** `products.quantity` is the available quantity; `products.reserved_quantity` is held for accepted orders. Physical stock is the sum. The seller inventory shows the reserved quantity, and the catalog only offers available stock.
- Existing orders that were previously “confirmed” with an invoice were migrated to **completed** by `20261209000100_order_accept_deliver.sql`. Reservations were added by `20261209000200_order_stock_reservations.sql`.

The UI uses a Uiverse-inspired gradient/glass theme: Cairo + Space Grotesk, indigo/violet/cyan gradients, translucent surfaces, rounded cards, and subtle motion. Both apps support light and dark mode.

## Troubleshooting

Run the diagnostic script first:

```powershell
cd C:\Users\DELL\Desktop\app\tosell\scripts
npm install
npm run check
```

To test the actual seller login without sharing the password:

```powershell
$env:TEST_EMAIL="your-seller-email"
$env:TEST_PASSWORD="your-password"
npm run check
```

It reports whether the project is reachable, migrations are applied, auth is configured, the login works, and whether the user actually has a profile/store.

### “The login button does nothing”
You are probably opening `index.html` directly from disk (`file://`). Browsers block ES modules there. Use a local server:

```powershell
cd C:\Users\DELL\Desktop\app\tosell
node scripts\serve.mjs apps\seller 4176
```

Then open `http://localhost:4176`. For the shop, use `apps\shop` and port `4175`. On Cloudflare Pages this is handled automatically.

### “Invalid login credentials”
- The user does not exist, or the password is wrong.
- Supabase → **Authentication → Users** → open the user → reset the password.
- Create the user **after** the migrations are applied, with **Auto Confirm User** enabled.

### “Email not confirmed”
Supabase has `mailer_autoconfirm = false` by default. Either:
- open the user in **Authentication → Users** and confirm the email, or
- delete and recreate the user with **Auto Confirm User** checked.

### “Logged in but no store”
The auth user exists, but the `profiles` row is missing (usually because the user was created before the trigger/migrations). Run this once in the SQL Editor, replacing the email:

```sql
insert into public.profiles (id, store_id, role, full_name)
select u.id,
       (select id from public.stores order by created_at limit 1),
       'owner',
       u.email
from auth.users u
where u.email = 'YOUR_SELLER_EMAIL'
on conflict (id) do nothing;
```

Then log in again.

### “The shop is empty”
`public_catalog` has no products. `supabase/seed.sql` is a local demo seed and is **not** applied by `supabase db push`. Add products from the seller app, or paste `supabase/seed.sql` into the SQL Editor once to create demo products.

### Security check
In Supabase → **Authentication → Providers → Email**, disable **Allow new users to sign up**. Customers do not need accounts; only the seller should have one.

## Next milestones

1. Cloudflare Turnstile + edge rate limiting for `submit_order`.
2. New-order notifications (WhatsApp/Telegram/email/browser push).
3. Points expiry with FIFO batches (points do not expire in v1).
4. Scheduled backups, monitoring, and a real restore flow.
5. Optional categories manager, multiple product images, and seller logo upload.

## Known limitations (v1)

- Product/customer/promotion edits require a connection. Offline mode queues **sales** only.
- Accepted orders reserve stock; pending requests do not. The seller inventory shows available and reserved quantities separately.
- The shop requires a Supabase URL + anon key in `config.js`.
- Vercel is not used; Cloudflare Pages is the recommended host.
- Loyalty points do not expire in this version.
- New shop orders appear in the seller app; there is no WhatsApp/SMS push notification yet.
- Invoice payments are not edited directly; use **تسديد دين**. Overpayments are shown but not refunded automatically.
- The seller app loads the last 300 invoices and 100 orders; older records remain in Supabase but are not shown until the limits are raised.
- Disable public sign-up in Supabase → Authentication → Providers → Email.
