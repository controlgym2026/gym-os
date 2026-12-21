import { useEffect, useState, type FormEvent } from "react";
import { useAuth } from "@/lib/useAuth";
import { apiFetch } from "@/lib/api";
import { formatDateTimeIST } from "@/lib/memberDates";
import {
  apiErrorDetail,
  formatRupees,
  istDate,
  suggestDueAfterEdit,
  suggestDueAfterRefund,
} from "@/lib/paymentEdit";
import type { Payment, PaymentAuditEntry, PaymentDetail } from "@/lib/types";

/**
 * Edit or refund one payment (owner/manager). Opens above the member modal.
 * Loads GET /payments/{id} for the current due and the change history; a
 * refunded payment opens read-only with its history.
 */
export default function PaymentEditDialog({
  paymentId,
  onClose,
  onSaved,
}: {
  paymentId: string;
  onClose: () => void;
  onSaved: () => void | Promise<void>;
}) {
  const { session } = useAuth();
  const [detail, setDetail] = useState<PaymentDetail | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [mode, setMode] = useState<"edit" | "refund">("edit");

  useEffect(() => {
    if (!session) return;
    apiFetch<PaymentDetail>(`/payments/${paymentId}`, { token: session.access_token })
      .then(setDetail)
      .catch((e) => setLoadError(apiErrorDetail(e, "Could not load this payment")));
  }, [paymentId, session]);

  const p = detail?.payment;
  const editable = p?.status === "completed";

  return (
    <div
      className="fixed inset-0 bg-black/50 flex items-end sm:items-center justify-center z-[60] sm:p-4"
      onClick={onClose}
    >
      <div
        className="bg-white rounded-t-2xl sm:rounded-2xl shadow-xl sm:max-w-md w-full max-h-[92dvh] overflow-y-auto p-4 sm:p-6 pb-[max(1rem,env(safe-area-inset-bottom))]"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-label="Edit payment"
      >
        <button
          onClick={onClose}
          aria-label="Close"
          className="float-right w-9 h-9 flex items-center justify-center text-gray-400 hover:text-gray-700 -mt-2 -mr-2"
        >
          ✕
        </button>
        <h2 className="text-lg font-semibold text-gray-900">{editable ? "Edit payment" : "Payment history"}</h2>

        {loadError && <p className="text-sm text-red-600 mt-3">{loadError}</p>}
        {!detail && !loadError && <p className="text-sm text-gray-500 mt-3">Loading…</p>}

        {p && (
          <>
            <p className="text-sm text-gray-500 mt-1">
              {formatRupees(p.amount)} · {p.method} · {formatDateTimeIST(p.created_at)} IST
              {p.status === "refunded" && <RefundedPill className="ml-2" />}
            </p>

            {editable && (
              <div className="flex gap-1 mt-4 p-1 bg-gray-100 rounded-lg text-sm" role="tablist">
                {(["edit", "refund"] as const).map((m) => (
                  <button
                    key={m}
                    role="tab"
                    aria-selected={mode === m}
                    onClick={() => setMode(m)}
                    className={`flex-1 py-1.5 rounded-md ${mode === m ? "bg-white shadow-sm font-medium" : "text-gray-600"}`}
                  >
                    {m === "edit" ? "Edit details" : "Refund"}
                  </button>
                ))}
              </div>
            )}

            {editable && mode === "edit" && (
              <EditForm payment={p} due={detail!.due_amount} onSaved={onSaved} />
            )}
            {editable && mode === "refund" && (
              <RefundForm payment={p} due={detail!.due_amount} onSaved={onSaved} />
            )}

            <History entries={detail!.history} />
          </>
        )}
      </div>
    </div>
  );
}

export function RefundedPill({ className = "" }: { className?: string }) {
  return (
    <span
      className={`inline-block text-[11px] font-bold tracking-wide px-2 py-0.5 rounded-full bg-red-100 text-red-700 ${className}`}
    >
      Refunded
    </span>
  );
}

function DueField({
  due,
  value,
  onChange,
  suggestion,
  hint,
}: {
  due: number;
  value: string;
  onChange: (v: string) => void;
  suggestion: number;
  hint: string;
}) {
  return (
    <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm flex flex-col gap-1.5">
      <label className="flex flex-col gap-1">
        <span className="font-medium text-gray-800">
          Member&apos;s due after this change <span className="font-normal text-gray-500">(now {formatRupees(due)})</span>
        </span>
        <input
          type="number"
          min={0}
          step="0.01"
          required
          value={value}
          onChange={(e) => onChange(e.target.value)}
          className="border rounded px-2 py-1.5 bg-white"
        />
      </label>
      <span className="text-xs text-gray-600">
        Suggested {formatRupees(suggestion)}. {hint}
      </span>
    </div>
  );
}

