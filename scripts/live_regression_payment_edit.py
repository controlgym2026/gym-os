"""Live regression for editing and refunding payments (PATCH /payments/{id},
POST /payments/{id}/refund, GET /payments/{id}).

Creates throwaway tenants against the real Supabase project and a running API:
  * QA-PAYEDIT-A-<run>: owner, manager, trainer, front_desk; one member with
    a membership (renewal typo 9000 for 900, discount 100), a PT sale and a
    due payment;
  * QA-PAYEDIT-B-<run>: another gym's owner (cross-tenant 404/403).
Checks roles, the confirmed due, the stale-dialog guard, the audit log,
refunded payments leaving the dashboard income, RLS on the audit log, and that
anon/authenticated cannot call the functions directly. Then deletes
everything it created and prints what is left.

It never reads or writes a tenant it did not create (deletes go by the ids
it created, and tenant names are checked first).

Usage (repo root, API venv):
  python scripts/live_regression_payment_edit.py --api http://127.0.0.1:8000 --env apps/api/.env
Env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY.
Set PYTHONIOENCODING=utf-8 when redirecting output on Windows (₹ in messages).
"""

import argparse
import os
import secrets
import sys
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

import httpx
from dotenv import load_dotenv
from supabase import create_client

ROOT = Path(__file__).resolve().parents[1]
RUN = datetime.now(timezone.utc).strftime("%Y%m%d%H%M%S") + "-" + secrets.token_hex(2)
PREFIX = "QA-PAYEDIT-"
PASSWORD = secrets.token_urlsafe(18) + "aA1!"

results: list[tuple[bool, str]] = []


def check(ok: bool, label: str) -> bool:
    results.append((ok, label))
    print(f"  {'PASS' if ok else 'FAIL'}  {label}")
    return ok


