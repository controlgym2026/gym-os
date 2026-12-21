import { useEffect, useState, type FormEvent } from "react";
import Link from "next/link";
import MemberPhoto from "./MemberPhoto";
import { formatDateTimeIST, memberUpdatedAt } from "../lib/memberDates";
import PhotoCapture from "./PhotoCapture";
import ShareProfileButton from "./ShareProfileButton";
import PaymentEditDialog, { RefundedPill } from "./PaymentEditDialog";
import { canEditPayments, formatRupees } from "@/lib/paymentEdit";
import { useAuth } from "@/lib/useAuth";
import { apiFetch } from "@/lib/api";
import { uploadMemberPhoto } from "@/lib/photos";
import type { Member, MembershipPlan, Payment, Subscription, TransactionType } from "@/lib/types";

type View = "details" | "early-renew" | "edit" | "edit-member" | "history";

const TYPE_LABEL: Record<TransactionType, string> = {
  admission: "Admission",
  renewal: "Renewal",
  due_payment: "Due Payment",
  pt: "PT",
  service: "Service",
  product: "Product",
};

function digitsOnly(phone: string) {
  return phone.replace(/\D/g, "");
}

/** apiFetch's thrown Error is "<method> <path> -> <status> <body>"; pull the
 * backend's own clean {"detail": "..."} message out of that body when
 * present (e.g. "A member with this phone number already exists") instead
 * of showing the raw method/path/status text. */
function extractErrorDetail(err: unknown, fallback: string): string {
  if (!(err instanceof Error)) return fallback;
  const match = err.message.match(/"detail":\s*"([^"]+)"/);
  return match ? match[1] : err.message;
}

/** What was actually paid against one subscription (completed payments only
 * — pending/failed/refunded don't count), plus any discount given. */
function paidFor(subscriptionId: string, transactions: Payment[]) {
  const rows = transactions.filter((t) => t.subscription_id === subscriptionId && t.status === "completed");
  return {
    paid: rows.reduce((sum, t) => sum + Number(t.amount), 0),
    discount: rows.reduce((sum, t) => sum + Number(t.discount_amount || 0), 0),
  };
}

function daysLeft(endDate: string): number {
  const ms = new Date(endDate).getTime() - new Date().setHours(0, 0, 0, 0);
  return Math.ceil(ms / 86_400_000);
}

