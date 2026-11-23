"""Share profile: the six fields staff can send to a WhatsApp contact.

GET /members/{id}/share-card returns ONLY name, number, photo, plan, amount
paid and the from/to dates, already formatted for display. The browser
draws the card image from this and hands it to the phone's share sheet;
nothing here talks to WhatsApp. The allow-list lives on the server
(SHARE_CARD_KEYS), so the frontend can't leak more than this even by
mistake.

Every call is logged in member_share_log as "card prepared". The share
sheet runs on the phone, so the server can't know whether a message was
actually sent, or to whom.

The photo comes back as a short-lived signed Storage URL. If the browser
can't use it on a canvas (CORS), it falls back to GET
/members/{id}/share-card/photo, which serves a downscaled JPEG through this
API.
"""

import re
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal, ROUND_HALF_UP
from io import BytesIO

from fastapi import APIRouter, Depends, HTTPException, Response, status

from auth import get_admin_client, get_current_staff
from resources import get_member_or_404

router = APIRouter(prefix="/members", tags=["members"])

SHARE_CARD_KEYS = ("name", "number", "photo_url", "plan", "amount_paid", "valid_from", "valid_to")
SHARE_RATE_LIMIT = 60  # cards per staff user per hour
SHARE_RATE_WINDOW = timedelta(hours=1)
SIGNED_URL_SECONDS = 300
PHOTO_MAX_SIDE = 900
NO_PLAN = "No active plan"
DASH = "-"


def format_phone(raw: str | None) -> str:
    """A 10-digit Indian mobile number gets +91 in front ("+91 98765 43210").
    The same number typed with a leading 0 or 91 is recognised too. Anything
    else (landlines, foreign numbers, odd lengths) is returned as typed."""
    if not raw or not raw.strip():
        return DASH
    digits = re.sub(r"\D", "", raw)
    local = None
    if len(digits) == 10:
        local = digits
    elif len(digits) == 11 and digits.startswith("0"):
        local = digits[1:]
    elif len(digits) == 12 and digits.startswith("91"):
        local = digits[2:]
    if local and local[0] in "6789":
        return f"+91 {local[:5]} {local[5:]}"
    return raw.strip()


def format_date(value: str | date | None) -> str:
    if not value:
        return DASH
    d = value if isinstance(value, date) else date.fromisoformat(str(value)[:10])
    return d.strftime("%d-%m-%Y")


def format_rupees(amount: Decimal) -> str:
    """₹ with Indian digit grouping: ₹9,000 / ₹1,25,000. Paise only when
    there are any (₹9,000.50)."""
    amount = amount.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
    sign = "-" if amount < 0 else ""
    whole, _, paise = f"{abs(amount):.2f}".partition(".")
    if len(whole) > 3:
        head, tail = whole[:-3], whole[-3:]
        groups = []
        while len(head) > 2:
            groups.insert(0, head[-2:])
            head = head[:-2]
        if head:
            groups.insert(0, head)
        whole = ",".join(groups + [tail])
    return f"{sign}₹{whole}" + ("" if paise == "00" else f".{paise}")


def current_subscription(subscriptions: list[dict]) -> dict | None:
    """Most recent by created_at, any status: the same "current" rule the
    members list, detail page and export use."""
    if not subscriptions:
        return None
    return max(subscriptions, key=lambda s: (str(s.get("created_at") or ""), str(s.get("id") or "")))


def amount_paid(payments: list[dict], subscription_id: str) -> Decimal:
    """Completed payments against this subscription. payment.amount is the
    money actually received (discount already taken off at entry), so the
    discount is not subtracted again. Pending, failed and refunded payments
    don't count."""
    return sum(
        (
            Decimal(str(p.get("amount") or 0))
            for p in payments
            if p.get("subscription_id") == subscription_id and p.get("status") == "completed"
        ),
        Decimal(0),
    )


def build_share_card(member: dict, sub: dict | None, plan_name: str | None, payments: list[dict], photo_url: str | None) -> dict:
    """Pure: the allow-listed, display-ready card. Expired, frozen and
    cancelled subscriptions still show their real plan and dates."""
    if sub is None:
        plan, paid, valid_from, valid_to = NO_PLAN, DASH, DASH, DASH
    else:
        plan = plan_name or DASH
        paid = format_rupees(amount_paid(payments, sub["id"]))
        valid_from = format_date(sub.get("start_date"))
        valid_to = format_date(sub.get("end_date"))  # session-based plans have no end date -> "-"
    card = {
        "name": (member.get("name") or "").strip() or DASH,
        "number": format_phone(member.get("phone")),
        "photo_url": photo_url,
        "plan": plan,
        "amount_paid": paid,
        "valid_from": valid_from,
        "valid_to": valid_to,
    }
    return {k: card[k] for k in SHARE_CARD_KEYS}