function EditForm({
  payment,
  due,
  onSaved,
}: {
  payment: Payment;
  due: number | null;
  onSaved: () => void | Promise<void>;
}) {
  const { session } = useAuth();
  const [amount, setAmount] = useState(String(payment.amount));
  const [discount, setDiscount] = useState(String(payment.discount_amount ?? 0));
  const [method, setMethod] = useState<Payment["method"]>(payment.method);
  const [note, setNote] = useState(payment.gateway_ref ?? "");
  const [paidOn, setPaidOn] = useState(istDate(payment.created_at));
  const [dueAfter, setDueAfter] = useState(due === null ? "" : String(due));
  const [dueTouched, setDueTouched] = useState(false);
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const suggestion =
    due === null
      ? 0
      : suggestDueAfterEdit(due, Number(payment.amount), Number(payment.discount_amount || 0), Number(amount) || 0, Number(discount) || 0);

  // Follow the suggestion until staff type their own due.
  useEffect(() => {
    if (due !== null && !dueTouched) setDueAfter(String(suggestion));
  }, [suggestion, due, dueTouched]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!session) return;
    setSaving(true);
    setError(null);
    try {
      await apiFetch(`/payments/${payment.id}`, {
        method: "PATCH",
        token: session.access_token,
        body: {
          amount: Number(amount),
          discount_amount: Number(discount) || 0,
          method,
          note: note.trim() || null,
          paid_on: paidOn || null,
          due_seen: due,
          due_after: due === null ? null : Number(dueAfter),
          reason,
        },
      });
      await onSaved();
    } catch (err) {
      setError(apiErrorDetail(err, "Could not save the payment"));
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={submit} className="flex flex-col gap-3 mt-4 text-sm">
      <div className="grid grid-cols-2 gap-3">
        <label className="flex flex-col gap-1">
          Amount received (₹)
          <input type="number" min={0} step="0.01" required value={amount} onChange={(e) => setAmount(e.target.value)} className="border rounded px-2 py-1.5" />
        </label>
        <label className="flex flex-col gap-1">
          Discount (₹)
          <input type="number" min={0} step="0.01" value={discount} onChange={(e) => setDiscount(e.target.value)} className="border rounded px-2 py-1.5" />
        </label>
        <label className="flex flex-col gap-1">
          Method
          <select value={method} onChange={(e) => setMethod(e.target.value as Payment["method"])} className="border rounded px-2 py-1.5">
            <option value="cash">Cash</option>
            <option value="upi">UPI</option>
            <option value="card">Card</option>
            <option value="other">Other</option>
          </select>
        </label>
        <label className="flex flex-col gap-1">
          Date (IST)
          <input type="date" required value={paidOn} onChange={(e) => setPaidOn(e.target.value)} className="border rounded px-2 py-1.5" />
        </label>
      </div>
      <label className="flex flex-col gap-1">
        Reference / note
        <input value={note} onChange={(e) => setNote(e.target.value)} className="border rounded px-2 py-1.5" placeholder="optional" />
      </label>

      {due !== null && (
        <DueField
          due={due}
          value={dueAfter}
          onChange={(v) => {
            setDueTouched(true);
            setDueAfter(v);
          }}
          suggestion={suggestion}
          hint="Check it: if the original entry was more than the member owed, the suggestion can be too high."
        />
      )}

      <label className="flex flex-col gap-1">
        Reason for the change <span className="text-xs text-gray-500">(kept in the history)</span>
        <input required maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} className="border rounded px-2 py-1.5" placeholder="e.g. typed 9000 instead of 900" />
      </label>

      {error && <p className="text-red-600">{error}</p>}
      <button disabled={saving} className="rounded-lg bg-gray-900 text-white py-2 font-medium disabled:opacity-50">
        {saving ? "Saving…" : "Save changes"}
      </button>
    </form>
  );
}

