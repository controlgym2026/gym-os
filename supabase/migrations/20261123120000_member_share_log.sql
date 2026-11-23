-- Gym OS — "Share profile" audit log
--
-- One row each time staff prepare a member's share card
-- (GET /members/{id}/share-card in apps/api/member_share.py). It records
-- "card prepared", not "message sent": the share sheet runs on the phone and
-- the server never learns whether anything was sent, or to whom. The API's
-- per-staff rate limit counts these rows.
--
-- Additive only — no existing table or column is changed.

create table public.member_share_log (
  id         uuid primary key default gen_random_uuid(),
  tenant_id  uuid not null references public.tenant (id) on delete cascade,
  member_id  uuid not null references public.member (id) on delete cascade,
  staff_id   uuid references public.staff (id) on delete set null,
  channel    text not null default 'whatsapp' check (channel in ('whatsapp')),
  created_at timestamptz not null default now()
);
create index member_share_log_tenant_id_created_at_idx on public.member_share_log (tenant_id, created_at desc);
create index member_share_log_staff_id_created_at_idx on public.member_share_log (staff_id, created_at desc);
create index member_share_log_member_id_idx on public.member_share_log (member_id);

alter table public.member_share_log enable row level security;

-- Read-only for tenant staff (an audit log nobody in the gym should edit or
-- delete). Writes come only from the backend's service_role, which bypasses
-- RLS.
create policy tenant_isolation_select on public.member_share_log
  for select to authenticated
  using (tenant_id = public.current_tenant_id());
