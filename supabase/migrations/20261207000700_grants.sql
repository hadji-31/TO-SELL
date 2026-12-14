-- Tosell — explicit API grants
-- RLS still decides which rows are visible/writable.

grant usage on schema public to anon, authenticated, service_role;

-- Signed-in seller: table access is constrained by RLS policies.
grant select, insert, update, delete on all tables in schema public to authenticated;
grant select, insert, update, delete on all tables in schema public to service_role;

-- Public shop: only the safe views and the public RPCs.
revoke all on all tables in schema public from anon;
grant select on public.public_store to anon;
grant select on public.public_catalog to anon;
grant select on public.public_promotions to anon;
grant select on public.seller_customers to authenticated;

grant execute on function public.submit_order(jsonb) to anon, authenticated;
grant execute on function public.get_loyalty(text) to anon, authenticated;
grant execute on function public.get_order_status(text) to anon, authenticated;

-- Never expose the auth trigger as an RPC.
revoke all on function public.handle_new_user() from public, anon, authenticated;

notify pgrst, 'reload schema';
