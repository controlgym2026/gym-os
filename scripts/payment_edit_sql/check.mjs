import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import fs from "node:fs"; import path from "node:path";
const migDir = process.argv[2];
const db = new PGlite({ extensions: { pg_trgm } });
await db.exec(`create role anon; create role authenticated; create role service_role; create schema auth;
create table auth.users (id uuid primary key, email text);
create function auth.uid() returns uuid language sql stable as $$ select null::uuid $$;
alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;`);
const files = fs.readdirSync(migDir).filter(f => f.endsWith(".sql") && !f.includes("storage_member_media")).sort();
for (const f of files) { try { await db.exec(fs.readFileSync(path.join(migDir, f), "utf8")); } catch (e) { console.log("MIGRATION FAILED", f, e.message); process.exit(1); } }
console.log("migrations applied:", files.length, "last:", files.at(-1));
let fails = 0; const check = (ok, label, extra="") => { console.log(`${ok ? "PASS" : "FAIL"}  ${label}${ok ? "" : "  " + extra}`); if (!ok) fails++; };
const A="aaaaaaaa-0000-0000-0000-000000000001", B="bbbbbbbb-0000-0000-0000-000000000001";
const OWN="00000000-0000-0000-0000-0000000000a1", MGR="00000000-0000-0000-0000-0000000000a2", FD="00000000-0000-0000-0000-0000000000a3", OWNB="00000000-0000-0000-0000-0000000000b1";
await db.exec(`
insert into public.tenant (id,name) values ('${A}','QA-A'),('${B}','QA-B');
insert into auth.users (id) values ('${OWN}'),('${MGR}'),('${FD}'),('${OWNB}');
insert into public.staff (id,tenant_id,role) values ('${OWN}','${A}','owner'),('${MGR}','${A}','manager'),('${FD}','${A}','front_desk'),('${OWNB}','${B}','owner');
insert into public.member (id,tenant_id,name) values ('11111111-0000-0000-0000-000000000001','${A}','QA M');
insert into public.membership_plan (id,tenant_id,name,price,duration_days) values ('22222222-0000-0000-0000-000000000001','${A}','Monthly',1000,30);
insert into public.subscription (id,tenant_id,member_id,plan_id,start_date,end_date,status,due_amount)
  values ('33333333-0000-0000-0000-000000000001','${A}','11111111-0000-0000-0000-000000000001','22222222-0000-0000-0000-000000000001','2026-12-01','2026-12-31','ACTIVE',0);
-- typo: received 9000 instead of 900, discount 100 -> due floored to 0
insert into public.payment (id,tenant_id,subscription_id,member_id,amount,discount_amount,method,status,transaction_type,created_at,gateway_ref)
  values ('44444444-0000-0000-0000-000000000001','${A}','33333333-0000-0000-0000-000000000001','11111111-0000-0000-0000-000000000001',9000,100,'cash','completed','admission','2026-12-01T06:00:00Z',null),
         ('44444444-0000-0000-0000-000000000002','${A}',null,'11111111-0000-0000-0000-000000000001',500,0,'upi','completed','pt','2026-12-02T06:00:00Z','REF-1'),
         ('44444444-0000-0000-0000-000000000003','${A}','33333333-0000-0000-0000-000000000001','11111111-0000-0000-0000-000000000001',200,0,'cash','pending','due_payment','2026-12-03T06:00:00Z',null),
         ('44444444-0000-0000-0000-000000000004','${A}',null,null,300,0,'cash','completed','product','2026-12-04T06:00:00Z','REF-2');
`);
const P1="44444444-0000-0000-0000-000000000001", P2="44444444-0000-0000-0000-000000000002", P3="44444444-0000-0000-0000-000000000003", P4="44444444-0000-0000-0000-000000000004", SUB="33333333-0000-0000-0000-000000000001";
const due = async () => Number((await db.query(`select due_amount from public.subscription where id='${SUB}'`)).rows[0].due_amount);
const pay = async (id) => (await db.query(`select amount::float8 amount, discount_amount::float8 discount_amount, method::text method, status::text status, gateway_ref, created_at from public.payment where id='${id}'`)).rows[0];
const audits = async () => Number((await db.query(`select count(*)::int n from public.payment_audit_log`)).rows[0].n);
const edit = (t, id, staff, amt, disc, method, note, paidOn, dueSeen, dueAfter, reason) =>
  db.query(`select public.payment_edit($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) r`, [t, id, staff, amt, disc, method, note, paidOn, dueSeen, dueAfter, reason]);
