-- Tosell — loyalty upgrade: account cache, locked balance, rewards, audit.
-- Design goals:
--   * ledger remains the source of truth
--   * loyalty_accounts is a locked, materialized balance
--   * no spendable balance can go negative
--   * reversals may create point debt instead of a negative balance
--   * rewards are redeemed atomically and idempotently
--   * public card no longer exposes total spend or history

-- ---------------------------------------------------------------------------
-- 1. Loyalty account cache
-- ---------------------------------------------------------------------------
create table if not exists public.loyalty_accounts (
  customer_id uuid primary key references public.customers (id) on delete cascade,
  store_id uuid not null references public.stores (id) on delete cascade,
  balance integer not null default 0 check (balance >= 0),
  pending_balance integer not null default 0 check (pending_balance >= 0),
  debt integer not null default 0 check (debt >= 0),
  lifetime_earned integer not null default 0,
  lifetime_redeemed integer not null default 0,
  last_activity_at timestamptz,
  updated_at timestamptz not null default now()
);

create index if not exists loyalty_accounts_store_idx
  on public.loyalty_accounts (store_id, last_activity_at desc);

alter table public.loyalty_settings
  add column if not exists max_adjust_per_tx integer not null default 10000
    check (max_adjust_per_tx >= 0),
  add column if not exists max_adjust_per_day integer not null default 50000
    check (max_adjust_per_day >= 0);

alter table public.loyalty_ledger
  add column if not exists account_id uuid references public.loyalty_accounts (customer_id) on delete cascade,
  add column if not exists balance_after integer,
  add column if not exists source text,
  add column if not exists idempotency_key text,
  add column if not exists metadata jsonb not null default '{}'::jsonb;

create unique index if not exists loyalty_ledger_idempotency_uidx
  on public.loyalty_ledger (store_id, idempotency_key)
  where idempotency_key is not null;

-- Backfill one account per customer. A negative historical net becomes debt.
insert into public.loyalty_accounts (
  customer_id, store_id, balance, debt, lifetime_earned, lifetime_redeemed, last_activity_at
)
select
  c.id,
  c.store_id,
  greatest(coalesce(sum(l.points), 0), 0)::integer,
  greatest(-coalesce(sum(l.points), 0), 0)::integer,
  coalesce(sum(case when l.kind = 'earn' and l.points > 0 then l.points else 0 end), 0)::integer,
  coalesce(sum(case when l.kind = 'redeem' and l.points < 0 then -l.points else 0 end), 0)::integer,
  max(l.created_at)
from public.customers c
left join public.loyalty_ledger l on l.customer_id = c.id
group by c.id, c.store_id
on conflict (customer_id) do nothing;

-- Backfill running balance and account link for existing ledger rows.
with running as (
  select
    id,
    customer_id,
    sum(points) over (
      partition by customer_id
      order by created_at asc, id asc
    ) as running_balance
  from public.loyalty_ledger
)
update public.loyalty_ledger l
set account_id = r.customer_id,
    balance_after = r.running_balance::integer
from running r
where r.id = l.id
  and (l.account_id is null or l.balance_after is null);

update public.loyalty_ledger
set source = kind
where source is null;

alter table public.loyalty_accounts enable row level security;

drop policy if exists loyalty_accounts_member_select on public.loyalty_accounts;
create policy loyalty_accounts_member_select on public.loyalty_accounts
  for select to authenticated
  using (private.is_store_member(store_id));

revoke all on table public.loyalty_accounts from anon, authenticated;
grant select on table public.loyalty_accounts to authenticated;

-- Balance is now read from the account cache, with a ledger fallback.
create or replace function private.customer_points(p_customer_id uuid)
returns integer
language sql
stable
security definer
set search_path = public, extensions
as $$
  select coalesce(
    (select a.balance from public.loyalty_accounts a where a.customer_id = p_customer_id),
    (select sum(l.points)::integer from public.loyalty_ledger l where l.customer_id = p_customer_id),
    0
  );
$$;

-- ---------------------------------------------------------------------------
-- 2. Ledger -> account trigger
--    Locks the account row, enforces a non-negative spendable balance,
--    converts reversal shortfalls into debt, and stamps balance_after.
-- ---------------------------------------------------------------------------
create or replace function private.loyalty_ledger_before_insert()
returns trigger
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_account public.loyalty_accounts;
  v_new_balance integer;
  v_new_debt integer;
  v_repay integer;
