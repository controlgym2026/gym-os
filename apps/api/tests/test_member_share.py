"""Share profile (GET /members/{id}/share-card): allow-list, formatting,
amount paid, tenant isolation, 402, logging and the rate limit."""

from datetime import datetime, timedelta, timezone
from decimal import Decimal
from io import BytesIO

import pytest
from fastapi.testclient import TestClient
from PIL import Image

import auth
import member_share as ms
from auth import get_current_staff
from fake_client import FakeClient
from main import app

TENANT = "11111111-1111-1111-1111-111111111111"
OTHER_TENANT = "22222222-2222-2222-2222-222222222222"
STAFF = {"id": "staff-1", "tenant_id": TENANT, "role": "front_desk"}
MEMBER = "m-1"
SUB_OLD, SUB_NEW = "s-old", "s-new"


def _jpeg(w=1600, h=2000) -> bytes:
    out = BytesIO()
    Image.new("RGB", (w, h), (200, 50, 50)).save(out, format="JPEG")
    return out.getvalue()


class _Bucket:
    def __init__(self, store):
        self.store = store

    def create_signed_url(self, path, seconds):
        if path not in self.store:
            raise RuntimeError("Object not found")
        return {"signedURL": f"https://storage.example/{path}?token=t&ttl={seconds}"}

    def download(self, path):
        if path not in self.store:
            raise RuntimeError("Object not found")
        return self.store[path]


class _Storage:
    def __init__(self):
        self.objects: dict[str, bytes] = {}

    def from_(self, bucket):
        assert bucket == "member-media"
        return _Bucket(self.objects)


def _seed(fake: FakeClient):
    fake.seed("member", [
        {"id": MEMBER, "tenant_id": TENANT, "name": "Ravi Kumar", "phone": "9876543210", "email": "ravi@example.com",
         "photo_url": f"{TENANT}/members/{MEMBER}/photo.jpg", "biometric_ref": "42", "member_number": 7,
         "created_at": "2026-01-01T00:00:00+00:00", "deleted_at": None},
        {"id": "m-other", "tenant_id": OTHER_TENANT, "name": "Other Gym Member", "phone": "9000000000",
         "photo_url": None, "created_at": "2026-01-01T00:00:00+00:00", "deleted_at": None},
        {"id": "m-nosub", "tenant_id": TENANT, "name": "No Plan", "phone": None, "photo_url": None,
         "created_at": "2026-01-01T00:00:00+00:00", "deleted_at": None},
    ])
    fake.seed("membership_plan", [
        {"id": "p-old", "tenant_id": TENANT, "name": "Monthly", "price": 1500},
        {"id": "p-new", "tenant_id": TENANT, "name": "Quarterly", "price": 10000},
    ])
    fake.seed("subscription", [
        {"id": SUB_OLD, "tenant_id": TENANT, "member_id": MEMBER, "plan_id": "p-old", "status": "EXPIRED",
         "start_date": "2026-06-01", "end_date": "2026-07-01", "due_amount": 0, "created_at": "2026-06-01T10:00:00+00:00"},
        {"id": SUB_NEW, "tenant_id": TENANT, "member_id": MEMBER, "plan_id": "p-new", "status": "ACTIVE",
         "start_date": "2026-07-01", "end_date": "2026-10-01", "due_amount": 0, "created_at": "2026-07-01T10:00:00+00:00"},
    ])
    fake.seed("payment", [
        # instalments on the current subscription: 4,000 + 5,000 = 9,000 (discount of 1,000 was taken off at entry)
        {"id": "pay-1", "tenant_id": TENANT, "subscription_id": SUB_NEW, "amount": 4000, "discount_amount": 1000, "status": "completed"},
        {"id": "pay-2", "tenant_id": TENANT, "subscription_id": SUB_NEW, "amount": 5000, "discount_amount": 0, "status": "completed"},
        {"id": "pay-3", "tenant_id": TENANT, "subscription_id": SUB_NEW, "amount": 700, "status": "failed"},
        {"id": "pay-4", "tenant_id": TENANT, "subscription_id": SUB_NEW, "amount": 800, "status": "refunded"},
        {"id": "pay-5", "tenant_id": TENANT, "subscription_id": SUB_NEW, "amount": 900, "status": "pending"},
        {"id": "pay-6", "tenant_id": TENANT, "subscription_id": SUB_OLD, "amount": 1500, "status": "completed"},
    ])


@pytest.fixture
def env(monkeypatch):
    fake = FakeClient()
    fake.storage = _Storage()
    fake.storage.objects[f"{TENANT}/members/{MEMBER}/photo.jpg"] = _jpeg()
    _seed(fake)
    monkeypatch.setattr(ms, "get_admin_client", lambda: fake)
    app.dependency_overrides[get_current_staff] = lambda: STAFF
    yield TestClient(app), fake
    app.dependency_overrides.clear()


# --- pure formatting -----------------------------------------------------------


