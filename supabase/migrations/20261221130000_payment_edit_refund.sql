-- Edit and refund recorded payments (owner/manager only, enforced in the API).
--
-- 1. payment_audit_log: every edit/refund, with old and new values, the
--    subscription due before/after, who did it and why. Select-only for the
--    gym's staff; written only by the functions below (service role).
-- 2. payment_edit():   change amount / discount / method / note / date of a
--    completed payment, and set the subscription's due.
-- 3. payment_refund(): mark a completed payment 'refunded' (drops it out of
--    every income total, which all count status = 'completed' only), and set
--    the subscription's due.
--
-- The due: the database can't always work out the right due by itself. The
-- app floors the due at 0 when a payment was larger than what was owed, so
-- the overpaid part is lost and "old due + difference" is wrong after a
-- typo like 9000 for 900. So the app shows staff the suggested due
-- (computed by the API as GET /payments/{id} -> suggested due), staff confirm or correct it, and
-- the function stores what they confirmed. p_due_seen is the due the dialog
-- showed; if it changed in the meantime the call is refused (PE409) so
-- nobody overwrites a due they never saw.
--
-- Both functions lock the payment and its subscription row, so the payment,
-- the due amount and the audit row change together or not at all.
--
-- Errors use custom SQLSTATEs the API maps to HTTP codes:
--   PE404 payment not found in this tenant
--   PE409 payment is not 'completed' (already refunded, pending, failed), or
--         the due changed since the dialog was opened
--   PE400 invalid input (negative numbers, amount above what is owed, no reason, nothing changed)
--   PE403 staff is not an owner/manager of this tenant (the API checks first;
--         this is the second lock on the same door)

-- ---------------------------------------------------------------------------
-- 1. payment_audit_log
-- ---------------------------------------------------------------------------
create table public.payment_audit_log (
  id          uuid primary key default gen_random_uuid(),
  tenant_id   uuid not null references public.tenant (id) on delete cascade,
  payment_id  uuid not null references public.payment (id) on delete cascade,
  member_id   uuid references public.member (id) on delete set null,
  staff_id    uuid references public.staff (id) on delete set null,
  action      text not null check (action in ('edit', 'refund')),
  old_values  jsonb not null,
  new_values  jsonb not null,
  due_before  numeric(12, 2),
  due_after   numeric(12, 2),
  reason      text not null check (length(btrim(reason)) > 0),
  created_at  timestamptz not null default now()
);
create index payment_audit_log_payment_id_idx on public.payment_audit_log (payment_id, created_at desc);
create index payment_audit_log_tenant_id_created_at_idx on public.payment_audit_log (tenant_id, created_at desc);

alter table public.payment_audit_log enable row level security;

create policy tenant_isolation_select on public.payment_audit_log
  for select to authenticated
  using (tenant_id = public.current_tenant_id());

-- ---------------------------------------------------------------------------
-- shared: the audited fields of a payment row
-- ---------------------------------------------------------------------------
create or replace function public._payment_audit_fields(p public.payment)
returns jsonb
language sql
immutable
set search_path = ''
as $$
  select jsonb_build_object(
    'amount', p.amount,
    'discount_amount', p.discount_amount,
    'method', p.method,
    'gateway_ref', p.gateway_ref,
    'created_at', p.created_at,
    'status', p.status
  );
$$;

-- ---------------------------------------------------------------------------
-- shared: lock the payment's subscription and check the due the dialog saw
-- ---------------------------------------------------------------------------
create or replace function public._payment_lock_due(
  p_tenant_id uuid, p_subscription_id uuid, p_due_seen numeric
)
returns numeric
language plpgsql
set search_path = ''
as $$
declare
  v_due numeric(12, 2);
begin
  select due_amount into v_due from public.subscription
   where id = p_subscription_id and tenant_id = p_tenant_id
   for update;
  if p_due_seen is not null and p_due_seen <> v_due then
    raise exception 'The member''s due changed to ₹% while this was open. Close and reopen to see the latest.', v_due
      using errcode = 'PE409';
  end if;
  return v_due;
end;
$$;

