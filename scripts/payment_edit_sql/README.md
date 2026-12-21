# payment_edit() / payment_refund() SQL checks

Applies every migration in `supabase/migrations` (except the Storage one) to an
in-process Postgres (PGlite/WASM, no Docker needed), seeds two QA tenants and
checks the edit/refund functions from `20261221130000_payment_edit_refund.sql`:

- the confirmed due is stored (including the "9000 typed for 900" case where the
  app had floored the due at 0), a stale due from the dialog is refused, and
  `due_after = null` keeps the due;
- date moves to 12:00 IST on another day, no-op edits are refused;
- front desk / another gym's owner are refused by the database itself, other
  tenants' payments are "not found", pending/refunded payments can't be changed;
- a duplicate reference rolls the whole change back;
- every change writes a `payment_audit_log` row with old/new values, due and reason;
- refunded payments drop out of `finance_summary()`;
- only `service_role` can execute the functions.

```bash
cd scripts/payment_edit_sql
npm install --legacy-peer-deps
node check.mjs ../../supabase/migrations
```
