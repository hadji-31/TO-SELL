#!/usr/bin/env node
/**
 * One-time migration from the old local seller-store.html JSON backup
 * into Supabase.
 *
 * Usage:
 *   cd scripts
 *   npm install
 *   SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... STORE_ID=... \
 *     node migrate-backup.mjs "C:\path\to\tosell_backup.json"
 *
 * Notes:
 * - Uses the service_role key. Run it on your machine, never in a browser.
 * - Imports products, customers, invoices, invoice items, and payments.
 * - Does NOT decrement stock: the old app's quantities are already post-sale.
 * - Does NOT import images: the old JSON export strips them. Re-upload later.
 * - Refuses to run against a store that already has products/customers/invoices.
 */
import fs from 'node:fs';
import crypto from 'node:crypto';
import { createClient } from '@supabase/supabase-js';

const SUPABASE_URL = process.env.SUPABASE_URL;
const SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const FILE = process.argv[2];

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const usedCodes = new Set();

function fail(message) {
  console.error(`\n✖ ${message}\n`);
  process.exit(1);
}

function num(value, fallback = 0) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function code() {
  let value = '';
  for (let i = 0; i < 8; i += 1) {
    value += ALPHABET[Math.floor(Math.random() * ALPHABET.length)];
  }
  const formatted = `${value.slice(0, 4)}-${value.slice(4)}`;
  if (usedCodes.has(formatted)) return code();
  usedCodes.add(formatted);
  return formatted;
}

function parseDate(value) {
  if (!value) return new Date().toISOString();
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return new Date(`${value}T00:00:00+01:00`).toISOString();
  }
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value)) {
    return new Date(`${value.replace(' ', 'T')}+01:00`).toISOString();
  }
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? new Date().toISOString() : parsed.toISOString();
}

function mapMethod(value) {
  const normalized = String(value || '').trim();
  if (normalized === 'BaridiMob' || normalized.toLowerCase() === 'baridimob') return 'baridimob';
  if (normalized === 'دين' || normalized === 'debt') return 'debt';
  return 'cash';
}

function mapStatus(invoice, paid, remaining) {
  const normalized = String(invoice.status || '').trim();
  if (normalized === 'مدفوعة' || normalized === 'paid') return 'paid';
  if (normalized === 'جزئية' || normalized === 'partial') return 'partial';
  if (normalized === 'دين' || normalized === 'debt') return 'debt';
  if (remaining <= 0) return 'paid';
  return paid > 0 ? 'partial' : 'debt';
}