def _signed_photo_url(client, path: str | None) -> str | None:
    if not path:
        return None
    try:
        res = client.storage.from_("member-media").create_signed_url(path, SIGNED_URL_SECONDS)
    except Exception:
        return None  # missing object etc. -> the card gets an initials avatar
    if isinstance(res, dict):
        return res.get("signedURL") or res.get("signedUrl")
    return None


def _check_rate_limit(client, staff_id: str) -> None:
    since = datetime.now(timezone.utc) - SHARE_RATE_WINDOW
    recent = (
        client.table("member_share_log")
        .select("created_at")
        .eq("staff_id", staff_id)
        .gte("created_at", since.isoformat())
        .order("created_at", desc=False)
        .execute()
        .data
        or []
    )
    if len(recent) >= SHARE_RATE_LIMIT:
        oldest = datetime.fromisoformat(str(recent[0]["created_at"]).replace("Z", "+00:00"))
        retry_after = max(1, int((oldest + SHARE_RATE_WINDOW - datetime.now(timezone.utc)).total_seconds()))
        minutes = max(1, round(retry_after / 60))
        raise HTTPException(
            status.HTTP_429_TOO_MANY_REQUESTS,
            f"Share limit reached ({SHARE_RATE_LIMIT} per hour). Try again in about {minutes} minute(s).",
            headers={"Retry-After": str(retry_after)},
        )


@router.get("/{member_id}/share-card")
def get_share_card(member_id: str, response: Response, staff=Depends(get_current_staff)):
    client = get_admin_client()
    tenant_id = staff["tenant_id"]
    member = get_member_or_404(client, tenant_id, member_id)
    _check_rate_limit(client, staff["id"])

    subs = (
        client.table("subscription")
        .select("id, plan_id, start_date, end_date, created_at")
        .eq("tenant_id", tenant_id)
        .eq("member_id", member_id)
        .execute()
        .data
        or []
    )
    sub = current_subscription(subs)
    plan_name = None
    payments: list[dict] = []
    if sub is not None:
        plans = (
            client.table("membership_plan").select("name").eq("tenant_id", tenant_id).eq("id", sub["plan_id"]).execute().data
            or []
        )
        plan_name = plans[0]["name"] if plans else None
        payments = (
            client.table("payment")
            .select("subscription_id, amount, status")
            .eq("tenant_id", tenant_id)
            .eq("subscription_id", sub["id"])
            .execute()
            .data
            or []
        )

    card = build_share_card(member, sub, plan_name, payments, _signed_photo_url(client, member.get("photo_url")))
    client.table("member_share_log").insert(
        {"tenant_id": tenant_id, "member_id": member_id, "staff_id": staff["id"], "channel": "whatsapp"}
    ).execute()
    response.headers["Cache-Control"] = "no-store"
    return card


def downscale_jpeg(raw: bytes, max_side: int = PHOTO_MAX_SIDE) -> bytes:
    from PIL import Image, ImageOps  # deferred like pdf_directory: only photo routes need Pillow

    img = ImageOps.exif_transpose(Image.open(BytesIO(raw)))
    img.thumbnail((max_side, max_side))
    out = BytesIO()
    img.convert("RGB").save(out, format="JPEG", quality=85, optimize=True)
    return out.getvalue()


@router.get("/{member_id}/share-card/photo")
def get_share_card_photo(member_id: str, staff=Depends(get_current_staff)):
    """Fallback for browsers that can't draw the signed Storage URL on a
    canvas. Not logged separately: the share-card call before it already
    was."""
    client = get_admin_client()
    member = get_member_or_404(client, staff["tenant_id"], member_id)
    if not member.get("photo_url"):
        raise HTTPException(status.HTTP_404_NOT_FOUND, "No photo")
    try:
        raw = client.storage.from_("member-media").download(member["photo_url"])
        body = downscale_jpeg(raw)
    except Exception as exc:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Photo unavailable") from exc
    return Response(body, media_type="image/jpeg", headers={"Cache-Control": "private, no-store"})