const refund = (t, id, staff, dueSeen, dueAfter, reason) => db.query(`select public.payment_refund($1,$2,$3,$4,$5,$6) r`, [t, id, staff, dueSeen, dueAfter, reason]);
async function err(fn) { try { await fn(); return null; } catch (e) { return e.code + " " + e.message; } }

// --- the 9000-for-900 typo: due was floored at 0; staff confirm due stays 0
let r = (await edit(A, P1, OWN, 900, 100, "cash", null, null, 0, 0, "typo")).rows[0].r;
check(r.payment.amount == 900 && r.due_amount == 0 && await due() === 0, "typo 9000->900, staff-confirmed due 0 stored", JSON.stringify(r));
// lower to 600 -> staff confirm due 300; method + trimmed note
r = (await edit(A, P1, MGR, 600, 100, "upi", " cash slip 12 ", null, 0, 300, "partial")).rows[0].r;
let p = await pay(P1);
check(await due() === 300 && p.method === "upi" && p.gateway_ref === "cash slip 12", "manager: 600, upi, note trimmed, due 300");
check(+p.created_at === +new Date("2026-12-01T06:00:00Z"), "no date keeps original timestamp");
// null due_after keeps due
await edit(A, P1, OWN, 600, 300, "upi", "cash slip 12", null, 300, null, "more discount, keep due");
check(await due() === 300, "due_after null keeps the due");
// stale dialog: saw 250, real 300 -> refused, nothing written
const before = await audits();
let e = await err(() => edit(A, P1, OWN, 500, 300, "upi", "cash slip 12", null, 250, 400, "x"));
check(e?.startsWith("PE409") && /changed to ₹300/.test(e) && (await pay(P1)).amount === 600 && await due() === 300 && await audits() === before, "stale due refused, nothing written", e);
// negative due rejected
check((await err(() => edit(A, P1, OWN, 500, 300, "upi", null, null, 300, -1, "x")))?.startsWith("PE400"), "negative due rejected");
// date change: different IST day -> noon IST
await edit(A, P1, OWN, 600, 300, "upi", "cash slip 12", "2026-12-05", 300, 300, "wrong date");
p = await pay(P1);
check(p.created_at.toISOString() === "2026-12-05T06:30:00.000Z", "date moved to 05-12-2026 12:00 IST", p.created_at.toISOString());
// no-op (same everything incl. due)
e = await err(() => edit(A, P1, OWN, 600, 300, "upi", "cash slip 12", "2026-12-05", 300, 300, "noop"));
check(e?.startsWith("PE400") && /Nothing changed/.test(e), "no-op edit rejected", e);
// due-only change counts as a change
await edit(A, P1, OWN, 600, 300, "upi", "cash slip 12", null, 300, 350, "fix due");
check(await due() === 350, "due-only change accepted");
// validation
check((await err(() => edit(A, P1, OWN, -1, 0, "cash", null, null, null, null, "x")))?.startsWith("PE400"), "negative amount rejected");
check((await err(() => edit(A, P1, OWN, 500, 300, "upi", null, null, null, null, "   ")))?.startsWith("PE400"), "blank reason rejected");
// roles / tenants
check((await err(() => edit(A, P1, FD, 500, 300, "upi", null, null, null, null, "x")))?.startsWith("PE403"), "front_desk rejected by DB");
check((await err(() => edit(A, P1, OWNB, 500, 300, "upi", null, null, null, null, "x")))?.startsWith("PE403"), "other tenant's owner rejected by DB");
check((await err(() => edit(B, P1, OWNB, 500, 300, "upi", null, null, null, null, "x")))?.startsWith("PE404"), "payment from another tenant = not found");
check((await err(() => edit(A, P3, OWN, 100, 0, "cash", null, null, null, null, "x")))?.startsWith("PE409"), "pending payment cannot be edited");
// standalone pt payment: no due (due args ignored), gateway_ref unique
r = (await edit(A, P2, OWN, 450, 0, "upi", "REF-1", null, null, 999, "pt fix")).rows[0].r;
check(r.due_amount === null && (await pay(P2)).amount === 450 && await due() === 350, "pt payment edit: no subscription, due untouched");
e = await err(() => edit(A, P2, OWN, 450, 0, "upi", "REF-2", null, null, null, "dup ref"));
check(e?.startsWith("23505") && (await pay(P2)).gateway_ref === "REF-1", "duplicate note/ref -> unique violation, rolled back", e);

