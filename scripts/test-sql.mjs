import EmbeddedPostgres from 'embedded-postgres';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MIGRATIONS = path.join(REPO, 'supabase/migrations');
const SEED = path.join(REPO, 'supabase/seed.sql');
const DB_DIR = path.join(REPO, 'supabase/.test-db');

const pg = new EmbeddedPostgres({
  databaseDir: DB_DIR,
  user: 'postgres',
  password: 'postgres',
  port: 55432,
  persistent: false,
  initdbFlags: ['--encoding=UTF8', '--locale=C'],
  autoRehydrateSymlinks: true
});

fs.rmSync(DB_DIR, { recursive: true, force: true });

let client;

function log(title) {
  console.log(`\n=== ${title} ===`);
}

async function main() {
  await pg.initialise();
  await pg.start();
  await pg.createDatabase('tosell_test');
  client = pg.getPgClient('tosell_test');
  await client.connect();

  log('Stubs (Supabase roles / auth / storage)');
  await client.query(`
    create role anon nologin;
    create role authenticated nologin;
    create role service_role nologin bypassrls;

    create schema auth;
    create table auth.users (
      id uuid primary key default gen_random_uuid(),
      email text
    );
    create or replace function auth.uid()
    returns uuid language sql stable
    as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
    grant usage on schema auth to anon, authenticated, service_role;
    grant select on auth.users to service_role;

    create schema storage;
    create table storage.buckets (
      id text primary key,
      name text not null,
      public boolean default false,
      file_size_limit bigint,
      allowed_mime_types text[]
    );
    create table storage.objects (
      id uuid primary key default gen_random_uuid(),
      bucket_id text,
      name text,
      owner uuid,
      created_at timestamptz default now()
    );
    alter table storage.objects enable row level security;
    create or replace function storage.foldername(p_name text)
    returns text[] language sql immutable
    as $$ select string_to_array(p_name, '/') $$;
    grant usage on schema storage to anon, authenticated, service_role;
    grant select on storage.buckets to anon, authenticated;
    grant select on storage.objects to anon;
    grant select, insert, update, delete on storage.objects to authenticated;
  `);
  console.log('OK');

  log('Migrations');
  const files = fs.readdirSync(MIGRATIONS).filter((name) => name.endsWith('.sql')).sort();
  for (const file of files) {
    const sql = fs.readFileSync(path.join(MIGRATIONS, file), 'utf8');
    try {
      await client.query(sql);
      console.log(`OK   ${file}`);
    } catch (error) {
      console.error(`FAIL ${file}`);
      console.error(error.message);
      if (error.position) console.error(`position ${error.position}`);
      if (error.where) console.error(error.where);
      process.exitCode = 1;
      return;
    }
  }

  log('Seed catalog');
  await client.query(fs.readFileSync(SEED, 'utf8'));
  console.log('OK');

  const store = (await client.query('select id from public.stores order by created_at limit 1')).rows[0];
  const product = (await client.query('select id, sell_price, quantity from public.products order by name limit 1')).rows[0];
  console.log({ store: store.id, product });

  log('Create seller profile');
  const userId = (await client.query(`insert into auth.users (email) values ('seller@test.local') returning id`)).rows[0].id;
  const profile = (await client.query('select * from public.profiles where id = $1', [userId])).rows[0];
  console.log({ userId, profileStore: profile?.store_id, role: profile?.role });

  log('Anon public views');
  await client.query('set role anon');
  const catalog = await client.query('select count(*)::int as n from public.public_catalog');
  const catalogCols = await client.query('select stock_status, available_quantity from public.public_catalog limit 1');
  const storeView = await client.query('select name, loyalty_enabled from public.public_store');
  let anonCustomersError = null;
  try {
    await client.query('select count(*) from public.customers');
  } catch (error) {
    anonCustomersError = error.message;
  }
  await client.query('reset role');
  console.log({ catalog: catalog.rows[0], catalogCols: catalogCols.rows[0], store: storeView.rows[0], anonCustomersError });

  log('Authenticated seller view + RLS');
  await client.query(`select set_config('request.jwt.claim.sub', $1, false)`, [userId]);
  await client.query('set role authenticated');
  const productsAsSeller = await client.query('select count(*)::int as n from public.products');
  const customersAsSeller = await client.query('select count(*)::int as n from public.seller_customers');
  await client.query('reset role');
  console.log({ productsAsSeller: productsAsSeller.rows[0], customersAsSeller: customersAsSeller.rows[0] });

  log('Create customer (postgres)');
  const customer = (await client.query(`
    insert into public.customers (store_id, name, phone, loyalty_code)
    values ($1, 'محمد أمين', '0550123456', 'A7K2-9QX4')
    returning *
  `, [store.id])).rows[0];
  console.log({ customerId: customer.id, code: customer.loyalty_code });

  log('Create sale RPC (authenticated)');
  const clientId = crypto.randomUUID();
  await client.query(`select set_config('request.jwt.claim.sub', $1, false)`, [userId]);
  await client.query('set role authenticated');
  const sale = await client.query(`select public.create_sale($1::jsonb) as result`, [JSON.stringify({
    store_id: store.id,
    client_id: clientId,
    customer_id: customer.id,
    items: [{ product_id: product.id, quantity: 2 }],
    discount: 0,
    paid: null,
    pay_method: 'cash',
    redeem_points: 0,
    source: 'seller'
  })]);
  const duplicate = await client.query(`select public.create_sale($1::jsonb) as result`, [JSON.stringify({
    store_id: store.id,
    client_id: clientId,
    customer_id: customer.id,
    items: [{ product_id: product.id, quantity: 2 }],
    discount: 0,
    paid: null,
    pay_method: 'cash',
    redeem_points: 0,
    source: 'seller'
  })]);
  await client.query('reset role');
  console.log({ sale: sale.rows[0].result, duplicate: duplicate.rows[0].result });

  log('Loyalty lookup (anon)');
  await client.query('set role anon');
  const loyalty = await client.query(`select public.get_loyalty('A7K2-9QX4') as result`);
  await client.query('reset role');
  console.log({ loyalty: loyalty.rows[0].result, leaksPoints: Object.hasOwn(loyalty.rows[0].result || {}, 'balance') });

  log('Submit order (anon)');
  await client.query('set role anon');
  const order = await client.query(`select public.submit_order($1::jsonb) as result`, [JSON.stringify({
    store_id: store.id,
    client_id: crypto.randomUUID(),
    customer_name: 'سارة',
    customer_phone: '0660998877',
    note: 'اتصل قبل التسليم',
    fulfillment: 'pickup',
    items: [{ product_id: product.id, quantity: 1 }]
  })]);
  const orderCode = order.rows[0].result?.order_code;
  const status = orderCode
    ? await client.query(`select public.get_order_status($1) as result`, [orderCode])
    : null;
  await client.query('reset role');
  console.log({ order: order.rows[0].result, status: status?.rows[0].result });

  log('Accept order (not a sale)');
  await client.query(`select set_config('request.jwt.claim.sub', $1, false)`, [userId]);
  await client.query('set role authenticated');
  const accept = await client.query(`select public.confirm_order($1::uuid) as result`, [order.rows[0].result.order_id]);
  const acceptedOrder = await client.query(
    `select status, invoice_id, confirmed_at, completed_at, stock_reserved
       from public.orders where id = $1`,
    [order.rows[0].result.order_id]
  );
  const stockAfterAccept = await client.query(
    'select quantity, reserved_quantity from public.products where id = $1',
    [product.id]
  );
  const invoiceAfterAccept = await client.query('select count(*)::int as n from public.invoices');
  await client.query('reset role');

  await client.query('set role anon');
  const statusAfterAccept = await client.query(`select public.get_order_status($1) as result`, [orderCode]);
  await client.query('reset role');
  console.log({
    accept: accept.rows[0].result,
    acceptedOrder: acceptedOrder.rows[0],
    stockAfterAccept: stockAfterAccept.rows[0],
    invoiceAfterAccept: invoiceAfterAccept.rows[0],
    statusAfterAccept: statusAfterAccept.rows[0].result
  });

  log('Complete order (final sale)');
  await client.query(`select set_config('request.jwt.claim.sub', $1, false)`, [userId]);
  await client.query('set role authenticated');
  const complete = await client.query(
    `select public.complete_order($1::uuid, null, 'cash', 0, null, null, 0) as result`,
    [order.rows[0].result.order_id]
  );
  const completedOrder = await client.query(
    `select status, invoice_id, confirmed_at, completed_at, stock_reserved
       from public.orders where id = $1`,
    [order.rows[0].result.order_id]
  );
  await client.query('reset role');

  log('Final stock + invoice count');
  const finalProduct = await client.query(
    'select quantity, reserved_quantity from public.products where id = $1',
    [product.id]
  );
  const invoiceCount = await client.query('select count(*)::int as n from public.invoices');
  const ledger = await client.query('select points, kind from public.loyalty_ledger order by created_at');
  await client.query('set role anon');
  const statusAfterComplete = await client.query(`select public.get_order_status($1) as result`, [orderCode]);
  await client.query('reset role');
  console.log({
    complete: complete.rows[0].result,
    completedOrder: completedOrder.rows[0],
    finalProduct: finalProduct.rows[0],
    invoiceCount: invoiceCount.rows[0],
    ledger: ledger.rows,
    statusAfterComplete: statusAfterComplete.rows[0].result
  });

  log('Cancel an accepted order (no invoice, no stock movement)');
  const cancelOrder = await client.query(
    `insert into public.orders (
       store_id, order_code, customer_name, customer_phone, fulfillment, status, subtotal, total
     ) values ($1, 'TS-CANCEL1', 'Cancel Test', '0660998878', 'pickup', 'pending', 500, 500)
     returning id`,
    [store.id]
  );
  const cancelOrderId = cancelOrder.rows[0].id;
  await client.query(
    `insert into public.order_items (
       order_id, product_id, name_snapshot, quantity, unit_price, original_price, line_total
     ) values ($1, $2, 'V', 1, 500, 500, 500)`,
    [cancelOrderId, product.id]
  );
  const stockBeforeAcceptCancel = await client.query('select quantity, reserved_quantity from public.products where id = $1', [product.id]);
  const invoiceBeforeCancel = await client.query('select count(*)::int as n from public.invoices');
  await client.query(`select set_config('request.jwt.claim.sub', $1, false)`, [userId]);
  await client.query('set role authenticated');
  const acceptCancel = await client.query(`select public.confirm_order($1::uuid) as result`, [cancelOrderId]);
  const stockAfterAcceptCancel = await client.query('select quantity, reserved_quantity from public.products where id = $1', [product.id]);
  const cancel = await client.query(`select public.cancel_order($1::uuid) as result`, [cancelOrderId]);
  await client.query('reset role');
  const cancelledOrder = await client.query(
    `select status, invoice_id, completed_at, stock_reserved from public.orders where id = $1`,
    [cancelOrderId]
  );
  const stockAfterCancel = await client.query('select quantity, reserved_quantity from public.products where id = $1', [product.id]);
  const invoiceAfterCancel = await client.query('select count(*)::int as n from public.invoices');
  console.log({
    acceptCancel: acceptCancel.rows[0].result,
    cancel: cancel.rows[0].result,
    cancelledOrder: cancelledOrder.rows[0],
    stockBeforeAcceptCancel: stockBeforeAcceptCancel.rows[0],
    stockAfterAcceptCancel: stockAfterAcceptCancel.rows[0],
    stockAfterCancel: stockAfterCancel.rows[0],
    invoiceBeforeCancel: invoiceBeforeCancel.rows[0],
    invoiceAfterCancel: invoiceAfterCancel.rows[0]
  });

  log('Promotion pricing');
  await client.query(`
    insert into public.promotions (store_id, name, kind, value, scope, is_active)
    values ($1, 'خصم المتجر 10%', 'percent', 10, 'store', true)
  `, [store.id]);
  await client.query(`
    insert into public.promotions (store_id, name, kind, value, scope, is_active)
    values ($1, 'خصم منتج 120', 'fixed', 120, 'product', true)
  `, [store.id]);
  const productPromo = (await client.query('select id from public.promotions where name = $1', ['خصم منتج 120'])).rows[0];
  await client.query(`
    insert into public.promotion_targets (promotion_id, product_id)
    values ($1, $2)
  `, [productPromo.id, product.id]);

  await client.query('set role anon');
  const priced = await client.query(`
    select name, original_price, final_price, discount_percent
    from public.public_catalog
    where id = $1
  `, [product.id]);
  let catalogLeakError = null;
  try {
    await client.query('select purchase_price from public.public_catalog limit 1');
  } catch (error) {
    catalogLeakError = error.message;
  }
  await client.query('reset role');
  console.log({ priced: priced.rows[0], catalogLeakError });

  log('Loyalty top-up + redemption');
  await client.query(`select set_config('request.jwt.claim.sub', $1, false)`, [userId]);
  await client.query('set role authenticated');
  const topup = await client.query(`select public.adjust_loyalty($1, 81, 'test top-up') as result`, [customer.id]);
  const redeemSale = await client.query(`select public.create_sale($1::jsonb) as result`, [JSON.stringify({
    store_id: store.id,
    client_id: crypto.randomUUID(),
    customer_id: customer.id,
    items: [{ product_id: product.id, quantity: 1 }],
    discount: 0,
    paid: null,
    pay_method: 'cash',
    redeem_points: 100,
    source: 'seller'
  })]);
  await client.query('reset role');
  console.log({ topup: topup.rows[0].result, redeemSale: redeemSale.rows[0].result });

  log('Debt sale + payment + reversal');
  await client.query(`select set_config('request.jwt.claim.sub', $1, false)`, [userId]);
  await client.query('set role authenticated');
  const debtSale = await client.query(`select public.create_sale($1::jsonb) as result`, [JSON.stringify({
    store_id: store.id,
    client_id: crypto.randomUUID(),
    customer_id: customer.id,
    items: [{ product_id: product.id, quantity: 1 }],
    discount: 0,
    paid: 0,
    pay_method: 'debt',
    due_date: '2026-12-31',
    source: 'seller'
  })]);
  const debtInvoiceId = debtSale.rows[0].result.invoice_id;
  const payment1 = await client.query(`select public.pay_invoice($1::jsonb) as result`, [JSON.stringify({
    invoice_id: debtInvoiceId,
    amount: 400,
    method: 'cash',
    client_id: crypto.randomUUID()
  })]);
  const payment2 = await client.query(`select public.pay_invoice($1::jsonb) as result`, [JSON.stringify({
    invoice_id: debtInvoiceId,
    amount: 99999,
    method: 'baridimob',
    client_id: crypto.randomUUID()
  })]);
  await client.query('reset role');
  console.log({ debtSale: debtSale.rows[0].result, payment1: payment1.rows[0].result, payment2: payment2.rows[0].result });

  log('Delete debt invoice (stock + points reversal)');
  const beforeDelete = await client.query('select quantity from public.products where id = $1', [product.id]);
  await client.query(`select set_config('request.jwt.claim.sub', $1, false)`, [userId]);
  await client.query('set role authenticated');
  const deleted = await client.query(`select public.delete_sale($1::uuid) as result`, [debtInvoiceId]);
  await client.query('reset role');
  const afterDelete = await client.query('select quantity from public.products where id = $1', [product.id]);
  const balanceAfterDelete = await client.query(`select public.get_loyalty('A7K2-9QX4') as result`);
  console.log({ beforeDelete: beforeDelete.rows[0], deleted: deleted.rows[0].result, afterDelete: afterDelete.rows[0], balanceAfterDelete: balanceAfterDelete.rows[0].result.balance });

  log('Order rate limit');
  await client.query('set role anon');
  const tooFast = await client.query(`select public.submit_order($1::jsonb) as result`, [JSON.stringify({
    store_id: store.id,
    client_id: crypto.randomUUID(),
    customer_name: 'سارة',
    customer_phone: '0660998877',
    fulfillment: 'pickup',
    items: [{ product_id: product.id, quantity: 1 }]
  })]);
  await client.query('reset role');
  console.log(tooFast.rows[0].result);

  log('Second auth user gets no profile / sees no rows');
  const user2 = (await client.query(`insert into auth.users (email) values ('stranger@test.local') returning id`)).rows[0].id;
  const user2Profile = await client.query('select count(*)::int as n from public.profiles where id = $1', [user2]);
  await client.query(`select set_config('request.jwt.claim.sub', $1, false)`, [user2]);
  await client.query('set role authenticated');
  const productsAsUser2 = await client.query('select count(*)::int as n from public.products');
  await client.query('reset role');
  console.log({ user2Profile: user2Profile.rows[0], productsAsUser2: productsAsUser2.rows[0] });

  log('Anon direct table write must fail');
  await client.query('set role anon');
  let anonWriteError = null;
  try {
    await client.query(`
      insert into public.products (store_id, name, sell_price, quantity)
      values ($1, 'hack', 1, 1)
    `, [store.id]);
  } catch (error) {
    anonWriteError = error.message;
  }
  await client.query('reset role');
  console.log({ anonWriteError });

  log('Partial down-payment on a debt sale');
  const overdue = new Date();
  overdue.setDate(overdue.getDate() - 10);
  const overdueStr = overdue.toISOString().slice(0, 10);
  await client.query(`select set_config('request.jwt.claim.sub', $1, false)`, [userId]);
  await client.query('set role authenticated');
  const partial = await client.query(`select public.create_sale($1::jsonb) as result`, [JSON.stringify({
    store_id: store.id,
    client_id: crypto.randomUUID(),
    customer_id: customer.id,
    items: [{ product_id: product.id, quantity: 1 }],
    discount: 0,
    paid: 300,
    pay_method: 'debt',
    due_date: overdueStr,
    source: 'seller'
  })]);
  const partialInvoiceId = partial.rows[0].result.invoice_id;
  const partialNumber = partial.rows[0].result.invoice_number;
  await client.query('reset role');
  const partialPayment = await client.query(
    `select amount, method, note from public.payments where invoice_id = $1 order by paid_at desc limit 1`,
    [partialInvoiceId]
  );
  console.log({ partial: partial.rows[0].result, payment: partialPayment.rows[0] });

  log('Debt view + follow-up');
  await client.query(`select set_config('request.jwt.claim.sub', $1, false)`, [userId]);
  await client.query('set role authenticated');
  const debtRow = await client.query(`
    select invoice_number, customer_name, customer_phone, remaining, due_date, days_overdue, debt_state
    from public.seller_debts
    where invoice_id = $1
  `, [partialInvoiceId]);
  const followup = await client.query(`
    insert into public.debt_followups (store_id, invoice_id, customer_id, note, follow_up_at)
    values ($1, $2, $3, 'اتصل به', current_date)
    returning id, status, follow_up_at
  `, [store.id, partialInvoiceId, customer.id]);
  await client.query('reset role');
  console.log({ debtRow: debtRow.rows[0], followup: followup.rows[0] });

  log('Edit invoice (items + discount + due date)');
  await client.query(`select set_config('request.jwt.claim.sub', $1, false)`, [userId]);
  await client.query('set role authenticated');
  const edited = await client.query(`select public.update_sale($1::jsonb) as result`, [JSON.stringify({
    invoice_id: partialInvoiceId,
    customer_id: customer.id,
    items: [{ product_id: product.id, quantity: 2 }],
    discount: 50,
    pay_method: 'debt',
    due_date: overdueStr,
    redeem_points: 0,
    note: 'edited invoice'
  })]);
  const afterEditItem = await client.query(`
    select quantity, unit_price, line_total from public.invoice_items where invoice_id = $1
  `, [partialInvoiceId]);
  const afterEditStock = await client.query('select quantity from public.products where id = $1', [product.id]);
  const afterEditCustomer = await client.query(`
    select purchases, total_spent, debt, points_balance
    from public.seller_customers where id = $1
  `, [customer.id]);
  await client.query('reset role');
  console.log({
    edited: edited.rows[0].result,
    item: afterEditItem.rows[0],
    stock: afterEditStock.rows[0],
    customer: afterEditCustomer.rows[0]
  });

  log('Edit a paid invoice into an overpaid state');
  await client.query(`select set_config('request.jwt.claim.sub', $1, false)`, [userId]);
  await client.query('set role authenticated');
  const overpaid = await client.query(`select public.update_sale($1::jsonb) as result`, [JSON.stringify({
    invoice_id: sale.rows[0].result.invoice_id,
    customer_id: customer.id,
    items: [{ product_id: product.id, quantity: 1 }],
    discount: 500,
    pay_method: 'cash',
    due_date: null,
    redeem_points: 0,
    note: 'overpaid test'
  })]);
  await client.query('reset role');
  console.log(overpaid.rows[0].result);

  log('update_sale must be blocked for anon');
  await client.query('set role anon');
  let anonUpdateError = null;
  try {
    await client.query(`select public.update_sale($1::jsonb)`, [JSON.stringify({ invoice_id: partialInvoiceId, items: [] })]);
  } catch (error) {
    anonUpdateError = error.message;
  }
  await client.query('reset role');
  console.log({ anonUpdateError });

  log('Customer account: register, login, account, rate limit, reset');
  await client.query('set role anon');
  const reg = await client.query(`select public.customer_register('A7K2-9QX4','0550123456','123456') as result`);
  const regResult = reg.rows[0].result;
  const token = regResult.token;
  const account = token ? await client.query(`select public.customer_get_account($1) as result`, [token]) : null;
  const accountObj = account?.rows[0].result?.account;
  console.log({
    register: { ok: regResult.ok, error: regResult.error, tokenLength: token?.length },
    account: {
      ok: account?.rows[0].result?.ok,
      points: accountObj?.points,
      keys: accountObj ? Object.keys(accountObj) : null,
      leaksCost: JSON.stringify(accountObj || {}).includes('purchase'),
      leaksDebt: JSON.stringify(accountObj || {}).includes('debt')
    }
  });

  const loginCode = await client.query(`select public.customer_login('A7K2-9QX4','123456') as result`);
  const loginPhone = await client.query(`select public.customer_login('0550123456','123456') as result`);
  console.log({ loginCode: loginCode.rows[0].result.ok, loginPhone: loginPhone.rows[0].result.ok });

  for (let i = 0; i < 5; i += 1) {
    await client.query(`select public.customer_login('0550123456','000000') as result`);
  }
  const locked = await client.query(`select public.customer_login('0550123456','123456') as result`);
  const stillCode = await client.query(`select public.customer_login('A7K2-9QX4','123456') as result`);
  console.log({ locked: locked.rows[0].result, stillCode: stillCode.rows[0].result.ok });
  await client.query('reset role');

  await client.query(`select set_config('request.jwt.claim.sub', $1, false)`, [userId]);
  await client.query('set role authenticated');
  const reset = await client.query(`select public.seller_reset_customer_pin($1) as result`, [customer.id]);
  await client.query('reset role');
  await client.query('set role anon');
  const afterReset = await client.query(`select public.customer_get_account($1) as result`, [token]);
  const reRegister = await client.query(`select public.customer_register('A7K2-9QX4','0550123456','654321') as result`);
  const newLogin = await client.query(`select public.customer_login('0550123456','654321') as result`);
  const oldLogin = await client.query(`select public.customer_login('A7K2-9QX4','123456') as result`);
  let anonTablesError = null;
  try {
    await client.query('select count(*) from public.customer_accounts');
  } catch (error) {
    anonTablesError = error.message;
  }
  await client.query('reset role');
  console.log({
    reset: reset.rows[0].result,
    afterReset: afterReset.rows[0].result,
    reRegister: { ok: reRegister.rows[0].result.ok, error: reRegister.rows[0].result.error },
    newLogin: newLogin.rows[0].result.ok,
    oldLogin: oldLogin.rows[0].result,
    anonTablesError
  });

  const rewardToken = reRegister.rows[0].result.token;

  log('Loyalty upgrade: account cache, idempotency, privacy, rewards, audit');
  await client.query(`select set_config('request.jwt.claim.sub', $1, false)`, [userId]);
  await client.query('set role authenticated');

  const adjust1 = await client.query(
    `select public.adjust_loyalty($1, 200, 'test top-up', 'test-adjust-1') as result`,
    [customer.id]
  );
  const adjustReplay = await client.query(
    `select public.adjust_loyalty($1, 200, 'test top-up', 'test-adjust-1') as result`,
    [customer.id]
  );
  const adjustBalance = await client.query(
    `select balance, lifetime_earned, debt from public.loyalty_accounts where customer_id = $1`,
    [customer.id]
  );
  const ledgerAfter = await client.query(
    `select points, balance_after, account_id, idempotency_key
       from public.loyalty_ledger
      where customer_id = $1
      order by created_at desc, id desc
      limit 1`,
    [customer.id]
  );

  const saveReward = await client.query(
    `select public.seller_save_reward(jsonb_build_object(
      'name', 'Test Reward',
      'description', 'Regression reward',
      'points_cost', 20,
      'stock', 1,
      'is_active', true
    )) as result`
  );
  const rewardId = saveReward.rows[0].result.reward.id;

  await client.query('reset role');
  await client.query('set role anon');
  const publicCard = await client.query(`select public.get_loyalty('A7K2-9QX4') as result`);
  const redeem1 = await client.query(
    `select public.redeem_reward($1, $2, 'test-redeem-1') as result`,
    [rewardToken, rewardId]
  );
  const redeemReplay = await client.query(
    `select public.redeem_reward($1, $2, 'test-redeem-1') as result`,
    [rewardToken, rewardId]
  );
  const redeemOutOfStock = await client.query(
    `select public.redeem_reward($1, $2, 'test-redeem-2') as result`,
    [rewardToken, rewardId]
  );
  const customerRewards = await client.query(
    `select public.customer_list_rewards($1) as result`,
    [rewardToken]
  );
  await client.query('reset role');

  await client.query(`select set_config('request.jwt.claim.sub', $1, false)`, [userId]);
  await client.query('set role authenticated');
  const cancel1 = await client.query(
    `select public.seller_cancel_redemption($1, 'test cancel') as result`,
    [redeem1.rows[0].result.redemption_id]
  );
  const rewardAfterCancel = await client.query(
    `select stock from public.loyalty_rewards where id = $1`,
    [rewardId]
  );
  await client.query('reset role');
  await client.query('set role anon');
  const redeemAgain = await client.query(
    `select public.redeem_reward($1, $2, 'test-redeem-3') as result`,
    [rewardToken, rewardId]
  );
  const redemptions = await client.query(
    `select public.customer_list_redemptions($1) as result`,
    [rewardToken]
  );
  await client.query('reset role');

  await client.query(`select set_config('request.jwt.claim.sub', $1, false)`, [userId]);
  await client.query('set role authenticated');
  const fulfill = await client.query(
    `select public.seller_fulfill_redemption($1) as result`,
    [redeemAgain.rows[0].result.redemption_id]
  );
  const cancelFulfilled = await client.query(
    `select public.seller_cancel_redemption($1, 'should fail') as result`,
    [redeemAgain.rows[0].result.redemption_id]
  );
  const dashboard = await client.query(`select public.seller_loyalty_dashboard() as result`);
  const auditCount = await client.query(`select count(*)::int as n from public.loyalty_audit_log`);
  let directRewardWriteError = null;
  try {
    await client.query(
      `insert into public.loyalty_rewards (store_id, name, points_cost)
       values ((select id from public.stores order by created_at limit 1), 'Direct write', 5)`
    );
  } catch (error) {
    directRewardWriteError = error.message;
  }
  await client.query('reset role');

  console.log({
    adjust: {
      first: adjust1.rows[0].result,
      replay: adjustReplay.rows[0].result,
      account: adjustBalance.rows[0],
      ledger: ledgerAfter.rows[0]
    },
    privacy: {
      keys: Object.keys(publicCard.rows[0].result || {}),
      leaksHistory: JSON.stringify(publicCard.rows[0].result || {}).includes('history'),
      leaksTotalSpent: JSON.stringify(publicCard.rows[0].result || {}).includes('total_spent'),
      leaksPoints: Object.hasOwn(publicCard.rows[0].result || {}, 'balance')
    },
    rewards: {
      redeem: redeem1.rows[0].result,
      replay: redeemReplay.rows[0].result,
      outOfStock: redeemOutOfStock.rows[0].result,
      canRedeem: customerRewards.rows[0].result?.rewards?.[0]?.can_redeem,
      cancel: cancel1.rows[0].result,
      stockAfterCancel: rewardAfterCancel.rows[0].stock,
      redeemAgain: redeemAgain.rows[0].result,
      fulfill: fulfill.rows[0].result,
      cancelFulfilled: cancelFulfilled.rows[0].result,
      redemptions: redemptions.rows[0].result?.redemptions?.length
    },
    dashboard: dashboard.rows[0].result,
    auditRows: auditCount.rows[0].n,
    directRewardWriteError
  });

  log('Customer invoices + debt');
  await client.query('set role anon');
  const customerInvoices = await client.query(
    `select public.customer_list_invoices($1) as result`,
    [rewardToken]
  );
  const badTokenInvoices = await client.query(
    `select public.customer_list_invoices('bad-token') as result`
  );
  await client.query('reset role');
  const invoicePayload = customerInvoices.rows[0].result;
  console.log({
    ok: invoicePayload?.ok,
    count: invoicePayload?.invoices?.length,
    debtTotal: invoicePayload?.debt_total,
    totalSpent: invoicePayload?.total_spent,
    hasItems: invoicePayload?.invoices?.some((inv) => Array.isArray(inv.items) && inv.items.length > 0),
    leaksPurchasePrice: JSON.stringify(invoicePayload || {}).includes('purchase_price'),
    badToken: badTokenInvoices.rows[0].result
  });

  log('All checks done');



}

main()
  .catch((error) => {
    console.error('\nUNEXPECTED FAILURE');
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    try { await client?.end(); } catch { /* ignore */ }
    try { await pg.stop(); } catch { /* ignore */ }
  });
