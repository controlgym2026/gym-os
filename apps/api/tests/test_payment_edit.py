"""Edit / refund a payment: roles, validation, what is sent to the database
functions, error mapping, the dialog's GET and the due suggestions.

The SQL itself (due update, audit row, locking, tenant and role checks,
refunded payments leaving income totals) is tested against real Postgres in
scripts/payment_edit_sql/check.mjs.
"""

from types import SimpleNamespace

import pytest
from fake_client import FakeClient
from fastapi.testclient import TestClient
from postgrest.exceptions import APIError

import auth
import payment_edit as pe
from auth import get_current_staff
from main import app

TENANT = "11111111-1111-1111-1111-111111111111"
OTHER = "22222222-2222-2222-2222-222222222222"
OWNER = {"id": "staff-owner", "tenant_id": TENANT, "role": "owner"}
PAY = "p-1"


class _Rpc:
    def __init__(self, outer, name, params):
        self.outer, self.name, self.params = outer, name, params

    def execute(self):
        self.outer.calls.append((self.name, self.params))
        if self.outer.error is not None:
            raise self.outer.error

        return SimpleNamespace(
            data={"payment": {"id": self.params["p_payment_id"]}, "due_amount": 0}
        )


class RpcClient(FakeClient):
    def __init__(self):
        super().__init__()
        self.calls: list = []
        self.error: Exception | None = None

    def rpc(self, name, params):
        return _Rpc(self, name, params)


@pytest.fixture
def env(monkeypatch):
    fake = RpcClient()
    fake.tables["payment"] = [
        {
            "id": PAY,
            "tenant_id": TENANT,
            "subscription_id": "s-1",
            "member_id": "m-1",
            "amount": 900,
            "discount_amount": 100,
            "method": "cash",
            "status": "completed",
            "created_at": "2026-12-01T06:00:00+00:00",
        },
        {
            "id": "p-pt",
            "tenant_id": TENANT,
            "subscription_id": None,
            "member_id": "m-1",
            "amount": 500,
            "discount_amount": 0,
            "method": "upi",
            "status": "completed",
            "created_at": "2026-12-02T06:00:00+00:00",
        },
        {
            "id": "p-other",
            "tenant_id": OTHER,
            "subscription_id": "s-x",
            "member_id": "m-x",
            "amount": 1,
            "discount_amount": 0,
            "method": "cash",
            "status": "completed",
            "created_at": "2026-12-02T06:00:00+00:00",
        },
    ]
    fake.tables["subscription"] = [
        {"id": "s-1", "tenant_id": TENANT, "due_amount": 250},
        {"id": "s-x", "tenant_id": OTHER, "due_amount": 999},
    ]
    fake.tables["payment_audit_log"] = [
        {
            "tenant_id": TENANT,
            "payment_id": PAY,
            "action": "edit",
            "old_values": {"amount": 9000},
            "new_values": {"amount": 900},
            "due_before": 0,
            "due_after": 0,
            "reason": "typo",
            "staff_id": "staff-mgr",
            "created_at": "2026-12-03T00:00:00+00:00",
        },
        {
            "tenant_id": OTHER,
            "payment_id": PAY,
            "action": "edit",
            "old_values": {},
            "new_values": {},
            "due_before": None,
            "due_after": None,
            "reason": "LEAK",
            "staff_id": "x",
            "created_at": "2026-12-04T00:00:00+00:00",
        },
    ]
    fake.tables["staff"] = [{"id": "staff-mgr", "tenant_id": TENANT, "role": "manager"}]
    monkeypatch.setattr(pe, "get_admin_client", lambda: fake)
    app.dependency_overrides[get_current_staff] = lambda: OWNER
    yield TestClient(app), fake
    app.dependency_overrides.clear()


EDIT_BODY = {
    "amount": 600,
    "discount_amount": 100,
    "method": "upi",
    "note": "slip 12",
    "paid_on": "2026-12-05",
    "due_seen": 250,
    "due_after": 550,
    "reason": "  typo  ",
}


# --- roles --------------------------------------------------------------------


@pytest.mark.parametrize("role", ["trainer", "front_desk"])
def test_other_roles_get_403_and_nothing_is_called(env, role):
    client, fake = env
    app.dependency_overrides[get_current_staff] = lambda: {**OWNER, "role": role}
    assert client.get(f"/payments/{PAY}").status_code == 403
    assert client.patch(f"/payments/{PAY}", json=EDIT_BODY).status_code == 403
    assert (
        client.post(f"/payments/{PAY}/refund", json={"reason": "x"}).status_code == 403
    )
    assert fake.calls == []


@pytest.mark.parametrize("role", ["owner", "manager"])
def test_owner_and_manager_allowed(env, role):
    client, _ = env
    app.dependency_overrides[get_current_staff] = lambda: {**OWNER, "role": role}
    assert client.patch(f"/payments/{PAY}", json=EDIT_BODY).status_code == 200
    assert (
        client.post(f"/payments/{PAY}/refund", json={"reason": "x"}).status_code == 200
    )


def test_needs_login(env):
    client, _ = env
    app.dependency_overrides.clear()
    assert client.patch(f"/payments/{PAY}", json=EDIT_BODY).status_code == 401


def test_suspended_tenant_402(env, monkeypatch):
    client, fake = env
    app.dependency_overrides.clear()

    class _User:
        id = "staff-owner"

    app.dependency_overrides[auth.get_current_user] = lambda: _User()
    monkeypatch.setattr(
        auth,
        "get_staff_row",
        lambda _uid: {**OWNER, "tenant": {"billing_status": "suspended"}},
    )
    assert client.patch(f"/payments/{PAY}", json=EDIT_BODY).status_code == 402
    assert fake.calls == []