// --- refund
r = (await refund(A, P1, OWN, 350, 950, "entered twice")).rows[0].r;
check(r.payment.status === "refunded" && await due() === 950, "refund, staff confirm due 350 -> 950");
check((await err(() => refund(A, P1, OWN, null, null, "again")))?.startsWith("PE409"), "second refund rejected");
check((await err(() => edit(A, P1, OWN, 1, 0, "cash", null, null, null, null, "x")))?.startsWith("PE409"), "refunded payment cannot be edited");
r = (await refund(A, P4, MGR, null, null, "returned product")).rows[0].r;
check(r.payment.status === "refunded" && r.due_amount === null, "product refund (no subscription)");
check((await err(() => refund(A, P2, FD, null, null, "x")))?.startsWith("PE403"), "front_desk cannot refund");
await db.exec(`insert into public.payment (id,tenant_id,subscription_id,member_id,amount,discount_amount,method,status,transaction_type) values ('44444444-0000-0000-0000-000000000005','${A}','${SUB}','11111111-0000-0000-0000-000000000001',250,0,'cash','completed','due_payment')`);
check((await err(() => refund(A, "44444444-0000-0000-0000-000000000005", OWN, 900, 900, "stale")))?.startsWith("PE409"), "refund with stale due refused");
await refund(A, "44444444-0000-0000-0000-000000000005", OWN, 950, null, "member leaving");
check(await due() === 950, "refund with due_after null keeps due");

// --- audit log contents
const log = (await db.query(`select action, old_values, new_values, due_before::float8 db, due_after::float8 da, reason, staff_id from public.payment_audit_log where payment_id='${P1}' order by created_at, action`)).rows;
check(log.length === 6, "P1 has 6 audit rows (5 edits + 1 refund)", log.length);
check(log[0].old_values.amount == 9000 && log[0].new_values.amount == 900 && log[0].reason === "typo" && log[0].staff_id === OWN && log[0].db === 0 && log[0].da === 0, "audit row: old/new/reason/staff/due");
check(log.at(-1).action === "refund" && log.at(-1).new_values.status === "refunded" && log.at(-1).db === 350 && log.at(-1).da === 950, "refund audited with due 350 -> 950");

// --- income totals: finance_summary counts completed only
const fs_ = (await db.query(`select public.finance_summary('${A}','2026-11-01T00:00:00Z','2027-01-01T00:00:00Z','2026-11-01','2026-12-31') r`)).rows[0].r;
console.log("  finance_summary income_breakdown:", JSON.stringify(fs_.income_breakdown));
check(fs_.income_breakdown.length === 1 && fs_.income_breakdown[0].transaction_type === "pt", "refunded payments not in income (only the pt sale left)");

// --- privileges
const priv = await db.query(`select f, r, has_function_privilege(r, f, 'execute') can from unnest(array['public.payment_edit(uuid,uuid,uuid,numeric,numeric,text,text,date,numeric,numeric,text)','public.payment_refund(uuid,uuid,uuid,numeric,numeric,text)','public._payment_lock_due(uuid,uuid,numeric)']) f, unnest(array['anon','authenticated','service_role']) r`);
check(priv.rows.every(x => x.can === (x.r === "service_role")), "only service_role can execute", JSON.stringify(priv.rows));
console.log(fails ? `${fails} FAILED` : "all passed"); process.exit(fails ? 1 : 0);