begin
  if new.customer_id is null then
    return new;
  end if;

  insert into public.loyalty_accounts (customer_id, store_id)
  values (new.customer_id, new.store_id)
  on conflict (customer_id) do nothing;

  select * into v_account
  from public.loyalty_accounts
  where customer_id = new.customer_id
  for update;

  if v_account.customer_id is null then
    raise exception 'loyalty_account_missing';
  end if;

  v_new_balance := v_account.balance + new.points;
  v_new_debt := v_account.debt;

  if v_new_balance < 0 then
    if new.kind = 'reversal' then
      -- The customer already spent points that are being reversed.
      -- Keep the spendable balance at zero and carry the shortfall as debt.
      v_new_debt := v_new_debt + (-v_new_balance);
      v_new_balance := 0;
    else
      raise exception 'insufficient_points' using errcode = 'P0001';
    end if;
  elsif new.points > 0 and v_new_debt > 0 then
    -- New points repay point debt first.
    v_repay := least(new.points, v_new_debt);
    v_new_debt := v_new_debt - v_repay;
    v_new_balance := v_new_balance - v_repay;
  end if;

  update public.loyalty_accounts
  set balance = v_new_balance,
      debt = v_new_debt,
      lifetime_earned = lifetime_earned + case
        when new.kind = 'earn' then greatest(new.points, 0) else 0 end,
      lifetime_redeemed = lifetime_redeemed + case
        when new.kind = 'redeem' then greatest(-new.points, 0) else 0 end,
      last_activity_at = now(),
      updated_at = now()
  where customer_id = new.customer_id;

  new.account_id := new.customer_id;
  new.balance_after := v_new_balance;
  new.metadata := coalesce(new.metadata, '{}'::jsonb)
    || case
         when v_new_debt <> v_account.debt
           then jsonb_build_object('debt_after', v_new_debt)
         else '{}'::jsonb
       end;
  return new;
end;
$$;

drop trigger if exists loyalty_ledger_account_sync on public.loyalty_ledger;
create trigger loyalty_ledger_account_sync
  before insert on public.loyalty_ledger
  for each row execute function private.loyalty_ledger_before_insert();

-- ---------------------------------------------------------------------------
-- 3. Audit log
-- ---------------------------------------------------------------------------
create table if not exists public.loyalty_audit_log (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores (id) on delete cascade,
  actor_id uuid,
  actor_type text not null default 'seller'
    check (actor_type in ('seller', 'customer', 'system')),
  action text not null,
  entity_type text not null,
  entity_id uuid,
  reason text,
  before jsonb,
  after jsonb,
  created_at timestamptz not null default now()
);

create index if not exists loyalty_audit_log_store_idx
  on public.loyalty_audit_log (store_id, created_at desc);

alter table public.loyalty_audit_log enable row level security;

drop policy if exists loyalty_audit_log_member_select on public.loyalty_audit_log;
create policy loyalty_audit_log_member_select on public.loyalty_audit_log
  for select to authenticated
  using (private.is_store_member(store_id));

revoke all on table public.loyalty_audit_log from anon, authenticated;
grant select on table public.loyalty_audit_log to authenticated;

create or replace function private.loyalty_audit(
  p_store_id uuid,
  p_actor_type text,
  p_action text,
  p_entity_type text,
  p_entity_id uuid,
  p_reason text default null,
  p_before jsonb default null,
  p_after jsonb default null
)
returns void
language sql
security definer
set search_path = public, extensions
as $$
  insert into public.loyalty_audit_log (
    store_id, actor_id, actor_type, action, entity_type, entity_id, reason, before, after
  ) values (
    p_store_id, auth.uid(), coalesce(p_actor_type, 'system'), p_action,
    p_entity_type, p_entity_id, p_reason, p_before, p_after
  );
$$;

create or replace function private.loyalty_settings_audit()
returns trigger
language plpgsql
security definer
set search_path = public, extensions
as $$
begin
  insert into public.loyalty_audit_log (
    store_id, actor_id, actor_type, action, entity_type, entity_id, before, after
  ) values (
    new.store_id, auth.uid(), 'seller', 'settings.update',
    'loyalty_settings', new.store_id, to_jsonb(old), to_jsonb(new)
  );
  return new;