class TestPhone:
    @pytest.mark.parametrize("raw", ["9876543210", "98765 43210", "098765-43210", "+91 98765 43210", "919876543210"])
    def test_indian_mobile_gets_plus_91(self, raw):
        assert ms.format_phone(raw) == "+91 98765 43210"

    @pytest.mark.parametrize("raw", ["+44 20 7946 0958", "0124-4567890", "12345", "1234567890"])
    def test_other_numbers_are_left_as_typed(self, raw):
        assert ms.format_phone(raw) == raw

    @pytest.mark.parametrize("raw", [None, "", "   "])
    def test_missing_number_is_a_dash(self, raw):
        assert ms.format_phone(raw) == "-"


class TestDatesAndMoney:
    def test_dates_are_dd_mm_yyyy(self):
        assert ms.format_date("2026-07-01") == "01-07-2026"
        assert ms.format_date("2026-10-01T00:00:00+00:00") == "01-10-2026"
        assert ms.format_date(None) == "-"

    @pytest.mark.parametrize("amount, text", [
        ("0", "₹0"), ("999", "₹999"), ("9000", "₹9,000"), ("125000", "₹1,25,000"),
        ("10000000", "₹1,00,00,000"), ("9000.5", "₹9,000.50"), ("9000.005", "₹9,000.01"),
    ])
    def test_rupees_use_indian_grouping(self, amount, text):
        assert ms.format_rupees(Decimal(amount)) == text


class TestAmountPaid:
    PAYMENTS = [
        {"subscription_id": "s", "amount": 4000, "status": "completed"},
        {"subscription_id": "s", "amount": "5000.50", "status": "completed"},
        {"subscription_id": "s", "amount": 700, "status": "failed"},
        {"subscription_id": "s", "amount": 800, "status": "refunded"},
        {"subscription_id": "s", "amount": 900, "status": "pending"},
        {"subscription_id": "other", "amount": 1500, "status": "completed"},
    ]

    def test_only_completed_payments_on_that_subscription(self):
        assert ms.amount_paid(self.PAYMENTS, "s") == Decimal("9000.50")

    def test_no_payments_is_zero(self):
        assert ms.amount_paid([], "s") == 0


class TestBuildShareCard:
    MEMBER_ROW = {"name": "  Ravi Kumar ", "phone": "9876543210", "email": "x@y.z", "photo_url": "p.jpg"}

    def test_only_allow_listed_keys(self):
        card = ms.build_share_card(self.MEMBER_ROW, None, None, [], None)
        assert tuple(card) == ms.SHARE_CARD_KEYS

    def test_no_subscription(self):
        card = ms.build_share_card(self.MEMBER_ROW, None, None, [], None)
        assert card["plan"] == "No active plan"
        assert card["amount_paid"] == card["valid_from"] == card["valid_to"] == "-"
        assert card["name"] == "Ravi Kumar" and card["photo_url"] is None

    def test_expired_subscription_keeps_plan_and_dates(self):
        sub = {"id": "s", "start_date": "2026-01-01", "end_date": "2026-02-01", "status": "EXPIRED"}
        card = ms.build_share_card(self.MEMBER_ROW, sub, "Monthly", [{"subscription_id": "s", "amount": 1500, "status": "completed"}], None)
        assert (card["plan"], card["amount_paid"], card["valid_from"], card["valid_to"]) == ("Monthly", "₹1,500", "01-01-2026", "01-02-2026")

    def test_session_plan_without_end_date(self):
        sub = {"id": "s", "start_date": "2026-01-01", "end_date": None}
        assert ms.build_share_card(self.MEMBER_ROW, sub, "10 sessions", [], None)["valid_to"] == "-"

    @pytest.mark.parametrize("name", ["राजेश कुमार शर्मा", "Ananthapadmanabhan Venkatasubramanian Iyer"])
    def test_long_and_hindi_names_pass_through_unchanged(self, name):
        assert ms.build_share_card({**self.MEMBER_ROW, "name": name}, None, None, [], None)["name"] == name

    def test_current_subscription_is_the_newest(self):
        subs = [{"id": "a", "created_at": "2026-01-01"}, {"id": "c", "created_at": "2026-03-01"}, {"id": "b", "created_at": "2026-02-01"}]
        assert ms.current_subscription(subs)["id"] == "c"
        assert ms.current_subscription([]) is None


# --- route -----------------------------------------------------------------------


def test_response_contains_only_the_six_fields(env):
    client, _ = env
    r = client.get(f"/members/{MEMBER}/share-card")
    assert r.status_code == 200
    body = r.json()
    assert set(body) == set(ms.SHARE_CARD_KEYS)
    for leaked in ("email", "id", "tenant_id", "biometric_ref", "member_number", "due_amount", "status", "photo_path"):
        assert leaked not in body
    assert r.headers["cache-control"] == "no-store"