export default function MemberDetailsModal({
  memberId,
  onClose,
  onChanged,
}: {
  memberId: string;
  onClose: () => void;
  onChanged: () => void;
}) {
  const { session, role } = useAuth();
  const [view, setView] = useState<View>("details");
  const [editingPaymentId, setEditingPaymentId] = useState<string | null>(null);
  const canEdit = canEditPayments(role);
  const [member, setMember] = useState<Member | null>(null);
  const [subscriptions, setSubscriptions] = useState<Subscription[]>([]);
  const [plans, setPlans] = useState<MembershipPlan[]>([]);
  const [transactions, setTransactions] = useState<Payment[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const current = subscriptions[0] ?? null;
  const currentPaid = current ? paidFor(current.id, transactions) : null;
  const activePlans = plans.filter((p) => p.is_active);
  const planName = (planId: string) => plans.find((p) => p.id === planId)?.name ?? planId;

  async function load() {
    if (!session) return;
    const token = session.access_token;
    const [m, subs, plansData, txns] = await Promise.all([
      apiFetch<Member>(`/members/${memberId}`, { token }),
      apiFetch<Subscription[]>(`/members/${memberId}/subscriptions`, { token }),
      apiFetch<MembershipPlan[]>("/membership-plans?include_inactive=true", { token }),
      apiFetch<Payment[]>(`/members/${memberId}/transactions`, { token }),
    ]);
    setMember(m);
    setSubscriptions(subs);
    setPlans(plansData);
    setTransactions(txns);
  }

  useEffect(() => {
    load().catch((e) => setError(e instanceof Error ? e.message : "Could not load member"));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [memberId, session]);

  async function refresh() {
    await load();
    onChanged();
  }

  async function handleTogglePause() {
    if (!session || !current) return;
    setBusy(true);
    setError(null);
    try {
      const nextStatus = current.status === "ACTIVE" ? "FROZEN" : "ACTIVE";
      await apiFetch(`/subscriptions/${current.id}`, {
        method: "PATCH",
        token: session.access_token,
        body: { status: nextStatus },
      });
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not update subscription");
    } finally {
      setBusy(false);
    }
  }

  if (error && !member) {
    return (
      <ModalShell onClose={onClose}>
        <p className="text-red-600 text-sm">{error}</p>
      </ModalShell>
    );
  }

  if (!member) {
    return (
      <ModalShell onClose={onClose}>
        <p>Loading…</p>
      </ModalShell>
    );
  }

  return (
    <ModalShell onClose={onClose}>
      {/* Header */}
      <div className="flex items-center gap-3 mb-4">
        <MemberPhoto path={member.photo_url} name={member.name} size={56} />
        <div className="flex-1 min-w-0">
          <h2 className="text-lg font-semibold text-gray-900 truncate">{member.name}</h2>
          <p className="text-xs text-gray-500">Member #{member.member_number}</p>
          <p className="text-[11px] text-gray-400">
            Created {formatDateTimeIST(member.created_at)} · Updated {formatDateTimeIST(memberUpdatedAt(member))}
          </p>
        </div>
        {member.phone && (
          <div className="flex gap-2 shrink-0">
            <a
              href={`tel:${member.phone}`}
              title="Call"
              className="w-8 h-8 rounded-full border flex items-center justify-center hover:bg-gray-50"
            >
              📞
            </a>
            <a
              href={`sms:${member.phone}`}
              title="Message"
              className="w-8 h-8 rounded-full border flex items-center justify-center hover:bg-gray-50"
            >
              💬
            </a>
            <a
              href={`https://wa.me/${digitsOnly(member.phone)}`}
              target="_blank"
              rel="noopener noreferrer"
              title="Chat with this member on WhatsApp"
              className="w-8 h-8 rounded-full border border-emerald-600 text-emerald-700 flex items-center justify-center hover:bg-emerald-50"
            >
              🟢
            </a>
          </div>
        )}
      </div>

      {error && <p className="text-red-600 text-sm mb-3">{error}</p>}

      {view === "details" && (
        <div className="flex flex-col gap-4">
          <div className="rounded-xl border border-gray-200 p-3">
            {current ? (
              <>
                <p className="font-medium text-gray-900">{planName(current.plan_id)}</p>
                <p className="text-sm text-gray-500">
                  {current.start_date} → {current.end_date ?? "—"}
                </p>
                <p className="text-sm text-gray-500">
                  {current.end_date
                    ? `${daysLeft(current.end_date)} days left`
                    : current.sessions_remaining !== null
                      ? `${current.sessions_remaining} sessions left`
                      : ""}
                  {current.due_amount > 0 && (
                    <span className="text-amber-600 font-medium"> · ₹{current.due_amount} due</span>
                  )}
                </p>
                {currentPaid && (
                  <p className="text-sm text-gray-700">
                    Paid <span className="font-medium">₹{currentPaid.paid}</span>
                    {currentPaid.discount > 0 && ` · ₹${currentPaid.discount} discount`}
                  </p>
                )}
              </>
            ) : (
              <p className="text-sm text-gray-500">No active plan</p>
            )}
          </div>

          {session && <ShareProfileButton memberId={member.id} token={session.access_token} />}

          <div className="grid grid-cols-1 min-[400px]:grid-cols-2 gap-2">
            <button
              onClick={() => setView("early-renew")}
              className="rounded border px-3 py-3 text-sm text-left hover:bg-gray-50"
            >
              🔁 Early Renew
            </button>
            <button
              onClick={() => setView(current ? "edit" : "early-renew")}
              className="rounded border px-3 py-3 text-sm text-left hover:bg-gray-50"
            >
              {current ? "✏️ Edit Membership" : "➕ Assign Plan"}
            </button>
            <button
              onClick={handleTogglePause}
              disabled={busy || !current || (current.status !== "ACTIVE" && current.status !== "FROZEN")}
              className="rounded border px-3 py-3 text-sm text-left hover:bg-gray-50 disabled:opacity-40"
            >
              {current?.status === "FROZEN" ? "▶️ Resume Membership" : "⏸️ Pause Membership"}
            </button>
            <button
              onClick={() => setView("history")}
              className="rounded border px-3 py-3 text-sm text-left hover:bg-gray-50"
            >
              🧾 Transaction History
            </button>
            <button
              onClick={() => setView("edit-member")}
              className="rounded border px-3 py-3 text-sm text-left hover:bg-gray-50"
            >
              🧑 Edit Member
            </button>
          </div>

          <Link href={`/members/${member.id}`} className="text-sm underline text-gray-900 text-center">
            View full profile (attendance, biometric enrollment)
          </Link>
        </div>
      )}

      {view === "early-renew" && (
        <EarlyRenewForm
          memberId={member.id}
          current={current}
          plans={activePlans}
          onCancel={() => setView("details")}
          onDone={async () => {
            await refresh();
            setView("details");
          }}
        />
      )}

      {view === "edit" && current && (
        <EditMembershipForm
          // Remount after a due collection so the form's own "Due amount"
          // field picks up the reduced balance instead of the stale one.
          key={`${current.id}-${current.due_amount}`}
          subscription={current}
          paid={currentPaid}
          plans={activePlans}
          onDueCollected={refresh}
          onCancel={() => setView("details")}
          onDone={async () => {
            await refresh();
            setView("details");
          }}
        />
      )}

      {view === "edit-member" && (
        <EditMemberForm
          member={member}
          onCancel={() => setView("details")}
          onDone={async () => {
            await refresh();
            setView("details");
          }}
          onPhotoSaved={refresh}
        />
      )}

      {view === "history" && (
        <div className="flex flex-col gap-3">
          <button onClick={() => setView("details")} className="text-sm underline self-start">
            ← Back
          </button>
          <div className="overflow-x-auto border rounded">
            <table className="w-full text-sm">
              <thead>
                <tr className="bg-gray-50 text-left">
                  <th className="p-2">Date</th>
                  <th className="p-2">Type</th>
                  <th className="p-2">Amount</th>
                  <th className="p-2">Method</th>
                  {canEdit && <th className="p-2" />}
                </tr>
              </thead>
              <tbody>
                {transactions.map((t) => {
                  const refunded = t.status === "refunded";
                  return (
                    <tr key={t.id} className={`border-t ${refunded ? "text-gray-400" : ""}`}>
                      <td className="p-2 text-gray-500 whitespace-nowrap">
                        {new Date(t.created_at).toLocaleDateString()}
                      </td>
                      <td className="p-2">{TYPE_LABEL[t.transaction_type]}</td>
                      <td className="p-2 whitespace-nowrap">
                        <span className={refunded ? "line-through" : ""}>{formatRupees(t.amount)}</span>
                        {refunded && <RefundedPill className="ml-1.5" />}
                      </td>
                      <td className="p-2">{t.method}</td>
                      {canEdit && (
                        <td className="p-2 text-right">
                          {(t.status === "completed" || refunded) && (
                            <button
                              onClick={() => setEditingPaymentId(t.id)}
                              className="text-xs underline text-gray-700 hover:text-black"
                            >
                              {refunded ? "History" : "Edit"}
                            </button>
                          )}
                        </td>
                      )}
                    </tr>
                  );
                })}
                {transactions.length === 0 && (
                  <tr>
                    <td colSpan={canEdit ? 5 : 4} className="p-3 text-center text-gray-400">
                      No transactions yet.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {editingPaymentId && (
        <PaymentEditDialog
          paymentId={editingPaymentId}
          onClose={() => setEditingPaymentId(null)}
          onSaved={async () => {
            setEditingPaymentId(null);
            await refresh();
          }}
        />
      )}
    </ModalShell>
  );
}

function ModalShell({ children, onClose }: { children: React.ReactNode; onClose: () => void }) {
  return (
    <div
      className="fixed inset-0 bg-black/40 flex items-end sm:items-center justify-center z-50 sm:p-4"
      onClick={onClose}
    >
      {/* Phones: a full-width sheet from the bottom; tablets/desktop: a centered card. */}
      <div
        className="bg-white rounded-t-2xl sm:rounded-2xl shadow-xl sm:max-w-lg w-full max-h-[92dvh] sm:max-h-[90vh] overflow-y-auto p-4 sm:p-6 pb-[max(1rem,env(safe-area-inset-bottom))]"
        onClick={(e) => e.stopPropagation()}
      >
        <button
          onClick={onClose}
          aria-label="Close"
          className="float-right w-9 h-9 flex items-center justify-center text-gray-400 hover:text-gray-700 -mt-2 -mr-2"
        >
          ✕
        </button>
        {children}
      </div>
    </div>
  );
}

function EarlyRenewForm({
  memberId,
  current,
  plans,
  onCancel,
  onDone,
}: {
  memberId: string;
  current: Subscription | null;
  plans: MembershipPlan[];
  onCancel: () => void;
  onDone: () => void;
}) {
  const { session } = useAuth();
  const [planId, setPlanId] = useState("");
  // Not-yet-expired current subscription -> default to carrying the
  // remaining time forward (starting the new one from its end_date).
  // Already expired -> also default to its end_date (today minus the days
  // it's been expired), so the lapsed days count against the new plan
  // instead of being given away free. Cancelled (or none, i.e. "Assign
  // Plan") -> default to today. Either way it's a plain editable field.
  const notYetExpired =
    current &&
    (current.status === "ACTIVE" || current.status === "FROZEN") &&
    (!current.end_date || new Date(current.end_date) >= new Date(new Date().setHours(0, 0, 0, 0)));
  const lapsed = !notYetExpired && current?.status !== "CANCELLED" && !!current?.end_date;
  const [startDate, setStartDate] = useState(
    () => ((notYetExpired || lapsed) && current?.end_date) || new Date().toISOString().slice(0, 10),
  );
  const [amountPaid, setAmountPaid] = useState("");
  const [discount, setDiscount] = useState("0");
  const [method, setMethod] = useState<"cash" | "card" | "upi" | "other">("cash");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const selectedPlan = plans.find((p) => p.id === planId) ?? null;

  function selectPlan(id: string) {
    setPlanId(id);
    const p = plans.find((pl) => pl.id === id);
    setAmountPaid(p ? String(Math.max(0, p.price - (Number(discount) || 0))) : "");
  }

  // Same as the add-member form: amount paid follows the final price
  // (price minus discount) unless staff typed a different amount, so a
  // discounted renewal isn't recorded as full-price income.
  function changeDiscount(value: string) {
    if (selectedPlan && amountPaid === String(Math.max(0, selectedPlan.price - (Number(discount) || 0)))) {
      setAmountPaid(String(Math.max(0, selectedPlan.price - (Number(value) || 0))));
    }
    setDiscount(value);
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!session || !selectedPlan) return;
    const finalPrice = Math.max(0, selectedPlan.price - (Number(discount) || 0));
    if ((Number(amountPaid) || 0) > finalPrice) {
      setError(`Amount paid is more than the final price after discount (₹${finalPrice}). Enter the amount actually received.`);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      if (notYetExpired) {
        await apiFetch(`/subscriptions/${current!.id}`, {
          method: "PATCH",
          token: session.access_token,
          body: { status: "CANCELLED" },
        });
      }

      const paid = Number(amountPaid) || 0;
      // Was missing the discount entirely — overcharged by exactly the
      // discount amount whenever one was given (recorded on the payment
      // for reporting, but never actually subtracted from what's owed).
      const dueAmount = Math.max(0, selectedPlan.price - (Number(discount) || 0) - paid);

      const newSub = await apiFetch<Subscription>(`/members/${memberId}/subscriptions`, {
        method: "POST",
        token: session.access_token,
        body: { plan_id: selectedPlan.id, start_date: startDate, due_amount: dueAmount },
      });

      if (paid > 0) {
        await apiFetch(`/subscriptions/${newSub.id}/payments`, {
          method: "POST",
          token: session.access_token,
          body: { amount: paid, method, discount_amount: Number(discount) || 0 },
        });
      }

      onDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not renew");
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={handleSubmit} className="flex flex-col gap-3">
      <button type="button" onClick={onCancel} className="text-sm underline self-start">
        ← Back
      </button>
      <label className="flex flex-col gap-1 text-sm">
        Plan
        <select
          className="border rounded px-2 py-1.5"
          value={planId}
          onChange={(e) => selectPlan(e.target.value)}
          required
        >
          <option value="" disabled>
            Choose a plan…
          </option>
          {plans.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name} — ₹{p.price}
            </option>
          ))}
        </select>
      </label>
      {selectedPlan && (
        <p className="text-xs text-gray-500">
          {selectedPlan.session_limit ? `${selectedPlan.session_limit} sessions` : `${selectedPlan.duration_days} days`}{" "}
          · ₹{selectedPlan.price}
        </p>
      )}
      <label className="flex flex-col gap-1 text-sm">
        Start date
        {notYetExpired && (
          <span className="text-xs text-gray-500">
            Defaults to the current plan&rsquo;s end date so no paid time is lost — change it if that&rsquo;s wrong.
          </span>
        )}
        {lapsed && (
          <span className="text-xs text-gray-500">
            Defaults to the date the last plan expired, so the expired days are counted — change it if that&rsquo;s wrong.
          </span>
        )}
        <input
          type="date"
          className="border rounded px-2 py-1.5"
          value={startDate}
          onChange={(e) => setStartDate(e.target.value)}
          required
        />
      </label>
      <label className="flex flex-col gap-1 text-sm">
        Amount paid now
        <input
          type="number"
          min={0}
          step="0.01"
          className="border rounded px-2 py-1.5"
          value={amountPaid}
          onChange={(e) => setAmountPaid(e.target.value)}
          required
        />
      </label>
      <label className="flex flex-col gap-1 text-sm">
        Discount
        <input
          type="number"
          min={0}
          step="0.01"
          className="border rounded px-2 py-1.5"
          value={discount}
          onChange={(e) => changeDiscount(e.target.value)}
        />
      </label>
      <label className="flex flex-col gap-1 text-sm">
        Payment method
        <select
          className="border rounded px-2 py-1.5"
          value={method}
          onChange={(e) => setMethod(e.target.value as typeof method)}
        >
          <option value="cash">Cash</option>
          <option value="card">Card</option>
          <option value="upi">UPI</option>
          <option value="other">Other</option>
        </select>
      </label>

      {selectedPlan && (
        <div className="flex gap-3">
          <div className="flex-1 rounded-lg border-2 border-yellow-400 bg-yellow-50 px-3 py-2">
            <span className="block text-xs text-gray-600">Final price</span>
            <span className="text-lg font-bold text-gray-900">
              ₹{Math.max(0, selectedPlan.price - (Number(discount) || 0))}
            </span>
          </div>
          <div className="flex-1 rounded-lg border px-3 py-2">
            <span className="block text-xs text-gray-600">Due amount</span>
            <span className="text-lg font-bold text-amber-600">
              ₹{Math.max(0, selectedPlan.price - (Number(discount) || 0) - (Number(amountPaid) || 0))}
            </span>
          </div>
        </div>
      )}

      {error && <p className="text-red-600 text-sm">{error}</p>}
      <button
        type="submit"
        disabled={saving || !selectedPlan}
        className="rounded bg-yellow-400 text-black py-2 text-sm disabled:opacity-50"
      >
        {saving ? "Saving…" : "Confirm renewal"}
      </button>
    </form>
  );
}

function EditMemberForm({
  member,
  onCancel,
  onDone,
  onPhotoSaved,
}: {
  member: Member;
  onCancel: () => void;
  onDone: () => void;
  /** Reloads the member (so the preview reflects the new photo) without
   * leaving this form — a photo capture here isn't part of the
   * name/phone/email Save below, it saves on its own as soon as you take it,
   * same as everywhere else photo capture appears. */
  onPhotoSaved: () => Promise<void> | void;
}) {
  const { session, tenantId } = useAuth();
  const [name, setName] = useState(member.name);
  const [phone, setPhone] = useState(member.phone ?? "");
  const [email, setEmail] = useState(member.email ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savingPhoto, setSavingPhoto] = useState(false);
  const [photoError, setPhotoError] = useState<string | null>(null);

  async function handlePhotoChange(file: File | null) {
    if (!file || !session || !tenantId) return;
    setSavingPhoto(true);
    setPhotoError(null);
    try {
      await uploadMemberPhoto({ file, tenantId, memberId: member.id, token: session.access_token });
      await onPhotoSaved();
    } catch (err) {
      setPhotoError(extractErrorDetail(err, "Could not save the photo"));
    } finally {
      setSavingPhoto(false);
    }
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!session) return;
    setSaving(true);
    setError(null);
    try {
      await apiFetch(`/members/${member.id}`, {
        method: "PATCH",
        token: session.access_token,
        body: { name, phone: phone || null, email: email || null },
      });
      onDone();
    } catch (err) {
      // Same backend check used by CSV import: phone must be unique within
      // the tenant among non-deleted members.
      setError(extractErrorDetail(err, "Could not save member"));
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={handleSubmit} className="flex flex-col gap-3">
      <button type="button" onClick={onCancel} className="text-sm underline self-start">
        ← Back
      </button>
      <label className="flex flex-col gap-1 text-sm">
        Name
        <input
          className="border rounded px-2 py-1.5"
          value={name}
          onChange={(e) => setName(e.target.value)}
          required
        />
      </label>
      <label className="flex flex-col gap-1 text-sm">
        Phone
        <input className="border rounded px-2 py-1.5" value={phone} onChange={(e) => setPhone(e.target.value)} />
      </label>
      <label className="flex flex-col gap-1 text-sm">
        Email
        <input
          type="email"
          className="border rounded px-2 py-1.5"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
        />
      </label>

      <PhotoCapture
        label={savingPhoto ? "Saving photo…" : "Photo"}
        onPhotoChange={handlePhotoChange}
        existingPreview={<MemberPhoto path={member.photo_url} name={member.name} size={80} shape="square" />}
      />
      {photoError && <p className="text-red-600 text-sm">{photoError}</p>}

      {error && <p className="text-red-600 text-sm">{error}</p>}
      <button type="submit" disabled={saving} className="rounded bg-yellow-400 text-black py-2 text-sm disabled:opacity-50">
        {saving ? "Saving…" : "Save changes"}
      </button>
    </form>
  );
}

/** Takes a payment against the subscription's outstanding due_amount. The
 * API records it as a "Due Payment" transaction and lowers due_amount by
 * the same amount. Not a <form> of its own because it sits inside
 * EditMembershipForm's form, and forms can't nest. */
function CollectDuePanel({
  subscription,
  onCollected,
}: {
  subscription: Subscription;
  onCollected: () => Promise<void> | void;
}) {
  const { session } = useAuth();
  const [amount, setAmount] = useState(String(subscription.due_amount));
  const [method, setMethod] = useState<"cash" | "card" | "upi" | "other">("cash");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleCollect() {
    if (!session) return;
    const value = Number(amount);
    if (!(value > 0)) {
      setError("Enter the amount received.");
      return;
    }
    if (value > subscription.due_amount) {
      setError(`That's more than the ₹${subscription.due_amount} due.`);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await apiFetch(`/subscriptions/${subscription.id}/payments`, {
        method: "POST",
        token: session.access_token,
        body: { amount: value, method, is_due_payment: true },
      });
      await onCollected();
    } catch (err) {
      setError(extractErrorDetail(err, "Could not record the payment"));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="rounded-xl border-2 border-amber-400 bg-amber-50 p-3 flex flex-col gap-2">
      <p className="text-sm font-semibold text-gray-900">
        Collect due payment · <span className="text-amber-700">₹{subscription.due_amount} due</span>
      </p>
      <div className="flex flex-wrap gap-2 items-end">
        <label className="flex flex-col gap-1 text-sm flex-1 min-w-[7rem]">
          Amount received
          <input
            type="number"
            min={0}
            max={subscription.due_amount}
            step="0.01"
            className="border rounded px-2 py-1.5 bg-white"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
          />
        </label>
        <label className="flex flex-col gap-1 text-sm">
          Method
          <select
            className="border rounded px-2 py-1.5 bg-white"
            value={method}
            onChange={(e) => setMethod(e.target.value as typeof method)}
          >
            <option value="cash">Cash</option>
            <option value="card">Card</option>
            <option value="upi">UPI</option>
            <option value="other">Other</option>
          </select>
        </label>
        <button
          type="button"
          onClick={handleCollect}
          disabled={saving}
          className="rounded bg-black text-yellow-300 px-4 py-2 text-sm font-medium disabled:opacity-50"
        >
          {saving ? "Saving…" : "Collect"}
        </button>
      </div>
      {error && <p className="text-red-600 text-sm">{error}</p>}
    </div>
  );
}

function EditMembershipForm({
  subscription,
  paid,
  plans,
  onDueCollected,
  onCancel,
  onDone,
}: {
  subscription: Subscription;
  paid: { paid: number; discount: number } | null;
  plans: MembershipPlan[];
  onDueCollected: () => Promise<void> | void;
  onCancel: () => void;
  onDone: () => void;
}) {
  const { session } = useAuth();
  const [planId, setPlanId] = useState(subscription.plan_id);
  const [startDate, setStartDate] = useState(subscription.start_date);
  const [endDate, setEndDate] = useState(subscription.end_date ?? "");
  const [dueAmount, setDueAmount] = useState(String(subscription.due_amount));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!session) return;
    setSaving(true);
    setError(null);
    try {
      await apiFetch(`/subscriptions/${subscription.id}`, {
        method: "PATCH",
        token: session.access_token,
        body: {
          plan_id: planId !== subscription.plan_id ? planId : undefined,
          start_date: startDate !== subscription.start_date ? startDate : undefined,
          end_date: endDate !== (subscription.end_date ?? "") ? endDate || null : undefined,
          due_amount: Number(dueAmount) !== subscription.due_amount ? Number(dueAmount) : undefined,
        },
      });
      onDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not update membership");
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={handleSubmit} className="flex flex-col gap-3">
      <button type="button" onClick={onCancel} className="text-sm underline self-start">
        ← Back
      </button>
      <p className="text-xs text-gray-500">For correcting mistakes — not the normal renewal flow.</p>
      {paid && (
        <p className="text-sm text-gray-700">
          Amount paid for this plan: <span className="font-medium">₹{paid.paid}</span>
          {paid.discount > 0 && ` (₹${paid.discount} discount)`}
        </p>
      )}
      {subscription.due_amount > 0 && <CollectDuePanel subscription={subscription} onCollected={onDueCollected} />}
      <label className="flex flex-col gap-1 text-sm">
        Plan
        <select className="border rounded px-2 py-1.5" value={planId} onChange={(e) => setPlanId(e.target.value)}>
          {plans.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
      </label>
      <label className="flex flex-col gap-1 text-sm">
        Start date
        <input
          type="date"
          className="border rounded px-2 py-1.5"
          value={startDate}
          onChange={(e) => setStartDate(e.target.value)}
        />
      </label>
      <label className="flex flex-col gap-1 text-sm">
        End date
        <input
          type="date"
          className="border rounded px-2 py-1.5"
          value={endDate}
          onChange={(e) => setEndDate(e.target.value)}
        />
      </label>
      <label className="flex flex-col gap-1 text-sm">
        Due amount
        <input
          type="number"
          min={0}
          step="0.01"
          className="border rounded px-2 py-1.5"
          value={dueAmount}
          onChange={(e) => setDueAmount(e.target.value)}
        />
      </label>
      {error && <p className="text-red-600 text-sm">{error}</p>}
      <button type="submit" disabled={saving} className="rounded bg-yellow-400 text-black py-2 text-sm disabled:opacity-50">
        {saving ? "Saving…" : "Save changes"}
      </button>
    </form>
  );
}
