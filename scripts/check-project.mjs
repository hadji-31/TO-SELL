#!/usr/bin/env node
/**
 * Diagnose the Tosell Supabase project and seller account.
 *
 * Usage:
 *   cd scripts
 *   npm install
 *   npm run check
 *
 * Optional seller login test (the password stays on your machine):
 *   $env:TEST_EMAIL="seller@example.com"
 *   $env:TEST_PASSWORD="your-password"
 *   npm run check
 */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CONFIG_PATH = path.join(REPO, 'apps/seller/config.js');

function loadConfig() {
  const code = fs.readFileSync(CONFIG_PATH, 'utf8');
  const sandbox = { window: {} };
  vm.runInNewContext(code, sandbox, { filename: CONFIG_PATH });
  return sandbox.window.TOSELL_CONFIG || {};
}

const config = loadConfig();
const url = String(config.supabaseUrl || '').replace(/\/+$/, '');
const key = String(config.supabaseAnonKey || '');

function line(label, value) {
  console.log(`${label}: ${value}`);
}

async function request(endpoint, { accessToken, method = 'GET', body } = {}) {
  const headers = {
    apikey: key,
    Authorization: `Bearer ${accessToken || key}`
  };
  if (body) headers['Content-Type'] = 'application/json';

  const response = await fetch(`${url}${endpoint}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined
  });

  const text = await response.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: response.status, text, json };
}

function compact(value, max = 280) {
  return String(value ?? '').replace(/\s+/g, ' ').slice(0, max);
}

async function main() {
  console.log('\n=== Tosell project check ===\n');
  line('Config file', CONFIG_PATH);
  line('Project URL', url || '(missing)');
  line('Key', key ? `${key.slice(0, 18)}… (${key.startsWith('sb_publishable_') ? 'publishable' : 'legacy/JWT'})` : '(missing)');

  if (!url || !key) {
    console.log('\n✖ Fill apps/seller/config.js first.\n');
    process.exitCode = 1;
    return;
  }

  console.log('\n--- Public API ---');
  for (const [label, endpoint] of [
    ['public_store', '/rest/v1/public_store?select=id,name,loyalty_enabled'],
    ['public_catalog', '/rest/v1/public_catalog?select=id,name,final_price&limit=5'],
    ['public_promotions', '/rest/v1/public_promotions?select=id,name&limit=5'],
    ['anon customers (must be denied)', '/rest/v1/customers?select=id&limit=1']
  ]) {
    try {
      const result = await request(endpoint);
      const count = Array.isArray(result.json) ? result.json.length : null;
      line(label, `${result.status}${count != null ? `, rows=${count}` : ''}${result.status >= 400 ? ` — ${compact(result.json?.message || result.text)}` : ''}`);
    } catch (error) {
      line(label, `network error — ${error.message}`);
    }
  }

  console.log('\n--- Auth settings ---');
  try {
    const settings = await request('/auth/v1/settings');
    if (settings.status === 200 && settings.json) {
      line('email provider', settings.json.external?.email);
      line('public signup enabled', settings.json.disable_signup === false ? 'YES (recommended: turn it OFF in Supabase → Auth → Providers → Email)' : 'no');
      line('auto-confirm email', settings.json.mailer_autoconfirm ? 'yes' : 'NO (new users need confirmation or Auto Confirm)');
    } else {
      line('settings', `${settings.status} — ${compact(settings.json?.message || settings.text)}`);
    }
  } catch (error) {
    line('settings', `network error — ${error.message}`);
  }

  const email = process.env.TEST_EMAIL;
  const password = process.env.TEST_PASSWORD;

  if (!email || !password) {
    console.log('\nℹ To test the seller login and profile, run with TEST_EMAIL and TEST_PASSWORD.\n');
    return;
  }

  console.log('\n--- Seller login ---');
  line('email', email);

  let tokenResult;
  try {
    tokenResult = await request('/auth/v1/token?grant_type=password', {
      method: 'POST',
      body: { email, password }
    });
  } catch (error) {
    line('login', `network error — ${error.message}`);
    process.exitCode = 1;
    return;
  }

  if (tokenResult.status !== 200) {
    line('login', `FAILED ${tokenResult.status} — ${compact(tokenResult.json?.error_description || tokenResult.json?.msg || tokenResult.json?.message || tokenResult.text)}`);
    console.log('\nLikely causes: wrong password, user not created, or email not confirmed.');
    console.log('Fix: Supabase → Authentication → Users → open the user → confirm email / reset password, or recreate it with Auto Confirm.\n');
    process.exitCode = 1;
    return;
  }

  line('login', 'OK');
  const accessToken = tokenResult.json.access_token;

  console.log('\n--- Profile / store visibility ---');
  try {
    const stores = await request('/rest/v1/stores?select=id,name', { accessToken });
    const storeRows = Array.isArray(stores.json) ? stores.json.length : 0;
    line('stores visible to this user', `${stores.status}, rows=${storeRows}`);

    const profiles = await request('/rest/v1/profiles?select=id,store_id,role', { accessToken });
    const profileRows = Array.isArray(profiles.json) ? profiles.json : [];
    line('profile rows', `${profiles.status}, rows=${profileRows.length}`);

    if (storeRows === 0 || profileRows.length === 0) {
      console.log('\n✖ The user logs in but has no profile/store. This is why the seller app says "no store".');
      console.log('Run this once in Supabase → SQL Editor (replace the email):\n');
      console.log(`insert into public.profiles (id, store_id, role, full_name)
select u.id, (select id from public.stores order by created_at limit 1), 'owner', u.email
from auth.users u
where u.email = '${email.replace(/'/g, "''")}'
on conflict (id) do nothing;\n`);
      process.exitCode = 1;
    } else {
      console.log('\n✓ Login and store profile look correct. The seller app should load after a refresh.');
    }
  } catch (error) {
    line('profile check', `network error — ${error.message}`);
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error('\nUnexpected failure:', error);
  process.exitCode = 1;
});
