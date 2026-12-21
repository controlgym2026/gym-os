// Edit / refund a recorded payment (owner/manager only; the API re-checks).
// The due suggestions mirror apps/api/payment_edit.py so the dialog and the
// API agree; staff can always correct the suggested due before saving.

export const PAYMENT_EDIT_ROLES = ["owner", "manager"] as const;

export function canEditPayments(role: string | null | undefined): boolean {
  return !!role && (PAYMENT_EDIT_ROLES as readonly string[]).includes(role);
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/** Paying or discounting less leaves more owed, and vice versa. Floored at 0. */
export function suggestDueAfterEdit(
  due: number,
  oldAmount: number,
  oldDiscount: number,
  newAmount: number,
  newDiscount: number,
): number {
  return Math.max(0, round2(due + (oldAmount + oldDiscount) - (newAmount + newDiscount)));
}

/** Refunding the money means the member owes it again. */
export function suggestDueAfterRefund(due: number, amount: number): number {
  return round2(due + amount);
}

/** The payment's IST calendar date as YYYY-MM-DD (for <input type="date">). */
export function istDate(iso: string): string {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" })
      .formatToParts(new Date(iso))
      .map((x) => [x.type, x.value]),
  );
  return `${p.year}-${p.month}-${p.day}`;
}

/** The API's own {"detail": "..."} text from an apiFetch error, else a fallback. */
export function apiErrorDetail(err: unknown, fallback: string): string {
  if (!(err instanceof Error)) return fallback;
  const brace = err.message.indexOf("{");
  if (brace >= 0) {
    try {
      const body = JSON.parse(err.message.slice(brace));
      if (typeof body.detail === "string") return body.detail;
      if (Array.isArray(body.detail) && body.detail[0]?.msg) return String(body.detail[0].msg);
    } catch {
      /* not JSON */
    }
  }
  return fallback;
}

export function formatRupees(n: number | string | null | undefined): string {
  if (n === null || n === undefined || n === "") return "—";
  return `₹${Number(n).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
}
