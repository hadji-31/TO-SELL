-- Tosell — customer loyalty accounts (phone/card + PIN)
-- Customers get a read-only account: card, points, and loyalty history.

alter table public.customers
  add column if not exists account_enabled boolean not null default false;

create table if not exists public.customer_accounts (
  customer_id uuid primary key references public.customers (id) on delete cascade,
  pin_hash text,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.customer_sessions (
  id uuid primary key default gen_random_uuid(),
  customer_id uuid not null references public.customers (id) on delete cascade,
  token_hash text not null unique,
  expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  last_seen_at timestamptz
);

create index if not exists customer_sessions_customer_idx
  on public.customer_sessions (customer_id, expires_at desc);
create index if not exists customer_sessions_expiry_idx
  on public.customer_sessions (expires_at);

create table if not exists public.customer_login_attempts (
  id bigserial primary key,
  identifier text not null,
  attempted_at timestamptz not null default now()
);

create index if not exists customer_login_attempts_idx
  on public.customer_login_attempts (identifier, attempted_at desc);

alter table public.customer_accounts enable row level security;
alter table public.customer_sessions enable row level security;
alter table public.customer_login_attempts enable row level security;

revoke all on table public.customer_accounts from anon, authenticated;
revoke all on table public.customer_sessions from anon, authenticated;
revoke all on table public.customer_login_attempts from anon, authenticated;

-- Phone numbers can be 0550..., +213550..., or 00213550...
create or replace function private.phone_key(p_phone text)
returns text
language sql
immutable
as $$
  select right(regexp_replace(coalesce(p_phone, ''), '\D', '', 'g'), 9);
$$;

create or replace function private.customer_account_json(p_customer_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = public, extensions
as $$
  select jsonb_build_object(
    'customer', jsonb_build_object(
      'name', c.name,
      'phone', c.phone,
      'code', c.loyalty_code,
      'member_since', c.created_at
    ),
    'points', private.customer_points(c.id),
    'total_spent', coalesce((
      select sum(i.total)
      from public.invoices i
      where i.customer_id = c.id
    ), 0),
    'settings', jsonb_build_object(
      'enabled', coalesce(ls.is_active, false),
      'point_value', coalesce(ls.point_value, 1),
      'points_per_100', coalesce(ls.points_per_100, 1),
      'min_redeem_points', coalesce(ls.min_redeem_points, 100),
      'expiry_days', ls.expiry_days
    ),
    'history', coalesce((
      select jsonb_agg(jsonb_build_object(
        'points', h.points,
        'kind', h.kind,
        'created_at', h.created_at
      ) order by h.created_at desc)
      from (
        select points, kind, created_at
        from public.loyalty_ledger
        where customer_id = c.id
        order by created_at desc
        limit 50
      ) h
    ), '[]'::jsonb)
  )
  from public.customers c
  left join public.loyalty_settings ls on ls.store_id = c.store_id
  where c.id = p_customer_id;
$$;

create or replace function private.create_customer_session(p_customer_id uuid)
returns text
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_token text;
  v_hash text;
begin
  v_token := encode(gen_random_bytes(32), 'hex');
  v_hash := encode(digest(v_token, 'sha256'), 'hex');

  delete from public.customer_sessions
  where customer_id = p_customer_id
    and expires_at < now();

  insert into public.customer_sessions (customer_id, token_hash, expires_at)
  values (p_customer_id, v_hash, now() + interval '30 days');

  return v_token;
end;
$$;

create or replace function public.customer_register(
  p_code text,
  p_phone text,
  p_pin text
)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_code text := private.normalize_code(p_code);
  v_phone text := private.phone_key(p_phone);
  v_customer public.customers;
  v_account public.customer_accounts;
  v_token text;
  v_expires timestamptz;
begin
  if p_pin is null or p_pin !~ '^[0-9]{4,6}$' then
    return jsonb_build_object('ok', false, 'error', 'pin_invalid');
  end if;
  if length(v_code) < 6 then
    return jsonb_build_object('ok', false, 'error', 'code_invalid');
  end if;
  if length(v_phone) < 8 then
    return jsonb_build_object('ok', false, 'error', 'phone_invalid');
  end if;

  select c.* into v_customer
  from public.customers c
  where private.normalize_code(c.loyalty_code) = v_code
    and private.phone_key(c.phone) = v_phone
    and exists (
      select 1 from public.stores s
      where s.id = c.store_id and s.is_active
    )
  limit 1;

  if v_customer.id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found');
  end if;

  select * into v_account
  from public.customer_accounts
  where customer_id = v_customer.id;

  if v_account.customer_id is not null
     and v_account.is_active
     and v_account.pin_hash is not null then
    return jsonb_build_object('ok', false, 'error', 'account_exists');
  end if;

  insert into public.customer_accounts (customer_id, pin_hash, is_active)
  values (v_customer.id, crypt(p_pin, gen_salt('bf')), true)
  on conflict (customer_id) do update
  set pin_hash = excluded.pin_hash,
      is_active = true,
      updated_at = now();

  update public.customers
  set account_enabled = true
  where id = v_customer.id;

  delete from public.customer_sessions where customer_id = v_customer.id;

  delete from public.customer_login_attempts
  where identifier in (
    private.phone_key(v_customer.phone),
    private.normalize_code(v_customer.loyalty_code)
  );

  v_token := private.create_customer_session(v_customer.id);

  select expires_at into v_expires
  from public.customer_sessions
  where token_hash = encode(digest(v_token, 'sha256'), 'hex')
  limit 1;

  return jsonb_build_object(
    'ok', true,
    'token', v_token,
    'expires_at', v_expires,
    'account', private.customer_account_json(v_customer.id)
  );
exception
  when others then
    raise warning 'customer_register failed: %', sqlerrm;
    return jsonb_build_object('ok', false, 'error', 'server_error');
end;
$$;

create or replace function public.customer_login(
  p_identifier text,
  p_pin text
)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_norm text := private.normalize_code(p_identifier);
  v_digits text := private.normalize_phone(p_identifier);
  v_is_phone boolean;
  v_attempts integer;
  v_customer public.customers;
  v_match public.customers;
  v_account public.customer_accounts;
  v_count integer := 0;
  v_token text;
  v_expires timestamptz;
begin
  if p_pin is null or p_pin !~ '^[0-9]{4,6}$' then
    return jsonb_build_object('ok', false, 'error', 'pin_invalid');
  end if;

  v_is_phone := p_identifier !~ '[A-Za-z]' and length(v_digits) >= 8;
  v_norm := case
    when v_is_phone then private.phone_key(p_identifier)
    else private.normalize_code(p_identifier)
  end;

  if v_norm = '' then
    return jsonb_build_object('ok', false, 'error', 'identifier_invalid');
  end if;

  delete from public.customer_login_attempts
  where attempted_at < now() - interval '1 day';

  select count(*) into v_attempts
  from public.customer_login_attempts
  where identifier = v_norm
    and attempted_at > now() - interval '15 minutes';

  if v_attempts >= 5 then
    return jsonb_build_object('ok', false, 'error', 'too_many_attempts');
  end if;

  if v_is_phone then
    for v_customer in
      select c.*
      from public.customers c
      join public.customer_accounts a on a.customer_id = c.id
      where a.is_active
        and a.pin_hash is not null
        and private.phone_key(c.phone) = private.phone_key(p_identifier)
        and crypt(p_pin, a.pin_hash) = a.pin_hash
    loop
      v_count := v_count + 1;
      v_match := v_customer;
    end loop;

    if v_count = 0 then
      insert into public.customer_login_attempts (identifier) values (v_norm);
      return jsonb_build_object('ok', false, 'error', 'invalid');
    end if;
    if v_count > 1 then
      insert into public.customer_login_attempts (identifier) values (v_norm);
      return jsonb_build_object('ok', false, 'error', 'use_card_code');
    end if;
  else
    select c.* into v_customer
    from public.customers c
    join public.customer_accounts a on a.customer_id = c.id
    where a.is_active
      and a.pin_hash is not null
      and private.normalize_code(c.loyalty_code) = v_norm
    limit 1;

    if v_customer.id is null then
      insert into public.customer_login_attempts (identifier) values (v_norm);
      return jsonb_build_object('ok', false, 'error', 'invalid');
    end if;

    select * into v_account
    from public.customer_accounts
    where customer_id = v_customer.id;

    if not (v_account.is_active
        and v_account.pin_hash is not null
        and crypt(p_pin, v_account.pin_hash) = v_account.pin_hash) then
      insert into public.customer_login_attempts (identifier) values (v_norm);
      return jsonb_build_object('ok', false, 'error', 'invalid');
    end if;

    v_match := v_customer;
  end if;

  delete from public.customer_login_attempts where identifier = v_norm;

  v_token := private.create_customer_session(v_match.id);

  select expires_at into v_expires
  from public.customer_sessions
  where token_hash = encode(digest(v_token, 'sha256'), 'hex')
  limit 1;

  return jsonb_build_object(
    'ok', true,
    'token', v_token,
    'expires_at', v_expires,
    'account', private.customer_account_json(v_match.id)
  );
exception
  when others then
    raise warning 'customer_login failed: %', sqlerrm;
    return jsonb_build_object('ok', false, 'error', 'server_error');
end;
$$;

create or replace function public.customer_get_account(p_token text)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_hash text;
  v_session public.customer_sessions;
begin
  if p_token is null or length(p_token) < 32 then
    return jsonb_build_object('ok', false, 'error', 'session_expired');
  end if;

  v_hash := encode(digest(p_token, 'sha256'), 'hex');

  select * into v_session
  from public.customer_sessions
  where token_hash = v_hash
    and expires_at > now();

  if v_session.id is null then
    return jsonb_build_object('ok', false, 'error', 'session_expired');
  end if;

  update public.customer_sessions
  set last_seen_at = now()
  where id = v_session.id;

  return jsonb_build_object(
    'ok', true,
    'expires_at', v_session.expires_at,
    'account', private.customer_account_json(v_session.customer_id)
  );
end;
$$;

create or replace function public.customer_logout(p_token text)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
begin
  if p_token is not null then
    delete from public.customer_sessions
    where token_hash = encode(digest(p_token, 'sha256'), 'hex');
  end if;
  return jsonb_build_object('ok', true);
end;
$$;

create or replace function public.seller_reset_customer_pin(p_customer_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_customer public.customers;
begin
  if auth.uid() is null then
    return jsonb_build_object('ok', false, 'error', 'auth_required');
  end if;

  select * into v_customer
  from public.customers
  where id = p_customer_id;

  if v_customer.id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found');
  end if;
  if not private.is_store_member(v_customer.store_id) then
    return jsonb_build_object('ok', false, 'error', 'forbidden');
  end if;

  update public.customer_accounts
  set is_active = false, pin_hash = null, updated_at = now()
  where customer_id = p_customer_id;

  delete from public.customer_sessions where customer_id = p_customer_id;

  delete from public.customer_login_attempts
  where identifier in (
    private.phone_key(v_customer.phone),
    private.normalize_code(v_customer.loyalty_code)
  );

  update public.customers
  set account_enabled = false
  where id = p_customer_id;

  return jsonb_build_object('ok', true, 'customer_id', p_customer_id);
end;
$$;

-- Seller customer list: expose account status.
create or replace view public.seller_customers
with (security_invoker = true) as
select
  c.id,
  c.store_id,
  c.name,
  c.phone,
  c.notes,
  c.loyalty_code,
  c.created_at,
  c.updated_at,
  coalesce((
    select count(*)::integer
    from public.invoices i
    where i.customer_id = c.id
  ), 0) as purchases,
  coalesce((
    select sum(i.total)
    from public.invoices i
    where i.customer_id = c.id
  ), 0) as total_spent,
  coalesce((
    select sum(i.remaining)
    from public.invoices i
    where i.customer_id = c.id
  ), 0) as debt,
  private.customer_points(c.id) as points_balance,
  c.account_enabled
from public.customers c;

grant select on public.seller_customers to authenticated;

revoke all on function public.customer_register(text, text, text) from public;
revoke all on function public.customer_login(text, text) from public;
revoke all on function public.customer_get_account(text) from public;
revoke all on function public.customer_logout(text) from public;
revoke all on function public.seller_reset_customer_pin(uuid) from public, anon;

grant execute on function public.customer_register(text, text, text) to anon, authenticated;
grant execute on function public.customer_login(text, text) to anon, authenticated;
grant execute on function public.customer_get_account(text) to anon, authenticated;
grant execute on function public.customer_logout(text) to anon, authenticated;
grant execute on function public.seller_reset_customer_pin(uuid) to authenticated;

notify pgrst, 'reload schema';
