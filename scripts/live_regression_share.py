"""Live regression suite: Share profile (GET /members/{id}/share-card).

Runs against a REAL API and Supabase project using only throwaway data it
creates, and deletes all of it at the end (also on failure):

  * QA-SHARE-A-<run>: owner, trainer, front_desk and a rate-limit user;
    members with a photo (a real JPEG uploaded to member-media), with no
    plan, with a long Hindi name, with an expired plan.
      - response has only the six allow-listed keys, with the right values
        (amount paid = completed payments on the current subscription)
      - the signed photo URL is fetchable cross-origin from the production
        site's origin (so it can go on a canvas without tainting it); the
        API photo proxy works too
      - every staff role may share; each call writes one member_share_log row
      - member_share_log RLS: the anon key sees nothing, staff see only their
        own tenant's rows and cannot insert
      - rate limit: the 61st card in an hour gets 429 with Retry-After
  * QA-SHARE-B-<run>: cross-tenant isolation (404, nothing logged) and the
    suspended-tenant 402.

It never reads or writes a tenant it did not create (deletes go by the ids
it created, and tenant names are checked first).

Usage (repo root, API venv):
  python scripts/live_regression_share.py --api https://gym-os-api-mlp9.onrender.com
Env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY (from
apps/api/.env or --env if not already set).
"""

import argparse
import io
import os
import secrets
import sys
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

import httpx
from dotenv import load_dotenv
from PIL import Image
from supabase import create_client

ROOT = Path(__file__).resolve().parents[1]
RUN = datetime.now(timezone.utc).strftime("%Y%m%d%H%M%S") + "-" + secrets.token_hex(2)
PREFIX = "QA-SHARE-"
PASSWORD = secrets.token_urlsafe(18) + "aA1!"
SITE_ORIGIN = "https://gym-os-lilac.vercel.app"
ALLOWED_KEYS = {"name", "number", "photo_url", "plan", "amount_paid", "valid_from", "valid_to"}
RATE_LIMIT = 60
HINDI_NAME = "श्रीमती राजलक्ष्मी वेंकटसुब्रमण्यम चतुर्वेदी"

results: list[tuple[bool, str]] = []


def check(ok: bool, label: str) -> bool:
    results.append((ok, label))
    print(f"  {'PASS' if ok else 'FAIL'}  {label}")
    return ok


def ddmmyyyy(d: date) -> str:
    return d.strftime("%d-%m-%Y")


