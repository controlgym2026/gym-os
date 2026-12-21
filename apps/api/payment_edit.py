"""Edit or refund a recorded payment (owner/manager only).

GET   /payments/{id}         the payment, its subscription's current due and
                             its change history (for the edit/refund dialog)
PATCH /payments/{id}         change amount, discount, method, note and date
POST  /payments/{id}/refund  mark it Refunded

The work happens in the SECURITY DEFINER functions payment_edit() /
payment_refund() (migration 20261221130000_payment_edit_refund.sql), so the
payment, the subscription's due and the payment_audit_log row change together
or not at all. Those functions re-check the role and the tenant too.

The due is confirmed by staff, not derived: the app floors the due at 0 when a
payment was larger than what was owed, so after a typo the database can't
know the right due by itself. The dialog pre-fills a suggestion
(suggest_due_after_edit / suggest_due_after_refund below, mirrored in the web
app), staff confirm or correct it, and `due_seen` makes the save fail if the
due changed while the dialog was open.

A refunded payment drops out of every income total, because all of them
(finance_summary, dashboard income list, export, share card) count
status = 'completed' only.
"""

from datetime import date

from fastapi import APIRouter, Depends, HTTPException, status
from postgrest.exceptions import APIError
from pydantic import BaseModel, Field

from auth import get_admin_client, get_current_staff
from payments import VALID_METHODS

router = APIRouter(tags=["payments"])

EDIT_ROLES = ("owner", "manager")
REASON_MAX = 300

_SQLSTATE_TO_HTTP = {
    "PE400": status.HTTP_400_BAD_REQUEST,
    "PE403": status.HTTP_403_FORBIDDEN,
    "PE404": status.HTTP_404_NOT_FOUND,
    "PE409": status.HTTP_409_CONFLICT,
}


class PaymentEdit(BaseModel):
    amount: float = Field(ge=0)
    discount_amount: float = Field(default=0, ge=0)
    method: str
    note: str | None = None
    paid_on: date | None = None  # IST calendar date; None keeps the original
    due_seen: float | None = None  # the due the dialog showed
    due_after: float | None = Field(default=None, ge=0)  # None keeps the due
    reason: str


class PaymentRefund(BaseModel):
    due_seen: float | None = None
    due_after: float | None = Field(default=None, ge=0)
    reason: str


# --- pure helpers (unit-tested; the web dialog uses the same formulas) -------


def suggest_due_after_edit(
    due: float,
    old_amount: float,
    old_discount: float,
    new_amount: float,
    new_discount: float,
) -> float:
    """Paying or discounting less leaves more owed, and vice versa. Floored at
    0, like every other due change in the app."""
    return max(
        0.0, round(due + (old_amount + old_discount) - (new_amount + new_discount), 2)
    )


def suggest_due_after_refund(due: float, amount: float) -> float:
    """Refunding the money means the member owes it again. Staff keep the
    current due instead when the member is leaving."""
    return round(due + amount, 2)


def require_edit_role(staff: dict) -> None:
    if staff.get("role") not in EDIT_ROLES:
        raise HTTPException(
            status.HTTP_403_FORBIDDEN,
            "Only owners and managers can edit or refund payments",
        )


def clean_reason(reason: str) -> str:
    r = (reason or "").strip()
    if not r:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "A reason is required")
    if len(r) > REASON_MAX:
        raise HTTPException(
            status.HTTP_400_BAD_REQUEST,
            f"Reason must be at most {REASON_MAX} characters",
        )
    return r


def http_error_from_db(exc: APIError) -> HTTPException:
    """Map the functions' SQLSTATEs to HTTP. Their messages are written for
    staff, so they are passed through; anything else is re-raised by the
    caller (a real 500)."""
    code = getattr(exc, "code", None)
    if code in _SQLSTATE_TO_HTTP:
        return HTTPException(
            _SQLSTATE_TO_HTTP[code], exc.message or "Could not change the payment"
        )
    if code == "23505":
        return HTTPException(
            status.HTTP_409_CONFLICT,
            "That reference/note is already used on another payment",
        )
    if code == "22P02":  # not a uuid
        return HTTPException(status.HTTP_404_NOT_FOUND, "Payment not found")
    raise exc


def _rpc(client, name: str, params: dict) -> dict:
    try:
        return client.rpc(name, params).execute().data
    except APIError as exc:
        raise http_error_from_db(exc) from exc


# --- routes -------------------------------------------------------------------


@router.get("/payments/{payment_id}")
def get_payment(payment_id: str, staff=Depends(get_current_staff)):
    require_edit_role(staff)
    client = get_admin_client()
    tenant_id = staff["tenant_id"]
    try:
        rows = (
            client.table("payment")
            .select("*")
            .eq("tenant_id", tenant_id)
            .eq("id", payment_id)
            .execute()
            .data
            or []
        )
    except APIError as exc:
        raise http_error_from_db(exc) from exc
    if not rows:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Payment not found")
    payment = rows[0]

    due = None
    if payment.get("subscription_id"):
        subs = (
            client.table("subscription")
            .select("due_amount")
            .eq("tenant_id", tenant_id)
            .eq("id", payment["subscription_id"])
            .execute()
            .data
            or []
        )
        due = float(subs[0]["due_amount"]) if subs else None

    history = (
        client.table("payment_audit_log")
        .select(
            "action, old_values, new_values, due_before, due_after, reason, staff_id, created_at"
        )
        .eq("tenant_id", tenant_id)
        .eq("payment_id", payment_id)
        .order("created_at", desc=True)
        .execute()
        .data
        or []
    )
    roles = {}
    staff_ids = sorted({h["staff_id"] for h in history if h.get("staff_id")})
    if staff_ids:
        for s in (
            client.table("staff")
            .select("id, role")
            .eq("tenant_id", tenant_id)
            .in_("id", staff_ids)
            .execute()
            .data
            or []
        ):
            roles[s["id"]] = s["role"]
    for h in history:
        h["staff_role"] = roles.get(h.get("staff_id"))
        h["by_you"] = h.get("staff_id") == staff["id"]

    return {"payment": payment, "due_amount": due, "history": history}


@router.patch("/payments/{payment_id}")
def edit_payment(payment_id: str, body: PaymentEdit, staff=Depends(get_current_staff)):
    require_edit_role(staff)
    if body.method not in VALID_METHODS:
        raise HTTPException(
            status.HTTP_400_BAD_REQUEST, f"method must be one of {VALID_METHODS}"
        )
    reason = clean_reason(body.reason)
    return _rpc(
        get_admin_client(),
        "payment_edit",
        {
            "p_tenant_id": staff["tenant_id"],
            "p_payment_id": payment_id,
            "p_staff_id": staff["id"],
            "p_amount": body.amount,
            "p_discount": body.discount_amount,
            "p_method": body.method,
            "p_note": body.note,
            "p_paid_on": body.paid_on.isoformat() if body.paid_on else None,
            "p_due_seen": body.due_seen,
            "p_due_after": body.due_after,
            "p_reason": reason,
        },
    )


@router.post("/payments/{payment_id}/refund")
def refund_payment(
    payment_id: str, body: PaymentRefund, staff=Depends(get_current_staff)
):
    require_edit_role(staff)
    reason = clean_reason(body.reason)
    return _rpc(
        get_admin_client(),
        "payment_refund",
        {
            "p_tenant_id": staff["tenant_id"],
            "p_payment_id": payment_id,
            "p_staff_id": staff["id"],
            "p_due_seen": body.due_seen,
            "p_due_after": body.due_after,
            "p_reason": reason,
        },
    )
