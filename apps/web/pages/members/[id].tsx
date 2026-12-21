import { useEffect, useState, type FormEvent } from "react";
import { useRouter } from "next/router";
import Layout from "@/components/Layout";
import MemberPhoto from "@/components/MemberPhoto";
import { formatDateTimeIST, memberUpdatedAt } from "../../lib/memberDates";
import ShareProfileButton from "@/components/ShareProfileButton";
import PhotoCapture from "@/components/PhotoCapture";
import { useAuth } from "@/lib/useAuth";
import { apiFetch } from "@/lib/api";
import { uploadMemberPhoto } from "@/lib/photos";
import type { Attendance, Member, MembershipPlan, Payment, Subscription } from "@/lib/types";
import PaymentEditDialog, { RefundedPill } from "@/components/PaymentEditDialog";
import { canEditPayments, formatRupees } from "@/lib/paymentEdit";

const FREEZE_RESUME_CANCEL: Record<string, string[]> = {
  ACTIVE: ["FROZEN", "CANCELLED"],
  FROZEN: ["ACTIVE", "CANCELLED"],
  EXPIRED: [],
  CANCELLED: [],
};

// Same convention as the members list's status badge — solid red for
// EXPIRED (needs action), a duller red for CANCELLED (already closed).
const STATUS_BADGE: Record<string, string> = {
  ACTIVE: "bg-emerald-100 text-emerald-700",
  FROZEN: "bg-blue-100 text-blue-700",
  EXPIRED: "bg-red-600 text-white",
  CANCELLED: "bg-red-50 text-red-400",
};

