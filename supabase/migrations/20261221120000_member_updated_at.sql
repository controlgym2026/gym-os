-- member.updated_at: when the member's own row last changed.
--
-- Shown as "Last updated" on the member card, the members table and the
-- member details views (next to "Created", which is member.created_at).
--
-- Stamped by a BEFORE UPDATE trigger, so every write path counts (API PATCH,
-- photo change, biometric PIN/consent, soft delete, future code) without the
-- backend having to remember to set it. A no-op UPDATE (same values) keeps
-- the old timestamp, so re-saving an unchanged form doesn't look like an edit.
--
-- Covers the member row only. Subscription, payment and attendance changes
-- live in their own tables and do not move this timestamp.
--
-- Existing members get updated_at = created_at: no edit history exists, so
-- "never updated since creation" is the only honest starting value.

alter table public.member add column updated_at timestamptz;

-- Backfill before the trigger exists, so it doesn't stamp now() on every row.
update public.member set updated_at = created_at where updated_at is null;

alter table public.member
  alter column updated_at set default now(),
  alter column updated_at set not null;

create or replace function public.member_set_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new is distinct from old then
    new.updated_at := now();
  else
    new.updated_at := old.updated_at;
  end if;
  return new;
end;
$$;

-- Trigger function only; nobody should call it directly.
revoke all on function public.member_set_updated_at() from public;
revoke all on function public.member_set_updated_at() from anon;
revoke all on function public.member_set_updated_at() from authenticated;

create trigger member_set_updated_at
  before update on public.member
  for each row
  execute function public.member_set_updated_at();