# --- edit ---------------------------------------------------------------------


def test_edit_sends_everything_to_payment_edit(env):
    client, fake = env
    r = client.patch(f"/payments/{PAY}", json=EDIT_BODY)
    assert r.status_code == 200
    name, params = fake.calls[-1]
    assert name == "payment_edit"
    assert params == {
        "p_tenant_id": TENANT,
        "p_payment_id": PAY,
        "p_staff_id": "staff-owner",
        "p_amount": 600,
        "p_discount": 100,
        "p_method": "upi",
        "p_note": "slip 12",
        "p_paid_on": "2026-12-05",
        "p_due_seen": 250,
        "p_due_after": 550,
        "p_reason": "typo",
    }


@pytest.mark.parametrize(
    "patch,status",
    [
        ({"amount": -1}, 422),
        ({"discount_amount": -5}, 422),
        ({"due_after": -1}, 422),
        ({"method": "bitcoin"}, 400),
        ({"reason": "   "}, 400),
        ({"reason": "x" * 301}, 400),
        ({"paid_on": "05-12-2026"}, 422),
    ],
)
def test_edit_validation(env, patch, status):
    client, fake = env
    assert (
        client.patch(f"/payments/{PAY}", json={**EDIT_BODY, **patch}).status_code
        == status
    )
    assert fake.calls == []


def test_tenant_always_comes_from_the_session(env):
    client, fake = env
    client.patch(
        f"/payments/{PAY}", json={**EDIT_BODY, "tenant_id": OTHER, "p_tenant_id": OTHER}
    )
    assert fake.calls[-1][1]["p_tenant_id"] == TENANT


@pytest.mark.parametrize(
    "code,message,status",
    [
        ("PE400", "Nothing changed", 400),
        ("PE403", "Only owners and managers can change payments", 403),
        ("PE404", "Payment not found", 404),
        ("PE409", "The member's due changed to ₹300 while this was open.", 409),
        ("23505", "duplicate key value violates unique constraint", 409),
        ("22P02", "invalid input syntax for type uuid", 404),
    ],
)
def test_db_errors_map_to_http(env, code, message, status):
    client, fake = env
    fake.error = APIError(
        {"code": code, "message": message, "hint": None, "details": None}
    )
    r = client.patch(f"/payments/{PAY}", json=EDIT_BODY)
    assert r.status_code == status
    if code.startswith("PE"):
        assert r.json()["detail"] == message
    else:
        assert "constraint" not in r.text and "uuid" not in r.text


def test_unknown_db_error_is_not_swallowed(env):
    client, fake = env
    fake.error = APIError(
        {"code": "XX000", "message": "boom", "hint": None, "details": None}
    )
    with pytest.raises(APIError):
        client.patch(f"/payments/{PAY}", json=EDIT_BODY)


# --- refund -------------------------------------------------------------------


def test_refund_sends_due_and_reason(env):
    client, fake = env
    r = client.post(
        f"/payments/{PAY}/refund",
        json={"due_seen": 250, "due_after": 1150, "reason": " entered twice "},
    )
    assert r.status_code == 200
    assert fake.calls[-1] == (
        "payment_refund",
        {
            "p_tenant_id": TENANT,
            "p_payment_id": PAY,
            "p_staff_id": "staff-owner",
            "p_due_seen": 250,
            "p_due_after": 1150,
            "p_reason": "entered twice",
        },
    )


def test_refund_requires_reason(env):
    client, fake = env
    assert (
        client.post(f"/payments/{PAY}/refund", json={"reason": ""}).status_code == 400
    )
    assert client.post(f"/payments/{PAY}/refund", json={}).status_code == 422
    assert fake.calls == []


# --- GET for the dialog -------------------------------------------------------


def test_get_payment_with_due_and_history(env):
    client, _ = env
    body = client.get(f"/payments/{PAY}").json()
    assert body["payment"]["amount"] == 900
    assert body["due_amount"] == 250
    assert len(body["history"]) == 1  # the other tenant's row is not shown
    h = body["history"][0]
    assert (
        h["reason"] == "typo" and h["staff_role"] == "manager" and h["by_you"] is False
    )


def test_get_standalone_payment_has_no_due(env):
    client, _ = env
    assert client.get("/payments/p-pt").json()["due_amount"] is None


def test_get_other_tenants_payment_404(env):
    client, _ = env
    assert client.get("/payments/p-other").status_code == 404
    assert client.get("/payments/nope").status_code == 404


# --- due suggestions (mirrored in apps/web/lib/paymentEdit.ts) ----------------


@pytest.mark.parametrize(
    "due,oa,od,na,nd,expected",
    [
        (0, 900, 100, 600, 100, 300),  # paid 300 less -> owes 300 more
        (300, 600, 100, 600, 300, 100),  # 200 more discount -> owes 200 less
        (
            0,
            9000,
            0,
            900,
            0,
            8100,
        ),  # the suggestion after a floored typo; staff correct it
        (100, 500, 0, 900, 0, 0),  # floored at 0
        (0.1, 0.2, 0, 0.1, 0, 0.2),  # float noise rounded to paise
    ],
)
def test_suggest_due_after_edit(due, oa, od, na, nd, expected):
    assert pe.suggest_due_after_edit(due, oa, od, na, nd) == expected


def test_suggest_due_after_refund():
    assert pe.suggest_due_after_refund(250, 900) == 1150
