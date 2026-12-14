-- Supabase installs pgcrypto in the `extensions` schema, while the account
-- functions only searched `public`. crypt()/gen_salt()/digest() are resolved
-- at plan time, so phone login failed before any row was read.
-- Add `extensions` to the search path (harmless where pgcrypto is in public).

create extension if not exists pgcrypto;

alter function private.customer_account_json(uuid) set search_path = public, extensions;
alter function private.create_customer_session(uuid) set search_path = public, extensions;
alter function public.customer_register(text, text, text) set search_path = public, extensions;
alter function public.customer_login(text, text) set search_path = public, extensions;
alter function public.customer_get_account(text) set search_path = public, extensions;
alter function public.customer_logout(text) set search_path = public, extensions;
alter function public.seller_reset_customer_pin(uuid) set search_path = public, extensions;

notify pgrst, 'reload schema';