async function main() {
  if (!SUPABASE_URL) fail('SUPABASE_URL is missing.');
  if (!SERVICE_ROLE_KEY) fail('SUPABASE_SERVICE_ROLE_KEY is missing.');
  if (!FILE) fail('Pass the JSON backup path as the first argument.');
  if (!fs.existsSync(FILE)) fail(`File not found: ${FILE}`);

  const raw = JSON.parse(fs.readFileSync(FILE, 'utf8'));
  if (!raw || !Array.isArray(raw.products) || !Array.isArray(raw.customers) || !Array.isArray(raw.invoices)) {
    fail('This does not look like a Tosell backup (missing products/customers/invoices).');
  }

  const supabase = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false }
  });

  let storeId = process.env.STORE_ID;
  if (!storeId) {
    const { data, error } = await supabase
      .from('stores')
      .select('id')
      .order('created_at', { ascending: true })
      .limit(1);
    if (error) fail(error.message);
    storeId = data?.[0]?.id;
  }
  if (!storeId) fail('No store found. Run the migrations and seed first, or pass STORE_ID.');
  console.log(`→ Store: ${storeId}`);

  for (const table of ['products', 'customers', 'invoices']) {
    const { count, error } = await supabase
      .from(table)
      .select('*', { count: 'exact', head: true })
      .eq('store_id', storeId);
    if (error) fail(error.message);
    if (count > 0) {
      fail(`The store already has ${count} row(s) in ${table}. Use an empty store or reset it first.`);
    }
  }

  // Products
  const productMap = new Map();
  const productRows = raw.products.map((product) => {
    const id = crypto.randomUUID();
    productMap.set(String(product.id), id);
    return {
      id,
      store_id: storeId,
      name: String(product.name || 'منتج'),
      code: product.code ? String(product.code) : null,
      purchase_price: num(product.purchasePrice),
      sell_price: num(product.sellPrice),
      quantity: num(product.quantity),
      is_published: true
    };
  });

  if (productRows.length) {
    const { error } = await supabase.from('products').insert(productRows);
    if (error) fail(`Products: ${error.message}`);
  }
  console.log(`✓ ${productRows.length} products`);

  // Customers
  const customerMap = new Map();
  const customerRows = raw.customers.map((customer) => {
    const id = crypto.randomUUID();
    customerMap.set(String(customer.id), id);
    return {
      id,
      store_id: storeId,
      name: String(customer.name || 'زبون'),
      phone: customer.phone ? String(customer.phone) : null,
      notes: customer.notes ? String(customer.notes) : null,
      loyalty_code: code()
    };
  });

  if (customerRows.length) {
    const { error } = await supabase.from('customers').insert(customerRows);
    if (error) fail(`Customers: ${error.message}`);
  }
  console.log(`✓ ${customerRows.length} customers`);

  // Invoices
  const sorted = [...raw.invoices].sort((a, b) => num(a.id) - num(b.id));
  const usedNumbers = new Set();
  let fallbackNumber = 1001;
  let migrated = 0;
  let itemsMigrated = 0;
  let paymentsMigrated = 0;
  let maxNumber = 1000;

  for (const invoice of sorted) {
    let invoiceNumber = num(invoice.id, 0);
    if (invoiceNumber < 1001 || usedNumbers.has(invoiceNumber)) {
      while (usedNumbers.has(fallbackNumber)) fallbackNumber += 1;
      invoiceNumber = fallbackNumber;
    }
    usedNumbers.add(invoiceNumber);
    maxNumber = Math.max(maxNumber, invoiceNumber);

    const total = num(invoice.total);
    const paid = invoice.paid == null ? total : Math.min(total, Math.max(0, num(invoice.paid)));
    const remaining = invoice.remaining == null
      ? Math.max(0, total - paid)
      : Math.min(total, Math.max(0, num(invoice.remaining)));
    const discount = Math.max(0, num(invoice.discount));
    const subtotal = Math.max(0, num(invoice.subtotal, total + discount));
    const createdAt = parseDate(invoice.dateTime);
    const id = crypto.randomUUID();
    const customerId = customerMap.get(String(invoice.customerId)) || null;

    const { error: invoiceError } = await supabase.from('invoices').insert({
      id,
      store_id: storeId,
      invoice_number: invoiceNumber,
      customer_id: customerId,
      created_at: createdAt,
      original_subtotal: subtotal,
      subtotal,
      discount,
      points_discount: 0,
      total,
      paid,
      remaining,
      pay_method: mapMethod(invoice.payMethod),
      status: mapStatus(invoice, paid, remaining),
      due_date: invoice.dueDate || null,
      points_earned: 0,
      points_redeemed: 0,
      note: null,
      source: 'seller'
    });
    if (invoiceError) fail(`Invoice #${invoiceNumber}: ${invoiceError.message}`);

    const items = Array.isArray(invoice.items) ? invoice.items : [];
    if (items.length) {
      const itemRows = items.map((item) => {
        const quantity = Math.max(0, num(item.quantity));
        const price = Math.max(0, num(item.price));
        return {
          invoice_id: id,
          product_id: productMap.get(String(item.productId)) || null,
          name_snapshot: String(item.name || 'منتج'),
          quantity,
          unit_price: price,
          original_price: price,
          purchase_price_snapshot: Math.max(0, num(item.purchasePrice)),
          line_total: Math.round(price * quantity * 100) / 100
        };
      }).filter((item) => item.quantity > 0);
      const { error } = await supabase.from('invoice_items').insert(itemRows);
      if (error) fail(`Items for invoice #${invoiceNumber}: ${error.message}`);
      itemsMigrated += itemRows.length;
    }

    if (paid > 0) {
      const { error } = await supabase.from('payments').insert({
        store_id: storeId,
        invoice_id: id,
        amount: paid,
        method: mapMethod(invoice.payMethod) === 'debt' ? 'cash' : mapMethod(invoice.payMethod),
        paid_at: createdAt,
        client_id: crypto.randomUUID(),
        note: 'ترحيل البيانات القديمة'
      });
      if (error) fail(`Payment for invoice #${invoiceNumber}: ${error.message}`);
      paymentsMigrated += 1;
    }

    migrated += 1;
  }

  const { error: seqError } = await supabase
    .from('stores')
    .update({ invoice_seq: maxNumber })
    .eq('id', storeId);
  if (seqError) fail(`Updating invoice sequence: ${seqError.message}`);

  console.log(`✓ ${migrated} invoices (${itemsMigrated} items, ${paymentsMigrated} payments)`);
  console.log(`✓ invoice sequence set to ${maxNumber}`);
  console.log('\nDone. Open the store and verify totals before using it in production.\n');
}

main().catch((error) => fail(error?.message || String(error)));