end;
$$;

drop trigger if exists loyalty_settings_audit on public.loyalty_settings;
create trigger loyalty_settings_audit
  after update on public.loyalty_settings
  for each row execute function private.loyalty_settings_audit();

-- ---------------------------------------------------------------------------
-- 4. Rewards catalogue + redemptions
-- ---------------------------------------------------------------------------
create table if not exists public.loyalty_rewards (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores (id) on delete cascade,
  name text not null,
  description text,
  points_cost integer not null check (points_cost > 0),
  stock integer check (stock is null or stock >= 0),
  category text,
  sort_order integer not null default 0,
  is_active boolean not null default true,
  deleted_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists loyalty_rewards_store_idx
  on public.loyalty_rewards (store_id, is_active, points_cost);

create table if not exists public.loyalty_redemptions (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores (id) on delete cascade,
  customer_id uuid not null references public.customers (id) on delete cascade,
  reward_id uuid not null references public.loyalty_rewards (id) on delete restrict,
  points_spent integer not null check (points_spent > 0),
  status text not null default 'pending'
    check (status in ('pending', 'fulfilled', 'cancelled')),
  idempotency_key text,
  note text,
  created_by uuid,
  created_at timestamptz not null default now(),
  fulfilled_at timestamptz,
  cancelled_at timestamptz
);

create index if not exists loyalty_redemptions_store_idx
  on public.loyalty_redemptions (store_id, status, created_at desc);
create index if not exists loyalty_redemptions_customer_idx
  on public.loyalty_redemptions (customer_id, created_at desc);
create unique index if not exists loyalty_redemptions_idempotency_uidx
  on public.loyalty_redemptions (store_id, idempotency_key)
  where idempotency_key is not null;

alter table public.loyalty_rewards enable row level security;
alter table public.loyalty_redemptions enable row level security;

drop policy if exists loyalty_rewards_member_select on public.loyalty_rewards;
create policy loyalty_rewards_member_select on public.loyalty_rewards
  for select to authenticated
  using (private.is_store_member(store_id));

drop policy if exists loyalty_redemptions_member_select on public.loyalty_redemptions;
create policy loyalty_redemptions_member_select on public.loyalty_redemptions
  for select to authenticated
  using (private.is_store_member(store_id));

revoke all on table public.loyalty_rewards from anon, authenticated;
revoke all on table public.loyalty_redemptions from anon, authenticated;
grant select on table public.loyalty_rewards to authenticated;
grant select on table public.loyalty_redemptions to authenticated;

-- ---------------------------------------------------------------------------
-- 5. Public loyalty card: remove total spend and history from the anon path.
-- ---------------------------------------------------------------------------
create or replace function public.get_loyalty(p_code text)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, extensions
as $$
declare
  v_code text := private.normalize_code(p_code);
  v_customer public.customers;
  v_settings public.loyalty_settings;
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

  return jsonb_build_object(
    'ok', true,
    'name', v_customer.name,
    'code', v_customer.loyalty_code,
    'balance', private.customer_points(v_customer.id),
    'member_since', v_customer.created_at,
    'settings', jsonb_build_object(
      'enabled', coalesce(v_settings.is_active, false),
      'points_per_100', coalesce(v_settings.points_per_100, 1),
      'point_value', coalesce(v_settings.point_value, 1),
      'min_redeem_points', coalesce(v_settings.min_redeem_points, 100),
      'expiry_days', v_settings.expiry_days
    )
  );
end;
$$;

-- Account payload: add debt and running balance per movement.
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
        'balance_after', h.balance_after,
        'created_at', h.created_at
      ) order by h.created_at desc)
      from (
        select points, kind, balance_after, created_at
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

-- ---------------------------------------------------------------------------
-- 6. Manual adjustment: idempotency, limits, audit, friendly errors.
-- ---------------------------------------------------------------------------
drop function if exists public.adjust_loyalty(uuid, integer, text);

create or replace function public.adjust_loyalty(
  p_customer_id uuid,
  p_points integer,
  p_note text default null,
  p_idempotency_key text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_customer public.customers;
  v_settings public.loyalty_settings;
  v_balance integer;
  v_today integer;
  v_existing public.loyalty_ledger;
begin
  if auth.uid() is null then
    return jsonb_build_object('ok', false, 'error', 'auth_required');
  end if;

  select * into v_customer from public.customers where id = p_customer_id;
  if v_customer.id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found');
  end if;
  if not private.is_store_member(v_customer.store_id) then
    return jsonb_build_object('ok', false, 'error', 'forbidden');
  end if;
  if p_points = 0 then
    return jsonb_build_object('ok', false, 'error', 'amount_invalid');
  end if;

  if p_idempotency_key is not null then
    select * into v_existing
    from public.loyalty_ledger
    where store_id = v_customer.store_id
      and idempotency_key = p_idempotency_key
    limit 1;
    if v_existing.id is not null then
      return jsonb_build_object(
        'ok', true, 'duplicate', true,
        'balance', private.customer_points(p_customer_id)
      );
    end if;
  end if;

  select * into v_settings
  from public.loyalty_settings
  where store_id = v_customer.store_id;

  if abs(p_points) > coalesce(v_settings.max_adjust_per_tx, 10000) then
    return jsonb_build_object(
      'ok', false, 'error', 'adjust_limit',
      'max', coalesce(v_settings.max_adjust_per_tx, 10000)
    );
  end if;

  select coalesce(sum(abs(points)), 0)::integer into v_today
  from public.loyalty_ledger
  where store_id = v_customer.store_id
    and kind = 'adjust'
    and created_by = auth.uid()
    and created_at > now() - interval '1 day';

  if v_today + abs(p_points) > coalesce(v_settings.max_adjust_per_day, 50000) then
    return jsonb_build_object(
      'ok', false, 'error', 'daily_limit',
      'max', coalesce(v_settings.max_adjust_per_day, 50000)
    );
  end if;

  v_balance := private.customer_points(p_customer_id);
  if v_balance + p_points < 0 then
    return jsonb_build_object('ok', false, 'error', 'insufficient_points');
  end if;

  begin
    insert into public.loyalty_ledger (
      store_id, customer_id, points, kind, note, source, idempotency_key, created_by
    ) values (
      v_customer.store_id, p_customer_id, p_points, 'adjust',
      left(coalesce(p_note, 'تعديل يدوي'), 300), 'manual', p_idempotency_key, auth.uid()
    );
  exception
    when sqlstate 'P0001' then
      if position('insufficient_points' in sqlerrm) > 0 then
        return jsonb_build_object('ok', false, 'error', 'insufficient_points');
      end if;
      return jsonb_build_object('ok', false, 'error', 'server_error', 'detail', sqlerrm);
  end;

  perform private.loyalty_audit(
    v_customer.store_id, 'seller', 'points.adjust', 'customer', p_customer_id,
    left(coalesce(p_note, 'تعديل يدوي'), 300), null,
    jsonb_build_object('points', p_points, 'balance', private.customer_points(p_customer_id))
  );

  return jsonb_build_object(
    'ok', true,
    'customer_id', p_customer_id,
    'balance', private.customer_points(p_customer_id)
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- 7. Seller reset: keep the audit trail.
-- ---------------------------------------------------------------------------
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

  perform private.loyalty_audit(
    v_customer.store_id, 'seller', 'account.reset_pin', 'customer', p_customer_id,
    null, null, null
  );

  return jsonb_build_object('ok', true, 'customer_id', p_customer_id);
end;
$$;

-- ---------------------------------------------------------------------------
-- 8. Seller reward management
-- ---------------------------------------------------------------------------
create or replace function public.seller_save_reward(p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_store_id uuid;
  v_reward public.loyalty_rewards;
  v_id uuid := nullif(p_payload->>'id', '')::uuid;
  v_name text := left(trim(coalesce(p_payload->>'name', '')), 120);
  v_cost integer := coalesce(nullif(p_payload->>'points_cost', '')::integer, 0);
  v_stock integer := nullif(p_payload->>'stock', '')::integer;
begin
  if auth.uid() is null then
    return jsonb_build_object('ok', false, 'error', 'auth_required');
  end if;

  select store_id into v_store_id from public.profiles where id = auth.uid();
  if v_store_id is null then
    return jsonb_build_object('ok', false, 'error', 'forbidden');
  end if;
  if v_name = '' then
    return jsonb_build_object('ok', false, 'error', 'name_required');
  end if;
  if v_cost <= 0 then
    return jsonb_build_object('ok', false, 'error', 'cost_invalid');
  end if;
  if v_stock is not null and v_stock < 0 then
    return jsonb_build_object('ok', false, 'error', 'stock_invalid');
  end if;

  if v_id is null then
    insert into public.loyalty_rewards (
      store_id, name, description, points_cost, stock, category, sort_order, is_active
    ) values (
      v_store_id, v_name,
      left(coalesce(p_payload->>'description', ''), 500),
      v_cost, v_stock,
      left(coalesce(p_payload->>'category', ''), 80),
      coalesce(nullif(p_payload->>'sort_order', '')::integer, 0),
      coalesce((p_payload->>'is_active')::boolean, true)
    ) returning * into v_reward;
  else
    update public.loyalty_rewards
    set name = v_name,
        description = left(coalesce(p_payload->>'description', ''), 500),
        points_cost = v_cost,
        stock = v_stock,
        category = left(coalesce(p_payload->>'category', ''), 80),
        sort_order = coalesce(nullif(p_payload->>'sort_order', '')::integer, 0),
        is_active = coalesce((p_payload->>'is_active')::boolean, true),
        updated_at = now()
    where id = v_id and store_id = v_store_id and deleted_at is null
    returning * into v_reward;

    if v_reward.id is null then
      return jsonb_build_object('ok', false, 'error', 'not_found');
    end if;
  end if;

  perform private.loyalty_audit(
    v_store_id, 'seller',
    case when v_id is null then 'reward.create' else 'reward.update' end,
    'loyalty_reward', v_reward.id, null, null, to_jsonb(v_reward)
  );

  return jsonb_build_object('ok', true, 'reward', to_jsonb(v_reward));
end;
$$;

create or replace function public.seller_delete_reward(p_reward_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_store_id uuid;
  v_reward public.loyalty_rewards;
begin
  if auth.uid() is null then
    return jsonb_build_object('ok', false, 'error', 'auth_required');
  end if;

  select store_id into v_store_id from public.profiles where id = auth.uid();
  if v_store_id is null then
    return jsonb_build_object('ok', false, 'error', 'forbidden');
  end if;

  update public.loyalty_rewards
  set deleted_at = now(), is_active = false, updated_at = now()
  where id = p_reward_id and store_id = v_store_id and deleted_at is null
  returning * into v_reward;

  if v_reward.id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found');
  end if;

  perform private.loyalty_audit(
    v_store_id, 'seller', 'reward.delete', 'loyalty_reward', v_reward.id,
    null, to_jsonb(v_reward), null
  );

  return jsonb_build_object('ok', true);
end;
$$;

create or replace function public.seller_fulfill_redemption(p_redemption_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_store_id uuid;
  v_red public.loyalty_redemptions;
begin
  if auth.uid() is null then
    return jsonb_build_object('ok', false, 'error', 'auth_required');
  end if;

  select store_id into v_store_id from public.profiles where id = auth.uid();
  if v_store_id is null then
    return jsonb_build_object('ok', false, 'error', 'forbidden');
  end if;

  select * into v_red
  from public.loyalty_redemptions
  where id = p_redemption_id and store_id = v_store_id
  for update;

  if v_red.id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found');
  end if;
  if v_red.status <> 'pending' then
    return jsonb_build_object('ok', false, 'error', 'not_pending');
  end if;

  update public.loyalty_redemptions
  set status = 'fulfilled', fulfilled_at = now()
  where id = v_red.id;

  perform private.loyalty_audit(
    v_store_id, 'seller', 'redemption.fulfill', 'loyalty_redemption', v_red.id,
    null, to_jsonb(v_red), null
  );

  return jsonb_build_object('ok', true, 'redemption_id', v_red.id);
end;
$$;

create or replace function public.seller_cancel_redemption(
  p_redemption_id uuid,
  p_note text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_store_id uuid;
  v_red public.loyalty_redemptions;
begin
  if auth.uid() is null then
    return jsonb_build_object('ok', false, 'error', 'auth_required');
  end if;

  select store_id into v_store_id from public.profiles where id = auth.uid();
  if v_store_id is null then
    return jsonb_build_object('ok', false, 'error', 'forbidden');
  end if;

  select * into v_red
  from public.loyalty_redemptions
  where id = p_redemption_id and store_id = v_store_id
  for update;

  if v_red.id is null then
    return jsonb_build_object('ok', false, 'error', 'not_found');
  end if;
  if v_red.status = 'cancelled' then
    return jsonb_build_object('ok', true, 'duplicate', true);
  end if;
  if v_red.status <> 'pending' then
    return jsonb_build_object('ok', false, 'error', 'not_pending');
  end if;

  insert into public.loyalty_ledger (
    store_id, customer_id, points, kind, note, source, idempotency_key, created_by
  ) values (
    v_red.store_id, v_red.customer_id, v_red.points_spent, 'reversal',
    'إلغاء استبدال مكافأة', 'reward_cancel',
    'cancel:' || v_red.id::text, auth.uid()
  );

  update public.loyalty_rewards
  set stock = stock + 1, updated_at = now()
  where id = v_red.reward_id and stock is not null;

  update public.loyalty_redemptions
  set status = 'cancelled',
      cancelled_at = now(),
      note = coalesce(left(p_note, 300), note)
  where id = v_red.id;

  perform private.loyalty_audit(
    v_store_id, 'seller', 'redemption.cancel', 'loyalty_redemption', v_red.id,
    left(p_note, 300), to_jsonb(v_red), null
  );

  return jsonb_build_object(
    'ok', true,
    'redemption_id', v_red.id,
    'balance', private.customer_points(v_red.customer_id)
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- 9. Customer reward APIs (token = customer session)
-- ---------------------------------------------------------------------------
create or replace function private.customer_id_from_token(p_token text)
returns uuid
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_customer_id uuid;
begin
  if p_token is null or length(p_token) < 32 then
    return null;
  end if;

  select customer_id into v_customer_id
  from public.customer_sessions
  where token_hash = encode(digest(p_token, 'sha256'), 'hex')
    and expires_at > now();

  return v_customer_id;
end;
$$;

create or replace function public.customer_list_rewards(p_token text)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, extensions
as $$
declare
  v_customer_id uuid := private.customer_id_from_token(p_token);
  v_store_id uuid;
  v_balance integer;
begin
  if v_customer_id is null then
    return jsonb_build_object('ok', false, 'error', 'session_expired');
  end if;

  select store_id into v_store_id from public.customers where id = v_customer_id;
  v_balance := private.customer_points(v_customer_id);

  return jsonb_build_object(
    'ok', true,
    'balance', v_balance,
    'rewards', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', r.id,
        'name', r.name,
        'description', r.description,
        'points_cost', r.points_cost,
        'stock', r.stock,
        'category', r.category,
        'can_redeem', v_balance >= r.points_cost
          and (r.stock is null or r.stock > 0)
      ) order by r.points_cost asc, r.sort_order asc, r.created_at asc)
      from public.loyalty_rewards r
      where r.store_id = v_store_id
        and r.is_active
        and r.deleted_at is null
    ), '[]'::jsonb)
  );
end;
$$;

create or replace function public.customer_list_redemptions(p_token text)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, extensions
as $$
declare
  v_customer_id uuid := private.customer_id_from_token(p_token);
begin
  if v_customer_id is null then
    return jsonb_build_object('ok', false, 'error', 'session_expired');
  end if;

  return jsonb_build_object(
    'ok', true,
    'redemptions', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', x.id,
        'reward_name', x.reward_name,
        'points_spent', x.points_spent,
        'status', x.status,
        'created_at', x.created_at,
        'fulfilled_at', x.fulfilled_at,
        'cancelled_at', x.cancelled_at
      ) order by x.created_at desc)
      from (
        select
          r.id, rw.name as reward_name, r.points_spent, r.status,
          r.created_at, r.fulfilled_at, r.cancelled_at
        from public.loyalty_redemptions r
        join public.loyalty_rewards rw on rw.id = r.reward_id
        where r.customer_id = v_customer_id
        order by r.created_at desc
        limit 50
      ) x
    ), '[]'::jsonb)
  );