def test_card_values(env):
    client, _ = env
    body = client.get(f"/members/{MEMBER}/share-card").json()
    assert body["name"] == "Ravi Kumar"
    assert body["number"] == "+91 98765 43210"
    assert body["plan"] == "Quarterly"  # newest subscription, not the old Monthly one
    assert body["amount_paid"] == "₹9,000"  # failed/refunded/pending and the old subscription's payment excluded
    assert (body["valid_from"], body["valid_to"]) == ("01-07-2026", "01-10-2026")
    assert body["photo_url"].startswith("https://storage.example/") and "ttl=300" in body["photo_url"]


def test_member_without_subscription_or_photo(env):
    client, _ = env
    body = client.get("/members/m-nosub/share-card").json()
    assert body == {"name": "No Plan", "number": "-", "photo_url": None, "plan": "No active plan",
                    "amount_paid": "-", "valid_from": "-", "valid_to": "-"}


def test_missing_storage_object_gives_no_photo(env):
    client, fake = env
    fake.storage.objects.clear()
    assert client.get(f"/members/{MEMBER}/share-card").json()["photo_url"] is None


def test_other_tenants_member_is_404_and_not_logged(env):
    client, fake = env
    assert client.get("/members/m-other/share-card").status_code == 404
    assert client.get("/members/m-other/share-card/photo").status_code == 404
    assert fake.tables.get("member_share_log", []) == []


def test_deleted_member_is_404(env):
    client, fake = env
    fake.tables["member"][0]["deleted_at"] = "2026-11-01T00:00:00+00:00"
    assert client.get(f"/members/{MEMBER}/share-card").status_code == 404


def test_each_call_logs_card_prepared(env):
    client, fake = env
    client.get(f"/members/{MEMBER}/share-card")
    client.get("/members/m-nosub/share-card")
    log = fake.tables["member_share_log"]
    assert [(r["tenant_id"], r["member_id"], r["staff_id"], r["channel"]) for r in log] == [
        (TENANT, MEMBER, "staff-1", "whatsapp"), (TENANT, "m-nosub", "staff-1", "whatsapp"),
    ]


@pytest.mark.parametrize("role", ["owner", "manager", "trainer", "front_desk"])
def test_every_staff_role_can_share(env, role):
    client, _ = env
    app.dependency_overrides[get_current_staff] = lambda: {**STAFF, "role": role}
    assert client.get(f"/members/{MEMBER}/share-card").status_code == 200


def test_rate_limit_per_staff_user(env):
    client, fake = env
    now = datetime.now(timezone.utc)
    fake.seed("member_share_log", [
        {"tenant_id": TENANT, "member_id": MEMBER, "staff_id": "staff-1", "channel": "whatsapp",
         "created_at": (now - timedelta(minutes=50) + timedelta(seconds=i)).isoformat()}
        for i in range(ms.SHARE_RATE_LIMIT)
    ] + [
        # older than an hour: doesn't count
        {"tenant_id": TENANT, "member_id": MEMBER, "staff_id": "staff-1", "channel": "whatsapp",
         "created_at": (now - timedelta(hours=2)).isoformat()},
    ])
    r = client.get(f"/members/{MEMBER}/share-card")
    assert r.status_code == 429
    assert 500 < int(r.headers["retry-after"]) <= 600
    assert "Share limit reached" in r.json()["detail"]
    # another staff user isn't affected
    app.dependency_overrides[get_current_staff] = lambda: {**STAFF, "id": "staff-2"}
    assert client.get(f"/members/{MEMBER}/share-card").status_code == 200


def test_suspended_tenant_gets_402_through_the_real_dependency(env, monkeypatch):
    client, fake = env
    app.dependency_overrides.clear()

    class _User:
        id = "user-1"

    app.dependency_overrides[auth.get_current_user] = lambda: _User()
    monkeypatch.setattr(auth, "get_staff_row", lambda _uid: {**STAFF, "tenant": {"billing_status": "suspended"}})
    assert client.get(f"/members/{MEMBER}/share-card").status_code == 402
    assert client.get(f"/members/{MEMBER}/share-card/photo").status_code == 402
    assert fake.tables.get("member_share_log", []) == []
    monkeypatch.setattr(auth, "get_staff_row", lambda _uid: {**STAFF, "tenant": {"billing_status": "active"}})
    assert client.get(f"/members/{MEMBER}/share-card").status_code == 200


def test_photo_proxy_serves_a_downscaled_jpeg(env):
    client, _ = env
    r = client.get(f"/members/{MEMBER}/share-card/photo")
    assert r.status_code == 200 and r.headers["content-type"] == "image/jpeg"
    img = Image.open(BytesIO(r.content))
    assert max(img.size) == ms.PHOTO_MAX_SIDE and img.size == (720, 900)


def test_photo_proxy_404s_without_a_photo(env):
    client, fake = env
    assert client.get("/members/m-nosub/share-card/photo").status_code == 404
    fake.storage.objects.clear()
    assert client.get(f"/members/{MEMBER}/share-card/photo").status_code == 404