-- ---------------------------------------------------------------------------
-- 2. payment_edit()
-- ---------------------------------------------------------------------------
-- p_due_after: the due staff confirmed (subscription payments only; ignored
-- for pt/service/product, which have no due). Null = keep the due as it is.
-- The suggestion the dialog pre-fills is
--   due + (old amount + old discount) - (new amount + new discount), floored at 0.
-- p_paid_on: IST calendar date of the payment; null or the same IST day keeps
-- the original timestamp, a different day is stored at 12:00 IST (same
-- anchoring as POST /income).
create or replace function public.payment_edit(
  p_tenant_id  uuid,
  p_payment_id uuid,
  p_staff_id   uuid,
  p_amount     numeric,
  p_discount   numeric,
  p_method     text,
  p_note       text,
  p_paid_on    date,
  p_due_seen   numeric,
  p_due_after  numeric,
  p_reason     text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_old        public.payment;
  v_new        public.payment;
  v_due_before numeric(12, 2);
  v_due_after  numeric(12, 2);
  v_created_at timestamptz;
  v_note       text := nullif(btrim(coalesce(p_note, '')), '');
begin
  if not exists (
    select 1 from public.staff
     where id = p_staff_id and tenant_id = p_tenant_id and role in ('owner', 'manager')
  ) then
    raise exception 'Only owners and managers can change payments' using errcode = 'PE403';
  end if;
  if p_reason is null or length(btrim(p_reason)) = 0 then
    raise exception 'A reason is required' using errcode = 'PE400';
  end if;
  if p_amount is null or p_amount < 0 or p_discount is null or p_discount < 0
     or (p_due_after is not null and p_due_after < 0) then
    raise exception 'Amount, discount and due cannot be negative' using errcode = 'PE400';
  end if;

  select * into v_old from public.payment
   where id = p_payment_id and tenant_id = p_tenant_id
   for update;
  if not found then
    raise exception 'Payment not found' using errcode = 'PE404';
  end if;
  if v_old.status <> 'completed' then
    raise exception 'Only completed payments can be edited (this one is %)', v_old.status using errcode = 'PE409';
  end if;

  v_created_at := v_old.created_at;
  if p_paid_on is not null and p_paid_on <> (v_old.created_at at time zone 'Asia/Kolkata')::date then
    v_created_at := (p_paid_on + time '12:00') at time zone 'Asia/Kolkata';
  end if;

  if v_old.subscription_id is not null then
    v_due_before := public._payment_lock_due(p_tenant_id, v_old.subscription_id, p_due_seen);
    v_due_after := coalesce(p_due_after, v_due_before);
  end if;

  if p_amount = v_old.amount
     and p_discount = v_old.discount_amount
     and p_method = v_old.method::text
     and v_note is not distinct from v_old.gateway_ref
     and v_created_at = v_old.created_at
     and v_due_after is not distinct from v_due_before then
    raise exception 'Nothing changed' using errcode = 'PE400';
  end if;

  update public.payment
     set amount = p_amount,
         discount_amount = p_discount,
         method = p_method::public.payment_method,
         gateway_ref = v_note,
         created_at = v_created_at
   where id = p_payment_id
  returning * into v_new;

  if v_due_after is distinct from v_due_before then
    update public.subscription set due_amount = v_due_after
     where id = v_old.subscription_id and tenant_id = p_tenant_id;
  end if;

  insert into public.payment_audit_log
    (tenant_id, payment_id, member_id, staff_id, action, old_values, new_values, due_before, due_after, reason)
  values
    (p_tenant_id, p_payment_id, v_old.member_id, p_staff_id, 'edit',
     public._payment_audit_fields(v_old), public._payment_audit_fields(v_new),
     v_due_before, v_due_after, btrim(p_reason));

  return jsonb_build_object('payment', to_jsonb(v_new), 'due_amount', v_due_after);
end;
$$;

-- ---------------------------------------------------------------------------
-- 3. payment_refund()
-- ---------------------------------------------------------------------------
-- p_due_after: the due staff confirmed. The dialog suggests "due + amount"
-- (the entry was a mistake and the member still owes it) and staff keep the
-- current due instead when the member is leaving. Null = keep the due.
create or replace function public.payment_refund(
  p_tenant_id  uuid,
  p_payment_id uuid,
  p_staff_id   uuid,
  p_due_seen   numeric,
  p_due_after  numeric,
  p_reason     text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_old        public.payment;
  v_new        public.payment;
  v_due_before numeric(12, 2);
  v_due_after  numeric(12, 2);
begin
  if not exists (
    select 1 from public.staff
     where id = p_staff_id and tenant_id = p_tenant_id and role in ('owner', 'manager')
  ) then
    raise exception 'Only owners and managers can change payments' using errcode = 'PE403';
  end if;
  if p_reason is null or length(btrim(p_reason)) = 0 then
    raise exception 'A reason is required' using errcode = 'PE400';
  end if;
  if p_due_after is not null and p_due_after < 0 then
    raise exception 'Due cannot be negative' using errcode = 'PE400';
  end if;

  select * into v_old from public.payment
   where id = p_payment_id and tenant_id = p_tenant_id
   for update;
  if not found then
    raise exception 'Payment not found' using errcode = 'PE404';
  end if;
  if v_old.status <> 'completed' then
    raise exception 'Only completed payments can be refunded (this one is %)', v_old.status using errcode = 'PE409';
  end if;

  if v_old.subscription_id is not null then
    v_due_before := public._payment_lock_due(p_tenant_id, v_old.subscription_id, p_due_seen);
    v_due_after := coalesce(p_due_after, v_due_before);
    if v_due_after <> v_due_before then
      update public.subscription set due_amount = v_due_after
       where id = v_old.subscription_id and tenant_id = p_tenant_id;
    end if;
  end if;

  update public.payment set status = 'refunded'
   where id = p_payment_id
  returning * into v_new;

  insert into public.payment_audit_log
    (tenant_id, payment_id, member_id, staff_id, action, old_values, new_values, due_before, due_after, reason)
  values
    (p_tenant_id, p_payment_id, v_old.member_id, p_staff_id, 'refund',
     public._payment_audit_fields(v_old), public._payment_audit_fields(v_new),
     v_due_before, v_due_after, btrim(p_reason));

  return jsonb_build_object('payment', to_jsonb(v_new), 'due_amount', v_due_after);
end;
$$;

-- Backend only: Supabase grants EXECUTE on new functions to anon and
-- authenticated by default, so revoke explicitly.
revoke all on function public._payment_audit_fields(public.payment) from public, anon, authenticated;
revoke all on function public._payment_lock_due(uuid, uuid, numeric) from public, anon, authenticated;
revoke all on function public.payment_edit(uuid, uuid, uuid, numeric, numeric, text, text, date, numeric, numeric, text) from public, anon, authenticated;
revoke all on function public.payment_refund(uuid, uuid, uuid, numeric, numeric, text) from public, anon, authenticated;
grant execute on function public._payment_audit_fields(public.payment) to service_role;
grant execute on function public._payment_lock_due(uuid, uuid, numeric) to service_role;
grant execute on function public.payment_edit(uuid, uuid, uuid, numeric, numeric, text, text, date, numeric, numeric, text) to service_role;
grant execute on function public.payment_refund(uuid, uuid, uuid, numeric, numeric, text) to service_role;