function RefundForm({
  payment,
  due,
  onSaved,
}: {
  payment: Payment;
  due: number | null;
  onSaved: () => void | Promise<void>;
}) {
  const { session } = useAuth();
  const suggestion = due === null ? 0 : suggestDueAfterRefund(due, Number(payment.amount));
  const [dueAfter, setDueAfter] = useState(due === null ? "" : String(suggestion));
  const [reason, setReason] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!session) return;
    if (!confirming) {
      setConfirming(true);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await apiFetch(`/payments/${payment.id}/refund`, {
        method: "POST",
        token: session.access_token,
        body: { due_seen: due, due_after: due === null ? null : Number(dueAfter), reason },
      });
      await onSaved();
    } catch (err) {
      setError(apiErrorDetail(err, "Could not refund the payment"));
      setConfirming(false);
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={submit} className="flex flex-col gap-3 mt-4 text-sm">
      <p className="text-gray-600">
        Marks this {formatRupees(payment.amount)} payment as <b>Refunded</b>. It stays in the history, struck
        through, and no longer counts in income or reports. This can&apos;t be undone.
      </p>

      {due !== null && (
        <>
          <DueField
            due={due}
            value={dueAfter}
            onChange={(v) => {
              setDueAfter(v);
              setConfirming(false);
            }}
            suggestion={suggestion}
            hint="Adds the refunded amount back to what the member owes. If the member is leaving, keep the current due."
          />
          <div className="flex gap-2 -mt-1">
            <button type="button" onClick={() => setDueAfter(String(suggestion))} className="text-xs underline">
              Add {formatRupees(payment.amount)} back
            </button>
            <button type="button" onClick={() => setDueAfter(String(due))} className="text-xs underline">
              Keep {formatRupees(due)}
            </button>
          </div>
        </>
      )}

      <label className="flex flex-col gap-1">
        Reason for the refund <span className="text-xs text-gray-500">(kept in the history)</span>
        <input
          required
          maxLength={300}
          value={reason}
          onChange={(e) => {
            setReason(e.target.value);
            setConfirming(false);
          }}
          className="border rounded px-2 py-1.5"
          placeholder="e.g. entered twice / money returned"
        />
      </label>

      {error && <p className="text-red-600">{error}</p>}
      <button
        disabled={saving}
        className={`rounded-lg py-2 font-medium disabled:opacity-50 ${confirming ? "bg-red-600 text-white" : "border border-red-600 text-red-700"}`}
      >
        {saving ? "Refunding…" : confirming ? `Yes, refund ${formatRupees(payment.amount)}` : "Refund this payment"}
      </button>
      {confirming && !saving && (
        <button type="button" onClick={() => setConfirming(false)} className="text-xs underline self-center">
          Cancel
        </button>
      )}
    </form>
  );
}

const FIELD_LABEL: Record<string, string> = {
  amount: "Amount",
  discount_amount: "Discount",
  method: "Method",
  gateway_ref: "Note",
  created_at: "Date",
  status: "Status",
};

function showValue(field: string, v: unknown): string {
  if (v === null || v === undefined || v === "") return "—";
  if (field === "amount" || field === "discount_amount") return formatRupees(v as number);
  if (field === "created_at") return formatDateTimeIST(String(v));
  return String(v);
}

function History({ entries }: { entries: PaymentAuditEntry[] }) {
  if (entries.length === 0) return null;
  return (
    <div className="mt-5 border-t pt-3">
      <h3 className="text-sm font-semibold text-gray-800 mb-2">Change history</h3>
      <ul className="flex flex-col gap-2.5 text-xs">
        {entries.map((h, i) => {
          const changed = Object.keys(FIELD_LABEL).filter(
            (f) => JSON.stringify(h.old_values[f as keyof typeof h.old_values]) !== JSON.stringify(h.new_values[f as keyof typeof h.new_values]),
          );
          return (
            <li key={i} className="rounded border border-gray-100 bg-gray-50 p-2">
              <div className="flex justify-between gap-2 text-gray-500">
                <span className="font-medium text-gray-800">{h.action === "refund" ? "Refunded" : "Edited"}</span>
                <span>
                  {formatDateTimeIST(h.created_at)} · {h.by_you ? "you" : h.staff_role ?? "staff"}
                </span>
              </div>
              {changed
                .filter((f) => !(h.action === "refund" && f === "status"))
                .map((f) => (
                  <div key={f} className="text-gray-700">
                    {FIELD_LABEL[f]}: {showValue(f, h.old_values[f as keyof typeof h.old_values])} →{" "}
                    {showValue(f, h.new_values[f as keyof typeof h.new_values])}
                  </div>
                ))}
              {h.due_before !== null && h.due_after !== null && Number(h.due_before) !== Number(h.due_after) && (
                <div className="text-gray-700">
                  Due: {formatRupees(h.due_before)} → {formatRupees(h.due_after)}
                </div>
              )}
              <div className="text-gray-500 italic">“{h.reason}”</div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
