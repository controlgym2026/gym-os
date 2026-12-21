# Gym OS (Gym Control): guide for working on this repo

Gym member and membership management SaaS with face-biometric attendance.
A LivnexaCare venture. Multi-tenant: every row carries `tenant_id`.
Fuller history: `docs/REQUIREMENTS.md` (build log up to 2026-10-14). Setup: `README.md`.

## Ground rules (from the owner, always apply)

- **Schema changes only by migration** in `supabase/migrations/`, applied with `supabase db push`. Never SQL in Studio.
  - Before any push: confirm which project the CLI is linked to (`cat supabase/.temp/project-ref`), the branch, and run `supabase db push --dry-run`.
  - Then give the owner the file name and command. **The owner runs `db push` themselves** (it asks for the DB password, which they won't paste).
  - Only one migration should show in the dry run. If others appear, stop and say so.
- **Do not commit or push** until the owner confirms the migration push succeeded and says go.
  - Pushing to `main` deploys to production immediately (Render and Vercel both auto-deploy `main`).
  - The owner sometimes asks for work straight on `main` with no PR (Share profile was done that way). Ask if unclear.
- **Never touch Control Gym's real data** (the live production gym).
  - Tests and live checks use throwaway tenants named `QA-…`. Delete everything afterwards, and confirm with counts.
- **Verify on production URLs**, not per-deployment build URLs:
  - Web: https://gym-os-lilac.vercel.app
  - API: https://gym-os-api-mlp9.onrender.com
  - gym-os-web.vercel.app is an unrelated third-party app.
- Don't touch without asking:
  - the `feature/saas-launch` branch or its staging services;
  - the Vercel Preview env vars. They are scoped to feature/saas-launch only, so other branches' preview builds fail on missing `NEXT_PUBLIC_SUPABASE_*`. That's known and left alone.
- npm always with `--legacy-peer-deps` (enforced by `apps/web/.npmrc`). Run the API with `python -m uvicorn`, never bare `uvicorn`.
- Separate accounts for this venture: GitHub `controlgym2026`, plus its own Supabase, Render and Vercel. Never reuse another venture's accounts.
- Report honestly: test counts, what was and wasn't verified, deviations from the spec.

## Environments

| | Live | Staging |
|---|---|---|
| Supabase ref | `ljgkhseuacyrqrhqqzon` | `yrwtjcjydpvqtjxupotu` (`gym-os-staging`, a copy of live from 2026-10-15) |
| API (Render, free tier, Singapore) | gym-os-api-mlp9.onrender.com | gym-os-api-statging.onrender.com (the typo is the real name) |
| Web (Vercel project `gym-os`) | gym-os-lilac.vercel.app | the feature/saas-launch preview (behind Vercel SSO) |
| Branch | `main` | `feature/saas-launch` |

- The repo's `supabase/` dir is linked to **live**. Target staging only with an explicit `--db-url`.
- Staging must never have `RESEND_API_KEY` or `DAILY_REPORT_SECRET`, or it would email real recipients.
- Render's free tier sleeps. The first request after idle takes about 30–60 s. Real biometric pushes will need the paid Starter tier.

## Local checkouts (owner's Windows machine)

- `D:\gym\gym-os`: main checkout. Usually on `feature/saas-launch`, with uncommitted ZKTeco device work (`20261110120000_device_connection_diagnostics.sql` is NOT on live). **Never run `db push` from here**: it would push that migration.
- `D:\gym\gym-os-export`: git worktree used for features shipped straight to `main` (export, list fix, share). Its `supabase/.temp` is linked to live.
- API venv: `D:\gym\gym-os\apps\api\.venv\Scripts\python.exe`. The worktree has no `.env`.
  - Live suites take `--env D:/gym/gym-os/apps/api/.env`.
  - That `.env` uses `KEY = value` with spaces, so load it with python-dotenv, not shell `eval`/`source`. Strip `\r`.
- Git has `autocrlf=true`. Files written from Python on Windows can come out CRLF; normalise to LF before committing.
- No Docker or local Postgres. To test SQL, use PGlite (`scripts/export_sql_parity/` has it installed).
- The Supabase MCP has no access to these projects; use the Supabase CLI. The Vercel MCP is on a different account; use GitHub commit statuses (`gh api repos/controlgym2026/gym-os/commits/<sha>/status`).

## Stack and layout

```
apps/api/      FastAPI (Python 3.13 on Render, 3.14 locally). Sync def routes, supabase-py service-role client.
  main.py            app, CORS (FRONTEND_ORIGIN, expose_headers), /auth/bootstrap-tenant, /auth/me, router order
  health.py          /health (liveness, GET+HEAD, no DB) + /health/ready (DB LIMIT 0, 3 s) + uvicorn.access filter for both
  auth.py            get_current_user (asks Supabase Auth), get_current_staff (staff row + 402 if tenant suspended),
                     get_current_super_admin (SUPER_ADMIN_EMAILS), get_admin_client (one per thread; do not share across threads)
  resources.py       get_member_or_404 / get_plan_or_404 / … : tenant-scoped lookups (this IS the isolation on service role)
  members.py         /members CRUD, list with filters (filter=active|expiring|expired|due|paid, photo=has_photo|no_photo,
                     plan_id, q), soft delete; member_matches_filter / sort_members_for_filter are the shared predicates
  members_export.py  GET /members/export?format=csv|xlsx (owner/manager only, 10/hour, data_export_log)
  export_format.py   pure CSV/XLSX formatting for the export (BOM, IST, DD-MM-YYYY, formula-injection guard)
  member_share.py    GET /members/{id}/share-card (+ /photo): six-field share card, member_share_log, 60/hour
  member_import.py   POST /members/import (CSV)
  plans.py           /membership-plans (no hard delete; is_active)
  subscriptions.py   /members/{id}/subscriptions, PATCH /subscriptions/{id}; lazy expiry in reconcile_subscription_status
  payments.py        POST/GET /subscriptions/{id}/payments, POST /income (pt/service/product), GET /members/{id}/transactions
  payment_edit.py    GET/PATCH /payments/{id}, POST /payments/{id}/refund (owner/manager): payment_edit()/payment_refund() RPCs, staff-confirmed due, payment_audit_log
  attendance.py      /attendance/check-in, /attendance, /attendance/unmatched, /members/{id}/attendance
  biometric.py       ZKTeco ADMS push endpoints /iclock/* (authenticated by device serial, not JWT)
  devices.py         /devices
  dashboard.py       /dashboard/summary, /dashboard/finance/income (finance_summary RPC); finance_period.py = IST periods
  expense.py         /expenses (hard delete)
  reports.py         /reports/member-directory.pdf (pdf_directory.py), /reports/daily-digest (excel_report.py + email_sender.py/Resend)
  admin.py           /admin/tenants… super-admin console (billing_status, tenant payments, tenant_audit_log)
  tests/             pytest; fake_client.py = in-memory supabase-py stand-in (eq/in_/gte/order/range/or_ ilike, count)
apps/web/      Next.js 15 Pages Router, TypeScript, Tailwind v4, white theme
  pages/             index (dashboard), members/index (list, cards/table, filters, Export menu), members/[id] (detail),
                     plans, check-in, attendance/unmatched, finance, devices, admin/*, login, signup
  components/        MemberDetailsModal (list's details modal), MemberPhoto (signed URL / initials avatar), PhotoCapture,
                     ExportMenu, ShareProfileButton, DashboardSummaryView, Layout, NavBar, Logo
  lib/               api.ts (apiFetch, downloadFile, apiFetchBlob, DownloadError; 401 → refresh → /login),
                     useAuth.ts (session, tenantId, role, isSuperAdmin), photos.ts (upload), shareCard.ts (card drawing), types.ts
supabase/migrations/ schema history (below)
scripts/       dev-only: export_sql_parity/ (PGlite SQL parity), share_card_samples/ (render cards + card unit tests),
               live_regression_export.py, live_regression_share.py
render.yaml    Render blueprint for the API
docs/REQUIREMENTS.md  build log
```

## Data model (key facts)

- Tables:
  - `tenant` (billing_status; `suspended` → API 402), `branch`
  - `staff` (id = auth user id; role `owner|manager|trainer|front_desk`; there is no "receptionist")
  - `member` (soft delete via `deleted_at`; `photo_url` = storage path in the private bucket `member-media`, first path segment = tenant_id; `member_number`; `biometric_ref` + `biometric_consent`; `updated_at` stamped by a BEFORE UPDATE trigger on any real change to the row, shown as Created / Last updated in IST via `lib/memberDates.ts`)
  - `membership_plan`
  - `subscription` (status `ACTIVE|FROZEN|EXPIRED|CANCELLED`, `due_amount`, `sessions_remaining`)
  - `payment` (status `pending|completed|failed|refunded`; `amount` = money actually received, with the discount already taken off; `discount_amount` is recorded separately; `transaction_type` `admission|renewal|due_payment|pt|service|product`; `subscription_id` is nullable for pt/service/product)
  - `attendance`, `attendance_unmatched`, `device`, `expense`, `tenant_audit_log`, `data_export_log`, `member_share_log`
- "Current subscription" = the most recent by `created_at` (tie-break `id`), any status. The same rule is used everywhere.
- Lazy expiry: an ACTIVE subscription past its end_date is flipped to EXPIRED when read (`reconcile_subscription_status`). There is no cron.
- RLS: every table filters on `tenant_id = public.current_tenant_id()`. The backend uses the service role (bypasses RLS), so each query must filter by `tenant_id` itself.
- Log tables (`data_export_log`, `member_share_log`, `payment_audit_log`) are select-only for authenticated users; writes come from the backend.
- Supabase grants EXECUTE on new functions to anon and authenticated by default. Revoke explicitly (see `members_export()`).

### Migrations (in order)

`init_schema` → `storage_member_media` → `phase1_member_management` → `phase2_biometric_attendance` → `phase3_super_admin` →
`phase4_finance_dashboard` → `members_pagination_indexes` → `phase5_saas_billing` → `phase6_finance_income_types` →
`phase6_finance_parity` → `member_number` → `member_number_fix` → `20261118120000_members_export` → `20261123120000_member_share_log` → `20261221120000_member_updated_at` → `20261221130000_payment_edit_refund`.

## Gotchas learned the hard way

- **PostgREST max_rows = 1000.** Every unranged select is silently cut to 1000 rows. Page with `.range()` plus `count="exact"`.
  - The fix for the members list and reports (`fetch_all_rows`, chunked `in_`, `created_at desc, id desc` ordering) is on PR #2, branch `fix/members-list-row-cap`. **Still open, not merged** as of 2026-11-23. Until it merges, filtered list totals are wrong above 1000 members.
  - Paging past the end returns `PGRST103`. Treat that as an empty page.
- supabase-py query builders mutate in place. Build a fresh query for each page.
- FastAPI 0.141 wraps included routers lazily, so `app.routes` doesn't list the paths. Test behaviour, not route tables.
- Route order: `/members/export` is included before the `/members/{member_id}` router.
- Never share one supabase client across threads (that caused httpx WinError 10035 under real concurrency).
- Render free tier runs out of memory on big in-memory work. Stream instead: export CSV per page; XlsxWriter `constant_memory` to a temp file; photos downscaled on download.
- `finance_summary()` RPC: **known open security issue**. It is callable with the public anon key for any tenant id; its migration only revoked from PUBLIC. Not fixed yet; ask before touching it.

## Features shipped (recent)

| Feature | Where | Notes |
|---|---|---|
| Members export CSV/XLSX | PR #1, merged 2026-11-20 (64d5da6) | `members_export()` SECURITY DEFINER RPC (service_role only), 17 columns, owner/manager only, 10/hour/staff, `data_export_log`; ExportMenu offers "Current view (N)" or "All members" |
| Members list total fix (>1000) | PR #2, open | see Gotchas |
| Edit / refund payments | `main`, 2026-12-21 | Owner/manager only (API + DB re-check). Edit amount, discount, method, note, date (another IST day → 12:00 IST). Refund = status `refunded`, struck through with a Refunded pill; every income total counts `completed` only. The due is **confirmed by staff** in the dialog (suggested: due + old(amount+discount) − new(amount+discount); refund: due + amount) because the app floors due at 0, so the DB can't derive it after an overpayment typo. `due_seen` refuses stale dialogs (409). Reason required; `payment_audit_log` keeps old/new/due/reason. SQL checks: `scripts/payment_edit_sql/`. |
| Share profile (WhatsApp) | `main` d614bb8, 2026-11-23, no PR | API returns only name, number (+91 formatting), photo (5-min signed URL; `/photo` proxy fallback), plan, amount paid (completed payments on the current subscription, ₹ with Indian grouping), valid from/to (DD-MM-YYYY); "-" / "No active plan" when there's no plan. `member_share_log` logs "card prepared", not "message sent"; 60/hour/staff. The browser draws a 1080×1080 card (`lib/shareCard.ts`) → `navigator.share` with files; on desktop, Download / Copy image / wa.me text. The list row's WhatsApp icon (chats with the member) is unchanged. A future Capacitor app needs the Share and Filesystem plugins. |
| Earlier phases (Sep–Oct) | see docs/REQUIREMENTS.md | member management, plans, subscriptions, payments/dues, check-in, ZKTeco ADMS, super admin, dashboard/finance, expenses, CSV import, PDF photo directory, daily Excel digest email, member numbers, photo capture, cards/table view |

## How to test

- API unit tests: `cd apps/api && <venv python> -m pytest -q`. 324 passing on main as of d614bb8 (PR #2 adds more).
- Web: `cd apps/web && npx tsc --noEmit && npx eslint . && npx next build`.
- Share card: `cd scripts/share_card_samples && npm i --legacy-peer-deps && npx tsx --test shareCard.test.ts`. Run `npx tsx render.ts <outDir>` for sample PNGs.
- Export SQL parity: `scripts/export_sql_parity/` (README inside).
- Live suites (they create QA tenants, then delete them and print leftover counts):
  - `python scripts/live_regression_export.py --api <url>`: QA-EXPORT-*; reads `apps/api/.env` only, so copy the env in temporarily and delete it afterwards.
  - `python scripts/live_regression_share.py --api <url> --env <env file>`: QA-SHARE-*.
  - `python scripts/live_regression_payment_edit.py --api <url> --env <env file>`: QA-PAYEDIT-* (needs PYTHONIOENCODING=utf-8 when output is redirected).
  - Before a merge, run them against a local API built from the branch (with the live DB env loaded through python-dotenv). After the merge, run them against the production API.
- To confirm a deploy:
  - Render: poll a new route until it returns 401 instead of 404.
  - Vercel: the GitHub commit status, then grep the production JS bundles for new UI strings.