class Live:
    def __init__(self, api: str):
        self.api = api.rstrip("/")
        self.url = os.environ["SUPABASE_URL"].strip()
        self.anon = os.environ["SUPABASE_ANON_KEY"].strip()
        self.db = create_client(self.url, os.environ["SUPABASE_SERVICE_ROLE_KEY"].strip())
        self.http = httpx.Client(timeout=120)
        self.tenants: list[str] = []
        self.users: list[str] = []
        self.objects: list[str] = []

    def tenant(self, label: str) -> str:
        name = f"{PREFIX}{label}-{RUN}"
        tid = self.db.table("tenant").insert({"name": name, "billing_status": "active"}).execute().data[0]["id"]
        self.tenants.append(tid)
        return tid

    def staff(self, tenant_id: str, role: str) -> tuple[str, str]:
        email = f"qa-share-{RUN}-{role}-{secrets.token_hex(2)}@example.com"
        user = self.db.auth.admin.create_user({"email": email, "password": PASSWORD, "email_confirm": True}).user
        self.users.append(user.id)
        self.db.table("staff").insert({"id": user.id, "tenant_id": tenant_id, "role": role}).execute()
        sess = create_client(self.url, self.anon).auth.sign_in_with_password({"email": email, "password": PASSWORD}).session
        return user.id, sess.access_token

    def one(self, table: str, row: dict) -> dict:
        return self.db.table(table).insert(row).execute().data[0]

    def upload_photo(self, tenant_id: str, member_id: str) -> str:
        path = f"{tenant_id}/members/{member_id}/photo.jpg"
        buf = io.BytesIO()
        Image.new("RGB", (1200, 1600), (90, 120, 160)).save(buf, format="JPEG", quality=90)
        self.db.storage.from_("member-media").upload(path, buf.getvalue(), {"content-type": "image/jpeg"})
        self.objects.append(path)
        return path

    def card(self, token: str, member_id: str, suffix: str = "") -> httpx.Response:
        return self.http.get(f"{self.api}/members/{member_id}/share-card{suffix}", headers={"Authorization": f"Bearer {token}"})

    def log_rows(self, tenant_id: str) -> list[dict]:
        return self.db.table("member_share_log").select("*").eq("tenant_id", tenant_id).execute().data or []

    def rest(self, table: str, token: str | None, method: str = "GET", json=None) -> httpx.Response:
        headers = {"apikey": self.anon, "Authorization": f"Bearer {token or self.anon}", "Content-Type": "application/json"}
        return self.http.request(method, f"{self.url}/rest/v1/{table}", headers=headers, json=json,
                                 params={"select": "*"} if method == "GET" else None)

    def cleanup(self):
        print("\nCleanup:")
        if self.objects:
            try:
                self.db.storage.from_("member-media").remove(self.objects)
            except Exception as exc:  # noqa: BLE001
                print(f"  could not remove storage objects: {exc}")
        for tid in self.tenants:
            row = self.db.table("tenant").select("id,name").eq("id", tid).execute().data
            if row and not row[0]["name"].startswith(PREFIX):
                print(f"  REFUSING to delete non-QA tenant {tid}")
                continue
            for table in ("member_share_log", "payment", "subscription", "member", "membership_plan", "staff"):
                self.db.table(table).delete().eq("tenant_id", tid).execute()
            self.db.table("tenant").delete().eq("id", tid).execute()
        for uid in self.users:
            try:
                self.db.auth.admin.delete_user(uid)
            except Exception as exc:  # noqa: BLE001
                print(f"  could not delete auth user {uid}: {exc}")
        ids = self.tenants or ["00000000-0000-0000-0000-000000000000"]
        left_t = self.db.table("tenant").select("id").in_("id", ids).execute().data
        left_m = self.db.table("member").select("id").in_("tenant_id", ids).limit(1).execute().data
        left_l = self.db.table("member_share_log").select("id").in_("tenant_id", ids).limit(1).execute().data
        left_qa = self.db.table("tenant").select("id").like("name", f"{PREFIX}%").execute().data
        left_o = []
        for path in self.objects:
            folder, name = path.rsplit("/", 1)
            if any(o.get("name") == name for o in (self.db.storage.from_("member-media").list(folder) or [])):
                left_o.append(path)
        print(f"  tenants left: {len(left_t)}, members left: {len(left_m)}, share logs left: {len(left_l)}, "
              f"QA-SHARE tenants anywhere: {len(left_qa)}, storage objects left: {len(left_o)}, auth users deleted: {len(self.users)}")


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
        _, tok_trainer = live.staff(a, "trainer")
        _, tok_desk = live.staff(a, "front_desk")
        uid_rl, tok_rl = live.staff(a, "manager")
        b = live.tenant("B")
        _, tok_b = live.staff(b, "owner")

        plan_q = live.one("membership_plan", {"tenant_id": a, "name": "Quarterly", "price": 10000, "duration_days": 90})
        plan_m = live.one("membership_plan", {"tenant_id": a, "name": "Monthly", "price": 1500, "duration_days": 30})
        ravi = live.one("member", {"tenant_id": a, "name": "QA Ravi Kumar", "phone": "9876543210", "email": "ravi@qa.example.com"})
        live.db.table("member").update({"photo_url": live.upload_photo(a, ravi["id"])}).eq("id", ravi["id"]).execute()
        start, end = today - timedelta(days=20), today + timedelta(days=70)
        old = live.one("subscription", {"tenant_id": a, "member_id": ravi["id"], "plan_id": plan_m["id"], "status": "EXPIRED",
                                        "start_date": (start - timedelta(days=30)).isoformat(), "end_date": start.isoformat()})
        cur = live.one("subscription", {"tenant_id": a, "member_id": ravi["id"], "plan_id": plan_q["id"], "status": "ACTIVE",
                                        "start_date": start.isoformat(), "end_date": end.isoformat(), "due_amount": 0})
        for sub, amount, st, disc in ((cur, 4000, "completed", 1000), (cur, 5000, "completed", 0), (cur, 700, "failed", 0),
                                      (cur, 800, "refunded", 0), (cur, 900, "pending", 0), (old, 1500, "completed", 0)):
            live.one("payment", {"tenant_id": a, "member_id": ravi["id"], "subscription_id": sub["id"], "amount": amount,
                                 "status": st, "method": "cash", "transaction_type": "renewal", "discount_amount": disc})
        noplan = live.one("member", {"tenant_id": a, "name": "QA No Plan", "phone": None})
        hindi = live.one("member", {"tenant_id": a, "name": HINDI_NAME, "phone": "09123456789"})
        exp_start, exp_end = today - timedelta(days=100), today - timedelta(days=10)
        live.one("subscription", {"tenant_id": a, "member_id": hindi["id"], "plan_id": plan_m["id"], "status": "EXPIRED",
                                  "start_date": exp_start.isoformat(), "end_date": exp_end.isoformat()})
        other = live.one("member", {"tenant_id": b, "name": "QA Other Gym", "phone": "9000000001"})
        print("  2 tenants, 5 staff, 4 members, 1 photo seeded")

        print("\nCard contents:")
        r = live.card(tok_owner, ravi["id"])
        body = r.json() if r.status_code == 200 else {}
        check(r.status_code == 200, f"owner gets the card (HTTP {r.status_code})")
        check(set(body) == ALLOWED_KEYS, f"only the allow-listed keys ({sorted(body)})")
        check(body.get("name") == "QA Ravi Kumar" and body.get("number") == "+91 98765 43210", f"name / number ({body.get('name')}, {body.get('number')})")
        check(body.get("plan") == "Quarterly", f"plan is the current subscription's ({body.get('plan')})")
        check(body.get("amount_paid") == "₹9,000", f"amount paid = completed payments on current subscription ({body.get('amount_paid')})")
        check((body.get("valid_from"), body.get("valid_to")) == (ddmmyyyy(start), ddmmyyyy(end)), f"dates DD-MM-YYYY ({body.get('valid_from')} to {body.get('valid_to')})")
        check(r.headers.get("cache-control") == "no-store", "Cache-Control: no-store")

        print("\nPhoto:")
        purl = body.get("photo_url") or ""
        check(purl.startswith(live.url) and "token=" in purl, "photo is a signed Storage URL")
        pr = live.http.get(purl, headers={"Origin": SITE_ORIGIN}) if purl else None
        acao = pr.headers.get("access-control-allow-origin") if pr is not None else None
        check(pr is not None and pr.status_code == 200 and pr.headers.get("content-type", "").startswith("image/"), "signed URL serves the image")
        check(acao in ("*", SITE_ORIGIN), f"signed URL allows cross-origin reads from {SITE_ORIGIN} (ACAO={acao}) -> canvas not tainted")
        pp = live.card(tok_desk, ravi["id"], "/photo")
        check(pp.status_code == 200 and pp.headers.get("content-type") == "image/jpeg", f"API photo proxy works (HTTP {pp.status_code})")
        if pp.status_code == 200:
            check(max(Image.open(io.BytesIO(pp.content)).size) == 900, "proxy photo downscaled to 900px")

        print("\nOther members:")
        r = live.card(tok_desk, noplan["id"]).json()
        check(r == {"name": "QA No Plan", "number": "-", "photo_url": None, "plan": "No active plan", "amount_paid": "-",
                    "valid_from": "-", "valid_to": "-"}, f"no plan / no photo / no number ({r})")
        r = live.card(tok_trainer, hindi["id"]).json()
        check(r.get("name") == HINDI_NAME, "long Hindi name returned intact")
        check(r.get("number") == "+91 91234 56789", f"0-prefixed number gets +91 ({r.get('number')})")
        check((r.get("plan"), r.get("amount_paid"), r.get("valid_from"), r.get("valid_to")) == ("Monthly", "₹0", ddmmyyyy(exp_start), ddmmyyyy(exp_end)),
              f"expired subscription keeps its plan and dates ({r.get('plan')}, {r.get('valid_from')} to {r.get('valid_to')})")
        check(live.card(tok_desk, noplan["id"], "/photo").status_code == 404, "photo proxy 404s without a photo")

        print("\nLogging:")
        logs = live.log_rows(a)
        check(len(logs) == 3, f"one log row per card prepared (3 cards, photo fetches not logged; {len(logs)} rows)")
        check(all(l["channel"] == "whatsapp" for l in logs), "channel = whatsapp")
        check(any(l["staff_id"] == uid_owner and l["member_id"] == ravi["id"] for l in logs), "row records tenant, member and staff")

        print("\nTenant isolation:")
        check(live.card(tok_b, ravi["id"]).status_code == 404, "other tenant's staff -> 404 for the card")
        check(live.card(tok_b, ravi["id"], "/photo").status_code == 404, "other tenant's staff -> 404 for the photo")
        check(live.card(tok_owner, other["id"]).status_code == 404, "and the reverse direction -> 404")
        check(len(live.log_rows(a)) == 3 and live.log_rows(b) == [], "failed cross-tenant calls are not logged")

        print("\nmember_share_log RLS:")
        ra = live.rest("member_share_log", None)
        check(ra.status_code in (200, 401) and (ra.status_code == 401 or ra.json() == []), f"anon key reads nothing (HTTP {ra.status_code}, {ra.text[:60]})")
        ro = live.rest("member_share_log", tok_owner)
        check(ro.status_code == 200 and len(ro.json()) == 3 and {x["tenant_id"] for x in ro.json()} == {a}, "staff see only their own tenant's rows")
        rb = live.rest("member_share_log", tok_b)
        check(rb.status_code == 200 and rb.json() == [], "other tenant's staff see none of them")
        ri = live.rest("member_share_log", tok_owner, "POST", {"tenant_id": a, "member_id": ravi["id"], "channel": "whatsapp"})
        check(ri.status_code in (401, 403), f"staff cannot insert log rows directly (HTTP {ri.status_code})")

        print("\nRate limit:")
        now = datetime.now(timezone.utc)
        live.db.table("member_share_log").insert([
            {"tenant_id": a, "member_id": ravi["id"], "staff_id": uid_rl, "channel": "whatsapp",
             "created_at": (now - timedelta(minutes=30)).isoformat()} for _ in range(RATE_LIMIT - 1)
        ]).execute()
        check(live.card(tok_rl, noplan["id"]).status_code == 200, f"card {RATE_LIMIT} in the hour -> 200")
        r = live.card(tok_rl, noplan["id"])
        check(r.status_code == 429 and int(r.headers.get("retry-after", 0)) > 0, f"card {RATE_LIMIT + 1} -> 429 (Retry-After {r.headers.get('retry-after')})")
        check(live.card(tok_desk, noplan["id"]).status_code == 200, "another staff user is unaffected")

        print("\nSuspended tenant:")
        live.db.table("tenant").update({"billing_status": "suspended"}).eq("id", b).execute()
        check(live.card(tok_b, other["id"]).status_code == 402, "suspended tenant -> 402")
        check(live.card(tok_b, other["id"], "/photo").status_code == 402, "suspended tenant photo -> 402")
        check(live.log_rows(b) == [], "nothing logged while suspended")
        live.db.table("tenant").update({"billing_status": "active"}).eq("id", b).execute()
        check(live.card(tok_b, other["id"]).status_code == 200, "reactivated -> 200")
    finally:
        live.cleanup()

    failed = [l for ok, l in results if not ok]
    print(f"\n{len(results) - len(failed)}/{len(results)} passed")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