class Live:
    def __init__(self, api: str):
        self.api = api.rstrip("/")
        self.url = os.environ["SUPABASE_URL"].strip()
        self.anon = os.environ["SUPABASE_ANON_KEY"].strip()
        self.db = create_client(self.url, os.environ["SUPABASE_SERVICE_ROLE_KEY"].strip())
        self.http = httpx.Client(timeout=120)
        self.tenants: list[str] = []
        self.users: list[str] = []

    def tenant(self, label: str) -> str:
        name = f"{PREFIX}{label}-{RUN}"
        tid = self.db.table("tenant").insert({"name": name, "billing_status": "active"}).execute().data[0]["id"]
        self.tenants.append(tid)
        return tid

    def staff(self, tenant_id: str, role: str) -> tuple[str, str]:
        email = f"qa-payedit-{RUN}-{role}-{secrets.token_hex(2)}@example.com"
        user = self.db.auth.admin.create_user({"email": email, "password": PASSWORD, "email_confirm": True}).user
        self.users.append(user.id)
        self.db.table("staff").insert({"id": user.id, "tenant_id": tenant_id, "role": role}).execute()
        sess = create_client(self.url, self.anon).auth.sign_in_with_password({"email": email, "password": PASSWORD}).session
        return user.id, sess.access_token

    def one(self, table: str, row: dict) -> dict:
        return self.db.table(table).insert(row).execute().data[0]

    def call(self, method: str, path: str, token: str, json=None) -> httpx.Response:
        return self.http.request(method, f"{self.api}{path}", headers={"Authorization": f"Bearer {token}"}, json=json)

    def due(self, sub_id: str) -> float:
        return float(self.db.table("subscription").select("due_amount").eq("id", sub_id).execute().data[0]["due_amount"])

    def payment(self, pid: str) -> dict:
        return self.db.table("payment").select("*").eq("id", pid).execute().data[0]

    def audit(self, pid: str) -> list[dict]:
        return self.db.table("payment_audit_log").select("*").eq("payment_id", pid).order("created_at").execute().data or []

    def cleanup(self):
        print("\nCleanup:")
        for tid in self.tenants:
            row = self.db.table("tenant").select("id,name").eq("id", tid).execute().data
            if row and not row[0]["name"].startswith(PREFIX):
                print(f"  REFUSING to delete non-QA tenant {tid}")
                continue
            for table in ("payment_audit_log", "payment", "subscription", "member", "membership_plan", "staff"):
                self.db.table(table).delete().eq("tenant_id", tid).execute()
            self.db.table("tenant").delete().eq("id", tid).execute()
        for uid in self.users:
            try:
                self.db.auth.admin.delete_user(uid)
            except Exception as exc:  # noqa: BLE001
                print(f"  could not delete auth user {uid}: {exc}")
        ids = self.tenants or ["00000000-0000-0000-0000-000000000000"]
        left_t = self.db.table("tenant").select("id").in_("id", ids).execute().data
        left_p = self.db.table("payment").select("id").in_("tenant_id", ids).limit(1).execute().data
        left_a = self.db.table("payment_audit_log").select("id").in_("tenant_id", ids).limit(1).execute().data
        left_qa = self.db.table("tenant").select("id").like("name", f"{PREFIX}%").execute().data
        print(f"  tenants left: {len(left_t)}, payments left: {len(left_p)}, audit rows left: {len(left_a)}, "
              f"QA-PAYEDIT tenants anywhere: {len(left_qa)}, auth users deleted: {len(self.users)}")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--api", required=True)
    ap.add_argument("--env", default=str(ROOT / "apps/api/.env"))
    args = ap.parse_args()
    load_dotenv(args.env)

    live = Live(args.api)
    print(f"Run {RUN} against {live.api}")
    today = date.today()
    try:
        print("\nSetup:")
        a = live.tenant("A")
        uid_owner, tok_owner = live.staff(a, "owner")
        _, tok_mgr = live.staff(a, "manager")
        _, tok_trainer = live.staff(a, "trainer")
        _, tok_desk = live.staff(a, "front_desk")
        b = live.tenant("B")
        _, tok_b = live.staff(b, "owner")

        plan = live.one("membership_plan", {"tenant_id": a, "name": "Monthly", "price": 1000, "duration_days": 30})
        m = live.one("member", {"tenant_id": a, "name": "QA Pay Member", "phone": "9876500001"})
        sub = live.one("subscription", {"tenant_id": a, "member_id": m["id"], "plan_id": plan["id"], "status": "ACTIVE",
                                        "start_date": today.isoformat(),
                                        "end_date": (today + timedelta(days=30)).isoformat(), "due_amount": 0})
        # the typo: ₹9000 typed for ₹900 (discount 100), due floored to 0
        p1 = live.one("payment", {"tenant_id": a, "member_id": m["id"], "subscription_id": sub["id"], "amount": 9000,
                                  "discount_amount": 100, "status": "completed", "method": "cash",
                                  "transaction_type": "admission"})
        pt = live.one("payment", {"tenant_id": a, "member_id": m["id"], "subscription_id": None, "amount": 500,
                                  "discount_amount": 0, "status": "completed", "method": "upi", "transaction_type": "pt",
                                  "gateway_ref": f"QA-REF-{RUN}"})
        print("  2 tenants, 5 staff, 1 member, 1 membership, 2 payments seeded")

        print("\nRoles:")
        body = {"amount": 900, "discount_amount": 100, "method": "cash", "due_seen": 0, "due_after": 0, "reason": "typo"}
        for tok, role in ((tok_trainer, "trainer"), (tok_desk, "front_desk")):
            check(live.call("PATCH", f"/payments/{p1['id']}", tok, body).status_code == 403, f"{role}: edit -> 403")
            check(live.call("POST", f"/payments/{p1['id']}/refund", tok, {"reason": "x"}).status_code == 403, f"{role}: refund -> 403")
            check(live.call("GET", f"/payments/{p1['id']}", tok).status_code == 403, f"{role}: view -> 403")
        check(live.call("PATCH", f"/payments/{p1['id']}", tok_b, body).status_code == 404, "other gym's owner -> 404")
        check(float(live.payment(p1["id"])["amount"]) == 9000 and live.audit(p1["id"]) == [], "nothing changed by refused calls")

        print("\nEdit:")
        d = live.call("GET", f"/payments/{p1['id']}", tok_owner).json()
        check(d["due_amount"] == 0 and d["history"] == [], "dialog data: due 0, no history")
        r = live.call("PATCH", f"/payments/{p1['id']}", tok_owner, body)
        check(r.status_code == 200, f"owner fixes 9000 -> 900, confirms due 0 (HTTP {r.status_code})")
        check(float(live.payment(p1["id"])["amount"]) == 900 and live.due(sub["id"]) == 0, "stored: amount 900, due 0")
        r = live.call("PATCH", f"/payments/{p1['id']}", tok_mgr,
                      {**body, "amount": 600, "method": "upi", "note": "slip 7", "paid_on": (today - timedelta(days=1)).isoformat(),
                       "due_seen": 0, "due_after": 300, "reason": "part payment"})
        p = live.payment(p1["id"])
        check(r.status_code == 200 and float(p["amount"]) == 600 and p["method"] == "upi" and p["gateway_ref"] == "slip 7",
              "manager: 600, upi, note")
        check(live.due(sub["id"]) == 300, "due set to the confirmed 300")
        check(p["created_at"].startswith((today - timedelta(days=1)).isoformat()) and "06:30:00" in p["created_at"],
              f"date moved to yesterday 12:00 IST ({p['created_at']})")
        r = live.call("PATCH", f"/payments/{p1['id']}", tok_owner, {**body, "amount": 500, "due_seen": 0, "due_after": 400})
        check(r.status_code == 409 and "changed to ₹300" in r.json().get("detail", ""), f"stale due refused: {r.json().get('detail')}")
        check(float(live.payment(p1["id"])["amount"]) == 600, "stale call changed nothing")
        r = live.call("PATCH", f"/payments/{p1['id']}", tok_owner,
                      {"amount": 600, "discount_amount": 100, "method": "upi", "note": "slip 7",
                       "paid_on": (today - timedelta(days=1)).isoformat(), "due_seen": 300, "due_after": 300, "reason": "same"})
        check(r.status_code == 400 and r.json()["detail"] == "Nothing changed", "no-op edit -> 400 Nothing changed")
        check(live.call("PATCH", f"/payments/{p1['id']}", tok_owner, {**body, "reason": "  "}).status_code == 400, "blank reason -> 400")
        r = live.call("PATCH", f"/payments/{pt['id']}", tok_owner,
                      {"amount": 450, "discount_amount": 0, "method": "upi", "note": f"QA-REF-{RUN}", "reason": "pt price"})
        check(r.status_code == 200 and r.json()["due_amount"] is None, "PT sale edited (no due)")

        print("\nRefund:")
        r = live.call("POST", f"/payments/{p1['id']}/refund", tok_owner, {"due_seen": 300, "due_after": 900, "reason": "entered twice"})
        check(r.status_code == 200 and live.payment(p1["id"])["status"] == "refunded", "refunded")
        check(live.due(sub["id"]) == 900, "due set to the confirmed 900 (300 + 600 back)")
        check(live.call("POST", f"/payments/{p1['id']}/refund", tok_owner, {"reason": "again"}).status_code == 409, "second refund -> 409")
        check(live.call("PATCH", f"/payments/{p1['id']}", tok_owner, body).status_code == 409, "refunded payment cannot be edited -> 409")
        r = live.call("POST", f"/payments/{pt['id']}/refund", tok_mgr, {"reason": "session cancelled"})
        check(r.status_code == 200, "manager refunds the PT sale")

        print("\nHistory, income, RLS:")
        hist = live.call("GET", f"/payments/{p1['id']}", tok_mgr).json()["history"]
        check([h["action"] for h in hist] == ["refund", "edit", "edit"], f"history newest first: {[h['action'] for h in hist]}")
        check(hist[-1]["old_values"]["amount"] == 9000 and hist[-1]["reason"] == "typo" and hist[-1]["staff_role"] == "owner"
              and hist[-1]["by_you"] is False, "oldest entry: 9000 -> 900 by owner, reason kept")
        check(hist[0]["due_before"] == 300 and hist[0]["due_after"] == 900, "refund entry records due 300 -> 900")
        summ = live.call("GET", "/dashboard/summary?period=this_month", tok_owner).json()
        check(summ["income"] == 0, f"dashboard income excludes refunded payments ({summ['income']})")
        recent = {t["id"]: t for t in summ["recent_transactions"]}
        check(recent.get(p1["id"], {}).get("status") == "refunded", "recent transactions show status refunded")
        txns = live.call("GET", f"/members/{m['id']}/transactions", tok_owner).json()
        check({t["status"] for t in txns} == {"refunded"}, "member history still lists both, as refunded")

        def rest(path: str, token: str, method="GET", json=None):
            return live.http.request(method, f"{live.url}/rest/v1/{path}", json=json,
                                     headers={"apikey": live.anon, "Authorization": f"Bearer {token}", "Content-Type": "application/json"})

        own = rest("payment_audit_log?select=id", tok_owner).json()
        other = rest("payment_audit_log?select=id", tok_b).json()
        check(len(own) == 5 and other == [], f"RLS: gym A staff see their 5 audit rows, gym B sees none ({len(own)}, {len(other)})")
        ins = rest("payment_audit_log", tok_owner, "POST", {"tenant_id": a, "payment_id": p1["id"], "action": "edit",
                                                            "old_values": {}, "new_values": {}, "reason": "forged"})
        check(ins.status_code in (401, 403), f"staff cannot write the audit log directly (HTTP {ins.status_code})")
        for tok, who in ((live.anon, "anon"), (tok_owner, "authenticated owner")):
            rr = rest("rpc/payment_refund", tok, "POST", {"p_tenant_id": a, "p_payment_id": pt["id"], "p_staff_id": uid_owner,
                                                          "p_due_seen": None, "p_due_after": None, "p_reason": "x"})
            check(rr.status_code in (401, 403, 404), f"{who} cannot call payment_refund directly (HTTP {rr.status_code})")

        live.db.table("tenant").update({"billing_status": "suspended"}).eq("id", a).execute()
        check(live.call("GET", f"/payments/{p1['id']}", tok_owner).status_code == 402, "suspended gym -> 402")
        live.db.table("tenant").update({"billing_status": "active"}).eq("id", a).execute()
    finally:
        live.cleanup()

    failed = [label for ok, label in results if not ok]
    print(f"\n{len(results) - len(failed)}/{len(results)} passed")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
