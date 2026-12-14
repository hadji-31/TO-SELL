-- Loyalty card: return the customer's full name to the card holder.

create or replace function public.get_loyalty(p_code text)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_code text := private.normalize_code(p_code);
  v_customer public.customers;
  v_settings public.loyalty_settings;
  v_balance integer;
begin
  if length(v_code) < 6 then
    return jsonb_build_object('ok', false, 'error', 'code_invalid');
  end if;

  select c.* into v_customer
  from public.customers c
  where private.normalize_code(c.loyalty_code) = v_code
    and exists (
      select 1 from public.stores s
      where s.id = c.store_id and s.is_active
    )
  limit 1;

  if v_customer.id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found');
  end if;

  select * into v_settings
  from public.loyalty_settings
  where store_id = v_customer.store_id;

  v_balance := private.customer_points(v_customer.id);

  return jsonb_build_object(
    'ok', true,
    'name', v_customer.name,
    'code', v_customer.loyalty_code,
    'balance', v_balance,
    'total_spent', coalesce((
      select sum(i.total)
      from public.invoices i
      where i.customer_id = v_customer.id
    ), 0),
    'member_since', v_customer.created_at,
    'settings', jsonb_build_object(
      'enabled', coalesce(v_settings.is_active, false),
      'points_per_100', coalesce(v_settings.points_per_100, 1),
      'point_value', coalesce(v_settings.point_value, 1),
      'min_redeem_points', coalesce(v_settings.min_redeem_points, 100),
      'expiry_days', v_settings.expiry_days
    ),
    'history', coalesce((
      select jsonb_agg(jsonb_build_object(
        'points', h.points,
        'kind', h.kind,
        'created_at', h.created_at,
        'expires_at', h.expires_at
      ) order by h.created_at desc)
      from (
        select points, kind, created_at, expires_at
        from public.loyalty_ledger
        where customer_id = v_customer.id
        order by created_at desc
        limit 20
      ) h
    ), '[]'::jsonb)
  );
end;
$$;

revoke all on function public.get_loyalty(text) from public;
grant execute on function public.get_loyalty(text) to anon, authenticated;
notify pgrst, 'reload schema';