function fmtDate(s: string | null) {
  return s ? new Date(s).toLocaleDateString() : "—";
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

export default function MemberProfilePage() {
  const router = useRouter();
  const memberId = typeof router.query.id === "string" ? router.query.id : null;
  const { session, loading, tenantId, role } = useAuth();
  const [editingPaymentId, setEditingPaymentId] = useState<string | null>(null);

  const [member, setMember] = useState<Member | null>(null);
  const [plans, setPlans] = useState<MembershipPlan[]>([]);
  const [subscriptions, setSubscriptions] = useState<Subscription[]>([]);
  const [attendance, setAttendance] = useState<Attendance[]>([]);
  const [payments, setPayments] = useState<Payment[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [checkInResult, setCheckInResult] = useState<string | null>(null);

  // start-subscription form
  const [selectedPlanId, setSelectedPlanId] = useState("");
  const [newSubStartDate, setNewSubStartDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [newSubDueAmount, setNewSubDueAmount] = useState("0");
  const [startingSub, setStartingSub] = useState(false);

  // log-payment form
  const [amount, setAmount] = useState("");
  const [method, setMethod] = useState<"cash" | "card" | "upi" | "other">("cash");
  const [gatewayRef, setGatewayRef] = useState("");
  const [isDuePayment, setIsDuePayment] = useState(false);
  const [loggingPayment, setLoggingPayment] = useState(false);

  // biometric enrollment form
  const [pin, setPin] = useState("");
  const [consent, setConsent] = useState(false);
  const [savingBiometric, setSavingBiometric] = useState(false);

  // edit-member-identity form (name/phone/email only — subscription/plan
  // fields stay in "Edit Membership", not here)
  const [showEditMember, setShowEditMember] = useState(false);
  const [editName, setEditName] = useState("");
  const [editPhone, setEditPhone] = useState("");
  const [editEmail, setEditEmail] = useState("");
  const [savingMember, setSavingMember] = useState(false);
  const [editMemberError, setEditMemberError] = useState<string | null>(null);

  // photo capture — separate from the identity form so an existing member
  // (e.g. the CSV-imported ones, which have no photo) can get one in a
  // single step without opening "Edit member" first.
  const [showPhotoCapture, setShowPhotoCapture] = useState(false);
  const [savingPhoto, setSavingPhoto] = useState(false);
  const [photoError, setPhotoError] = useState<string | null>(null);

  const planName = (planId: string) => plans.find((p) => p.id === planId)?.name ?? planId;

  async function loadAll(token: string, id: string) {
    const [m, subs, att, plansData] = await Promise.all([
      apiFetch<Member>(`/members/${id}`, { token }),
      apiFetch<Subscription[]>(`/members/${id}/subscriptions`, { token }),
      apiFetch<Attendance[]>(`/members/${id}/attendance`, { token }),
      apiFetch<MembershipPlan[]>("/membership-plans", { token }),
    ]);
    setMember(m);
    setPin(m.biometric_ref ?? "");
    setConsent(m.biometric_consent);
    setSubscriptions(subs);
    setAttendance(att);
    setPlans(plansData);

    const current = subs[0]; // most recent, subs are already sorted desc
    // Renewing a lapsed plan defaults to the date it expired (today minus
    // the days expired), not today, so the expired days aren't given free.
    setNewSubStartDate(
      current?.status === "EXPIRED" && current.end_date ? current.end_date : new Date().toISOString().slice(0, 10),
    );
    if (current) {
      setPayments(await apiFetch<Payment[]>(`/subscriptions/${current.id}/payments`, { token }));
    } else {
      setPayments([]);
    }
  }

  useEffect(() => {
    if (session && memberId) {
      loadAll(session.access_token, memberId).catch((e) =>
        setError(e instanceof Error ? e.message : "Could not load member"),
      );
    }
  }, [session, memberId]);

  const current = subscriptions[0] ?? null;
  const hasActive = current?.status === "ACTIVE" || current?.status === "FROZEN";

  async function handleCheckIn() {
    if (!session || !memberId) return;
    setCheckInResult(null);
    try {
      await apiFetch("/attendance/check-in", {
        method: "POST",
        token: session.access_token,
        body: { member_id: memberId, source: "manual" },
      });
      setCheckInResult("Checked in.");
      await loadAll(session.access_token, memberId);
    } catch (err) {
      setCheckInResult(err instanceof Error ? err.message : "Check-in failed");
    }
  }

  async function handleStartSubscription(e: FormEvent) {
    e.preventDefault();
    if (!session || !memberId || !selectedPlanId) return;
    setStartingSub(true);
    setError(null);
    try {
      await apiFetch(`/members/${memberId}/subscriptions`, {
        method: "POST",
        token: session.access_token,
        body: { plan_id: selectedPlanId, start_date: newSubStartDate, due_amount: Number(newSubDueAmount) || 0 },
      });
      setSelectedPlanId("");
      setNewSubDueAmount("0");
      await loadAll(session.access_token, memberId);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not start subscription");
    } finally {
      setStartingSub(false);
    }
  }

  async function handleStatusChange(newStatus: string) {
    if (!session || !memberId || !current) return;
    setError(null);
    try {
      await apiFetch(`/subscriptions/${current.id}`, {
        method: "PATCH",
        token: session.access_token,
        body: { status: newStatus },
      });
      await loadAll(session.access_token, memberId);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not update subscription");
    }
  }

  async function handleLogPayment(e: FormEvent) {
    e.preventDefault();
    if (!session || !memberId || !current) return;
    setLoggingPayment(true);
    setError(null);
    try {
      await apiFetch(`/subscriptions/${current.id}/payments`, {
        method: "POST",
        token: session.access_token,
        body: {
          amount: Number(amount),
          method,
          gateway_ref: gatewayRef || undefined,
          status: "completed",
          is_due_payment: isDuePayment,
        },
      });
      setAmount("");
      setGatewayRef("");
      setIsDuePayment(false);
      await loadAll(session.access_token, memberId);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not log payment");
    } finally {
      setLoggingPayment(false);
    }
  }

  async function handleSaveBiometric(e: FormEvent) {
    e.preventDefault();
    if (!session || !memberId) return;
    setSavingBiometric(true);
    setError(null);
    try {
      await apiFetch(`/members/${memberId}`, {
        method: "PATCH",
        token: session.access_token,
        body: { biometric_ref: pin || null, biometric_consent: pin ? consent : undefined },
      });
      await loadAll(session.access_token, memberId);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save biometric enrollment");
    } finally {
      setSavingBiometric(false);
    }
  }

  async function handlePhotoChange(file: File | null) {
    if (!file || !session || !memberId || !tenantId) return;
    setSavingPhoto(true);
    setPhotoError(null);
    try {
      await uploadMemberPhoto({ file, tenantId, memberId, token: session.access_token });
      setShowPhotoCapture(false);
      await loadAll(session.access_token, memberId);
    } catch (err) {
      setPhotoError(extractErrorDetail(err, "Could not save the photo"));
    } finally {
      setSavingPhoto(false);
    }
  }

  function handleOpenEditMember() {
    if (!member) return;
    setEditName(member.name);
    setEditPhone(member.phone ?? "");
    setEditEmail(member.email ?? "");
    setEditMemberError(null);
    setShowEditMember(true);
  }

  async function handleSaveMember(e: FormEvent) {
    e.preventDefault();
    if (!session || !memberId) return;
    setSavingMember(true);
    setEditMemberError(null);
    try {
      await apiFetch(`/members/${memberId}`, {
        method: "PATCH",
        token: session.access_token,
        body: {
          name: editName,
          phone: editPhone || null,
          email: editEmail || null,
        },
      });
      setShowEditMember(false);
      await loadAll(session.access_token, memberId);
    } catch (err) {
      // Same backend check used by CSV import: phone must be unique within
      // the tenant among non-deleted members — surfaced here with the
      // backend's own clear message rather than a generic failure.
      setEditMemberError(extractErrorDetail(err, "Could not save member"));
    } finally {
      setSavingMember(false);
    }
  }

  if (loading || !session || !memberId) {
    return (
      <main className="min-h-screen flex items-center justify-center">
        <p>Loading…</p>
      </main>
    );
  }

  if (error && !member) {
    return (
      <main className="min-h-screen flex items-center justify-center p-8">
        <p className="text-red-600 text-sm max-w-sm text-center">{error}</p>
      </main>
    );
  }

  if (!member) {
    return (
      <main className="min-h-screen flex items-center justify-center">
        <p>Loading…</p>
      </main>
    );
  }

  return (
    <Layout>
      <div className="flex flex-col gap-6">
        <div className="flex items-center gap-3 sm:gap-4 flex-wrap">
          <button
            onClick={() => setShowPhotoCapture((v) => !v)}
            title={member.photo_url ? "Change photo" : "Add a photo"}
            className="flex flex-col items-center gap-1 shrink-0"
          >
            <span className="relative rounded-xl">
              <MemberPhoto path={member.photo_url} name={member.name} size={88} shape="square" />
              {/* Always visible, not hover-only — a hover affordance never
                  shows up on a phone's touch screen, which is exactly where
                  this button matters most. */}
              <span className="absolute -bottom-1 -right-1 w-7 h-7 rounded-full bg-yellow-400 text-black text-sm flex items-center justify-center border-2 border-background">
                📷
              </span>
            </span>
            <span className="text-xs underline opacity-80">
              {member.photo_url ? "Change photo" : "Add photo"}
            </span>
          </button>
          <div className="flex-1 min-w-[10rem]">
            <h1 className="text-xl font-semibold break-words">
              {member.name} <span className="text-sm font-normal opacity-50">#{member.member_number}</span>
            </h1>
            <p className="text-sm opacity-70 break-all">{member.phone || "—"} · {member.email || "—"}</p>
            <p className="text-xs opacity-60">
              Created {formatDateTimeIST(member.created_at)} IST · Last updated{" "}
              {formatDateTimeIST(memberUpdatedAt(member))} IST
            </p>
          </div>
          <div className="flex gap-2 w-full sm:w-auto">
            <button onClick={handleOpenEditMember} className="flex-1 sm:flex-none rounded border px-3 py-2 text-sm">
              Edit member
            </button>
            <button
              onClick={handleCheckIn}
              className="flex-1 sm:flex-none rounded bg-yellow-400 text-black px-3 py-2 text-sm"
            >
              Check in
            </button>
          </div>
        </div>

        <ShareProfileButton memberId={member.id} token={session.access_token} />

        {showPhotoCapture && (
          <section className="border rounded p-4 flex flex-col gap-3">
            <div className="flex items-center justify-between">
              <h2 className="font-semibold">Member photo</h2>
              <button onClick={() => setShowPhotoCapture(false)} className="text-sm underline">
                Close
              </button>
            </div>
            <PhotoCapture
              label={savingPhoto ? "Saving photo…" : "Take or choose a photo — it saves as soon as you capture it"}
              onPhotoChange={handlePhotoChange}
              existingPreview={<MemberPhoto path={member.photo_url} name={member.name} size={140} shape="square" />}
            />
            {photoError && <p className="text-red-600 text-sm">{photoError}</p>}
          </section>
        )}

        {showEditMember && (
          <form onSubmit={handleSaveMember} className="border rounded p-4 flex flex-col gap-3">
            <h2 className="font-semibold">Edit member</h2>
            <p className="text-xs opacity-70">
              Plan, start/end date and due amount are edited in the Subscription section below, not here.
            </p>
            <label className="flex flex-col gap-1 text-sm">
              Name
              <input
                className="border rounded px-3 py-2"
                value={editName}
                onChange={(e) => setEditName(e.target.value)}
                required
              />
            </label>
            <label className="flex flex-col gap-1 text-sm">
              Phone
              <input
                className="border rounded px-3 py-2"
                value={editPhone}
                onChange={(e) => setEditPhone(e.target.value)}
              />
            </label>
            <label className="flex flex-col gap-1 text-sm">
              Email
              <input
                type="email"
                className="border rounded px-3 py-2"
                value={editEmail}
                onChange={(e) => setEditEmail(e.target.value)}
              />
            </label>

            {/* Photo saves immediately on capture (same as the standalone
                photo section above) — it isn't part of this form's Save. */}
            <PhotoCapture
              label={savingPhoto ? "Saving photo…" : "Photo"}
              onPhotoChange={handlePhotoChange}
              existingPreview={<MemberPhoto path={member.photo_url} name={member.name} size={80} shape="square" />}
            />
            {photoError && <p className="text-red-600 text-sm">{photoError}</p>}

            {editMemberError && <p className="text-red-600 text-sm">{editMemberError}</p>}
            <div className="flex gap-2">
              <button
                type="submit"
                disabled={savingMember}
                className="rounded bg-yellow-400 text-black px-3 py-1.5 text-sm disabled:opacity-50"
              >
                {savingMember ? "Saving…" : "Save"}
              </button>
              <button
                type="button"
                onClick={() => setShowEditMember(false)}
                className="rounded border px-3 py-1.5 text-sm"
              >
                Cancel
              </button>
            </div>
          </form>
        )}

        {checkInResult && <p className="text-sm">{checkInResult}</p>}
        {error && <p className="text-red-600 text-sm">{error}</p>}

        <section className="border rounded p-4 flex flex-col gap-3">
          <h2 className="font-semibold">Biometric enrollment</h2>
          <p className="text-sm opacity-70">
            Enroll the member&rsquo;s face on the terminal itself first (its keypad/screen assigns a PIN), then
            enter that same PIN here.
          </p>
          <form onSubmit={handleSaveBiometric} className="flex flex-wrap gap-3 items-end">
            <label className="flex flex-col gap-1 text-sm">
              Device PIN
              <input
                className="border rounded px-3 py-2 w-32"
                value={pin}
                onChange={(e) => setPin(e.target.value)}
                placeholder="e.g. 1001"
              />
            </label>
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={consent}
                onChange={(e) => setConsent(e.target.checked)}
                disabled={!pin}
              />
              Member has consented to biometric check-in
            </label>
            <button
              type="submit"
              disabled={savingBiometric || (!!pin && !consent)}
              className="rounded bg-yellow-400 text-black px-3 py-1.5 text-sm disabled:opacity-50"
            >
              {savingBiometric ? "Saving…" : "Save"}
            </button>
          </form>
          {member.biometric_consent_at && (
            <p className="text-xs opacity-60">
              Consent recorded {new Date(member.biometric_consent_at).toLocaleString()}
            </p>
          )}
        </section>

        <section className="border rounded p-4 flex flex-col gap-3">
          <h2 className="font-semibold">Subscription</h2>
          {current ? (
            <>
              <p className="text-sm">
                <strong>{planName(current.plan_id)}</strong>{" "}
                <span
                  className={`text-xs px-2 py-0.5 rounded-full font-medium ${STATUS_BADGE[current.status] ?? ""}`}
                >
                  {current.status.charAt(0) + current.status.slice(1).toLowerCase()}
                </span>
                <br />
                {current.end_date ? (
                  <>
                    ends {fmtDate(current.end_date)}
                    {current.status === "EXPIRED" &&
                      (() => {
                        const days = Math.ceil(
                          (new Date().setHours(0, 0, 0, 0) - new Date(current.end_date!).getTime()) / 86_400_000,
                        );
                        return (
                          <span className="text-red-600 font-medium"> (expired {days}d ago)</span>
                        );
                      })()}
                  </>
                ) : current.sessions_remaining !== null ? (
                  `${current.sessions_remaining} sessions remaining`
                ) : (
                  ""
                )}
                {current.due_amount > 0 && (
                  <>
                    {" · "}
                    <span className="text-amber-600 font-medium">₹{current.due_amount} due</span>
                  </>
                )}
                <br />
                Paid{" "}
                <span className="font-medium">
                  ₹{payments.filter((p) => p.status === "completed").reduce((sum, p) => sum + Number(p.amount), 0)}
                </span>
              </p>
              <div className="flex gap-2">
                {(FREEZE_RESUME_CANCEL[current.status] ?? []).map((next) => (
                  <button
                    key={next}
                    onClick={() => handleStatusChange(next)}
                    className="rounded border px-3 py-1.5 text-sm"
                  >
                    {next === "FROZEN" ? "Freeze" : next === "ACTIVE" ? "Resume" : "Cancel"}
                  </button>
                ))}
              </div>

              <h3 className="font-medium text-sm mt-2">Log a payment</h3>
              <form onSubmit={handleLogPayment} className="flex flex-wrap gap-2 items-end">
                <label className="flex flex-col gap-1 text-sm">
                  Amount
                  <input
                    type="number"
                    min={0}
                    step="0.01"
                    className="border rounded px-2 py-1 w-28"
                    value={amount}
                    onChange={(e) => setAmount(e.target.value)}
                    required
                  />
                </label>
                <label className="flex flex-col gap-1 text-sm">
                  Method
                  <select
                    className="border rounded px-2 py-1"
                    value={method}
                    onChange={(e) => setMethod(e.target.value as typeof method)}
                  >
                    <option value="cash">Cash</option>
                    <option value="card">Card</option>
                    <option value="upi">UPI</option>
                    <option value="other">Other</option>
                  </select>
                </label>
                <label className="flex flex-col gap-1 text-sm">
                  Reference (optional)
                  <input
                    className="border rounded px-2 py-1"
                    value={gatewayRef}
                    onChange={(e) => setGatewayRef(e.target.value)}
                  />
                </label>
                {current.due_amount > 0 && (
                  <label className="flex items-center gap-2 text-sm">
                    <input
                      type="checkbox"
                      checked={isDuePayment}
                      onChange={(e) => setIsDuePayment(e.target.checked)}
                    />
                    Paying down the due balance
                  </label>
                )}
                <button
                  type="submit"
                  disabled={loggingPayment}
                  className="rounded bg-yellow-400 text-black px-3 py-1.5 text-sm disabled:opacity-50"
                >
                  {loggingPayment ? "Saving…" : "Log payment"}
                </button>
              </form>

              {payments.length > 0 && (
                <ul className="text-sm divide-y border rounded mt-1">
                  {payments.map((p) => (
                    <li key={p.id} className={`p-2 flex justify-between items-center gap-2 ${p.status === "refunded" ? "opacity-60" : ""}`}>
                      <span>
                        <span className={p.status === "refunded" ? "line-through" : ""}>{formatRupees(p.amount)}</span> · {p.method}
                        {p.gateway_ref ? ` · ${p.gateway_ref}` : ""}
                      </span>
                      <span className="flex items-center gap-2">
                        {p.status === "refunded" ? <RefundedPill /> : <span className="opacity-70">{p.status}</span>}
                        {canEditPayments(role) && (p.status === "completed" || p.status === "refunded") && (
                          <button onClick={() => setEditingPaymentId(p.id)} className="text-xs underline">
                            {p.status === "refunded" ? "History" : "Edit"}
                          </button>
                        )}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </>
          ) : (
            <p className="text-sm opacity-70">No subscription yet.</p>
          )}

          {!hasActive && (
            <form onSubmit={handleStartSubscription} className="flex flex-wrap gap-2 items-end mt-2">
              <label className="flex flex-col gap-1 text-sm flex-1 min-w-[10rem]">
                Start a subscription
                <select
                  className="border rounded px-2 py-1"
                  value={selectedPlanId}
                  onChange={(e) => setSelectedPlanId(e.target.value)}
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
              <label className="flex flex-col gap-1 text-sm">
                Start date
                <input
                  type="date"
                  className="border rounded px-2 py-1"
                  value={newSubStartDate}
                  onChange={(e) => setNewSubStartDate(e.target.value)}
                  required
                />
              </label>
              <label className="flex flex-col gap-1 text-sm">
                Due amount
                <input
                  type="number"
                  min={0}
                  step="0.01"
                  className="border rounded px-2 py-1 w-28"
                  value={newSubDueAmount}
                  onChange={(e) => setNewSubDueAmount(e.target.value)}
                />
              </label>
              <button
                type="submit"
                disabled={startingSub || !selectedPlanId}
                className="rounded bg-yellow-400 text-black px-3 py-1.5 text-sm disabled:opacity-50"
              >
                {startingSub ? "Starting…" : "Start"}
              </button>
            </form>
          )}
        </section>

        <section className="border rounded p-4">
          <h2 className="font-semibold mb-2">Attendance history</h2>
          <ul className="text-sm divide-y">
            {attendance.map((a) => (
              <li key={a.id} className="py-1.5 flex justify-between gap-2">
                <span>{new Date(a.checked_in_at).toLocaleString()}</span>
                <span className="opacity-70">{a.source}</span>
              </li>
            ))}
            {attendance.length === 0 && <li className="py-1.5 opacity-70">No check-ins yet.</li>}
          </ul>
        </section>
      </div>
      {editingPaymentId && session && member && (
        <PaymentEditDialog
          paymentId={editingPaymentId}
          onClose={() => setEditingPaymentId(null)}
          onSaved={async () => {
            setEditingPaymentId(null);
            await loadAll(session.access_token, member.id);
          }}
        />
      )}
    </Layout>
  );
}