end;
$$;

create or replace function public.redeem_reward(
  p_token text,
  p_reward_id uuid,
  p_idempotency_key text
)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_customer_id uuid := private.customer_id_from_token(p_token);
  v_store_id uuid;
  v_reward public.loyalty_rewards;
  v_account public.loyalty_accounts;
  v_red public.loyalty_redemptions;
  v_existing public.loyalty_redemptions;
begin
  if v_customer_id is null then
    return jsonb_build_object('ok', false, 'error', 'session_expired');
  end if;
  if p_idempotency_key is null or length(p_idempotency_key) < 8 then
    return jsonb_build_object('ok', false, 'error', 'idempotency_required');
  end if;

  select store_id into v_store_id from public.customers where id = v_customer_id;

  select * into v_existing
  from public.loyalty_redemptions
  where store_id = v_store_id and idempotency_key = p_idempotency_key
  limit 1;
  if v_existing.id is not null then
    return jsonb_build_object(
      'ok', true, 'duplicate', true,
      'redemption_id', v_existing.id,
      'status', v_existing.status,
      'balance', private.customer_points(v_customer_id)
    );
  end if;

  insert into public.loyalty_accounts (customer_id, store_id)
  values (v_customer_id, v_store_id)
  on conflict (customer_id) do nothing;

  select * into v_account
  from public.loyalty_accounts
  where customer_id = v_customer_id
  for update;

  select * into v_reward
  from public.loyalty_rewards
  where id = p_reward_id
    and store_id = v_store_id
    and is_active
    and deleted_at is null
  for update;

  if v_reward.id is null then
    return jsonb_build_object('ok', false, 'error', 'reward_not_found');
  end if;
  if v_reward.stock is not null and v_reward.stock <= 0 then
    return jsonb_build_object('ok', false, 'error', 'out_of_stock');
  end if;
  if v_account.balance < v_reward.points_cost then
    return jsonb_build_object('ok', false, 'error', 'insufficient_points');
  end if;

  begin
    insert into public.loyalty_ledger (
      store_id, customer_id, points, kind, note, source, idempotency_key
    ) values (
      v_store_id, v_customer_id, -v_reward.points_cost, 'redeem',
      'استبدال مكافأة: ' || v_reward.name, 'reward', p_idempotency_key
    );
  exception
    when unique_violation then
      select * into v_existing
      from public.loyalty_redemptions
      where store_id = v_store_id and idempotency_key = p_idempotency_key
      limit 1;
      if v_existing.id is not null then
        return jsonb_build_object(
          'ok', true, 'duplicate', true,
          'redemption_id', v_existing.id,
          'status', v_existing.status,
          'balance', private.customer_points(v_customer_id)
        );
      end if;
      raise;
    when sqlstate 'P0001' then
      if position('insufficient_points' in sqlerrm) > 0 then
        return jsonb_build_object('ok', false, 'error', 'insufficient_points');
      end if;
      raise;
  end;

  if v_reward.stock is not null then
    update public.loyalty_rewards
    set stock = stock - 1, updated_at = now()
    where id = v_reward.id and stock > 0;
  end if;

  insert into public.loyalty_redemptions (
    store_id, customer_id, reward_id, points_spent, status, idempotency_key, created_by
  ) values (
    v_store_id, v_customer_id, v_reward.id, v_reward.points_cost,
    'pending', p_idempotency_key, null
  ) returning * into v_red;

  return jsonb_build_object(
    'ok', true,
    'redemption_id', v_red.id,
    'status', v_red.status,
    'balance', private.customer_points(v_customer_id)
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- 10. Seller loyalty dashboard
-- ---------------------------------------------------------------------------
create or replace function public.seller_loyalty_dashboard()
returns jsonb
language plpgsql
stable
security definer
set search_path = public, extensions
as $$
declare
  v_store_id uuid;
  v_settings public.loyalty_settings;
  v_members integer;
  v_active integer;
  v_issued integer;
  v_redeemed integer;
  v_outstanding integer;
  v_pending integer;
  v_recent jsonb;
  v_top jsonb;
begin
  if auth.uid() is null then
    return jsonb_build_object('ok', false, 'error', 'auth_required');
  end if;

  select store_id into v_store_id from public.profiles where id = auth.uid();
  if v_store_id is null then
    return jsonb_build_object('ok', false, 'error', 'forbidden');
  end if;

  select * into v_settings from public.loyalty_settings where store_id = v_store_id;

  select count(*)::integer into v_members
  from public.customers where store_id = v_store_id;

  select count(*)::integer into v_active
  from public.loyalty_accounts
  where store_id = v_store_id
    and last_activity_at > now() - interval '90 days';

  -- Issued includes manual top-ups; redemptions include sale and reward spends.
  select
    coalesce(sum(case when points > 0 and kind in ('earn', 'adjust') then points else 0 end), 0)::integer,
    coalesce(sum(case when points < 0 and kind = 'redeem' then -points else 0 end), 0)::integer,
    coalesce((select sum(balance) from public.loyalty_accounts where store_id = v_store_id), 0)::integer
  into v_issued, v_redeemed, v_outstanding
  from public.loyalty_ledger
  where store_id = v_store_id;

  select count(*)::integer into v_pending
  from public.loyalty_redemptions
  where store_id = v_store_id and status = 'pending';

  select coalesce(jsonb_agg(jsonb_build_object(
    'id', x.id,
    'customer_name', x.customer_name,
    'reward_name', x.reward_name,
    'points_spent', x.points_spent,
    'status', x.status,
    'created_at', x.created_at
  ) order by x.created_at desc), '[]'::jsonb)
  into v_recent
  from (
    select
      r.id, c.name as customer_name, rw.name as reward_name,
      r.points_spent, r.status, r.created_at
    from public.loyalty_redemptions r
    join public.customers c on c.id = r.customer_id
    join public.loyalty_rewards rw on rw.id = r.reward_id
    where r.store_id = v_store_id
    order by r.created_at desc
    limit 8
  ) x;

  select coalesce(jsonb_agg(jsonb_build_object(
    'id', y.id, 'name', y.name, 'redemptions', y.redemptions
  ) order by y.redemptions desc), '[]'::jsonb)
  into v_top
  from (
    select rw.id, rw.name, count(*)::integer as redemptions
    from public.loyalty_redemptions r
    join public.loyalty_rewards rw on rw.id = r.reward_id
    where r.store_id = v_store_id and r.status <> 'cancelled'
    group by rw.id, rw.name
    order by redemptions desc
    limit 5
  ) y;

  return jsonb_build_object(
    'ok', true,
    'members', v_members,
    'active_members', v_active,
    'points_issued', v_issued,
    'points_redeemed', v_redeemed,
    'outstanding_points', v_outstanding,
    'outstanding_value', round(v_outstanding * coalesce(v_settings.point_value, 0), 2),
    'redemption_rate', case
      when v_issued > 0 then round(v_redeemed::numeric / v_issued::numeric, 4)
      else 0
    end,
    'pending_redemptions', v_pending,
    'recent', v_recent,
    'top_rewards', v_top
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- 11. Grants
-- ---------------------------------------------------------------------------
revoke all on function private.customer_points(uuid) from public;
revoke all on function private.loyalty_audit(uuid, text, text, text, uuid, text, jsonb, jsonb) from public;
revoke all on function private.customer_id_from_token(text) from public;
revoke all on function public.get_loyalty(text) from public;
revoke all on function public.adjust_loyalty(uuid, integer, text, text) from public, anon;
revoke all on function public.seller_reset_customer_pin(uuid) from public, anon;
revoke all on function public.seller_save_reward(jsonb) from public, anon;
revoke all on function public.seller_delete_reward(uuid) from public, anon;
revoke all on function public.seller_fulfill_redemption(uuid) from public, anon;
revoke all on function public.seller_cancel_redemption(uuid, text) from public, anon;
revoke all on function public.seller_loyalty_dashboard() from public, anon;
revoke all on function public.customer_list_rewards(text) from public;
revoke all on function public.customer_list_redemptions(text) from public;
revoke all on function public.redeem_reward(text, uuid, text) from public;

grant execute on function private.customer_points(uuid) to authenticated, service_role;
grant execute on function public.get_loyalty(text) to anon, authenticated;
grant execute on function public.adjust_loyalty(uuid, integer, text, text) to authenticated;
grant execute on function public.seller_reset_customer_pin(uuid) to authenticated;
grant execute on function public.seller_save_reward(jsonb) to authenticated;
grant execute on function public.seller_delete_reward(uuid) to authenticated;
grant execute on function public.seller_fulfill_redemption(uuid) to authenticated;
grant execute on function public.seller_cancel_redemption(uuid, text) to authenticated;
grant execute on function public.seller_loyalty_dashboard() to authenticated;
grant execute on function public.customer_list_rewards(text) to anon, authenticated;
grant execute on function public.customer_list_redemptions(text) to anon, authenticated;
grant execute on function public.redeem_reward(text, uuid, text) to anon, authenticated;

notify pgrst, 'reload schema';
