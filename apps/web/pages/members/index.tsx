import { useEffect, useRef, useState, type ChangeEvent, type FormEvent } from "react";
import Layout from "@/components/Layout";
import MemberPhoto from "@/components/MemberPhoto";
import { formatDateIST, formatDateTimeIST, memberUpdatedAt } from "../../lib/memberDates";
import MemberDetailsModal from "@/components/MemberDetailsModal";
import ExportMenu from "@/components/ExportMenu";
import PhotoCapture from "@/components/PhotoCapture";
import { useAuth } from "@/lib/useAuth";
import { apiFetch, downloadFile } from "@/lib/api";
import { uploadMemberPhoto } from "@/lib/photos";
import type { Member, MemberImportResult, MembershipPlan, PaginatedMembers, SubscriptionStatus } from "@/lib/types";

const DEFAULT_PAGE_SIZE = 25;
const PAGE_SIZE_OPTIONS = [25, 50, 100];

const STATUS_BADGE: Record<SubscriptionStatus, string> = {
  ACTIVE: "bg-emerald-100 text-emerald-700",
  FROZEN: "bg-blue-100 text-blue-700",
  // Solid red, not just a light tint — expired is the one status that
  // actually needs a staff member to do something (follow up, renew).
  // Cancelled is deliberately a lighter, duller red: a closed/resolved
  // state, not something sitting there needing action.
  EXPIRED: "bg-red-600 text-white",
  CANCELLED: "bg-red-50 text-red-400",
};

function shortId(id: string) {
  return id.slice(0, 8).toUpperCase();
}

function digitsOnly(phone: string) {
  return phone.replace(/\D/g, "");
}

/** Solid, high-contrast pill + matching card accent for the card view,
 * where status is the first thing staff scan for. */
const STATUS_SOLID: Record<SubscriptionStatus, { pill: string; accent: string }> = {
  ACTIVE: { pill: "bg-emerald-600 text-white", accent: "border-l-emerald-500" },
  FROZEN: { pill: "bg-blue-600 text-white", accent: "border-l-blue-500" },
  EXPIRED: { pill: "bg-red-600 text-white", accent: "border-l-red-600" },
  CANCELLED: { pill: "bg-gray-500 text-white", accent: "border-l-gray-400" },
};

type ListView = "cards" | "table";
const VIEW_STORAGE_KEY = "members.view";

/** Days until end_date (negative once it's passed), or null for
 * session-based plans with no end date. */
function daysUntil(endDate: string | null): number | null {
  if (!endDate) return null;
  return Math.ceil((new Date(endDate).getTime() - new Date().setHours(0, 0, 0, 0)) / 86_400_000);
}

function daysLeftLabel(endDate: string | null, sessionsRemaining: number | null): string {
  if (endDate) {
    const ms = new Date(endDate).getTime() - new Date().setHours(0, 0, 0, 0);
    const days = Math.ceil(ms / 86_400_000);
    return days >= 0 ? `${days}d` : `Expired ${Math.abs(days)}d ago`;
  }
  if (sessionsRemaining !== null) return `${sessionsRemaining} sessions`;
  return "—";
}

export default function MembersPage() {
  const { session, loading, tenantId, role } = useAuth();
  const canExport = role === "owner" || role === "manager";
  const [members, setMembers] = useState<Member[]>([]);
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const [pageSize, setPageSize] = useState(DEFAULT_PAGE_SIZE);
  const [q, setQ] = useState("");
  // The search text the list was last loaded with — q above is the input box,
  // which can hold typed-but-not-submitted text. Export's "Current view"
  // must match the rows on screen, so it uses this.
  const [appliedQ, setAppliedQ] = useState("");
  const [statusFilter, setStatusFilter] = useState("");
  // Independent of statusFilter — AND'ed together server-side, e.g.
  // "Expired" + "Has photo" narrows to members matching both, not either.
  const [photoFilter, setPhotoFilter] = useState("");
  const [planFilter, setPlanFilter] = useState("");
  const [showForm, setShowForm] = useState(false);
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [email, setEmail] = useState("");
  const [photoFile, setPhotoFile] = useState<File | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  // Cards or table, remembered per device; with nothing saved yet, phones
  // start on cards and bigger screens on the table.
  const [view, setView] = useState<ListView>("table");

  useEffect(() => {
    let saved: string | null = null;
    try {
      saved = window.localStorage.getItem(VIEW_STORAGE_KEY);
    } catch {
      // storage blocked (private mode etc.) — fall back to the screen-size default
    }
    if (saved === "cards" || saved === "table") setView(saved);
    else if (window.innerWidth < 768) setView("cards");
  }, []);

  function changeView(next: ListView) {
    setView(next);
    try {
      window.localStorage.setItem(VIEW_STORAGE_KEY, next);
    } catch {
      // not remembered, but the switch still works for this visit
    }
  }

  // Onboarding plan/payment — optional, matches EarlyRenewForm's fields so a
  // brand-new member can be enrolled in one step instead of "add member"
  // then separately "start a subscription" then separately "log a payment".
  const [plans, setPlans] = useState<MembershipPlan[]>([]);
  const [planId, setPlanId] = useState("");
  const [startDate, setStartDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [amountPaid, setAmountPaid] = useState("");
  const [discount, setDiscount] = useState("0");
  const [method, setMethod] = useState<"cash" | "card" | "upi" | "other">("cash");
  const selectedPlan = plans.find((p) => p.id === planId) ?? null;
  const activePlans = plans.filter((p) => p.is_active); // can't enroll someone into a retired plan

  function selectPlan(id: string) {
    setPlanId(id);
    const p = plans.find((pl) => pl.id === id);
    setAmountPaid(p ? String(Math.max(0, p.price - (Number(discount) || 0))) : "");
  }

  // Amount paid defaults to the final price (plan price minus discount).
  // It used to stay at the full plan price when a discount was typed in,
  // so discounted payments were recorded as full-price income. Keep it in
  // step with the discount unless staff already typed a different amount.
  function changeDiscount(value: string) {
    if (selectedPlan && amountPaid === String(Math.max(0, selectedPlan.price - (Number(discount) || 0)))) {
      setAmountPaid(String(Math.max(0, selectedPlan.price - (Number(value) || 0))));
    }
    setDiscount(value);
  }

  const importInputRef = useRef<HTMLInputElement>(null);
  const [importing, setImporting] = useState(false);
  const [importResult, setImportResult] = useState<MemberImportResult | null>(null);
  const [importError, setImportError] = useState<string | null>(null);
  const [selectedMemberId, setSelectedMemberId] = useState<string | null>(null);
  const [downloadingDirectory, setDownloadingDirectory] = useState(false);
  const [directoryError, setDirectoryError] = useState<string | null>(null);

  async function handleDownloadDirectory() {
    if (!session) return;
    setDownloadingDirectory(true);
    setDirectoryError(null);
    try {
      // Respects whatever status/photo filters are active (e.g. just
      // Active members with a photo) — not the plan filter or search text,
      // since those are about finding one person, not defining "who's in
      // the directory".
      const params = new URLSearchParams();
      if (statusFilter) params.set("filter", statusFilter);
      if (photoFilter) params.set("photo", photoFilter);
      await downloadFile(`/reports/member-directory.pdf?${params}`, "member-directory.pdf", {
        token: session.access_token,
      });
    } catch (err) {
      setDirectoryError(err instanceof Error ? err.message : "Could not download the directory");
    } finally {
      setDownloadingDirectory(false);
    }
  }

  async function loadMembers(
    token: string,
    query: string,
    pageNum: number,
    status: string = statusFilter,
    plan: string = planFilter,
    size: number = pageSize,
    photo: string = photoFilter,
  ) {
    try {
      const params = new URLSearchParams({ page: String(pageNum), page_size: String(size) });
      if (query) params.set("q", query);
      if (status) params.set("filter", status);
      if (plan) params.set("plan_id", plan);
      if (photo) params.set("photo", photo);
      const result = await apiFetch<PaginatedMembers>(`/members?${params}`, { token });
      // Defensive: fail with a message instead of crashing the page if the
      // response is ever not the shape this page expects (e.g. a stale
      // cached bundle talking to a backend that changed shape, or a bad
      // deploy) — members.map() on a non-array is exactly what "Application
      // error: a client-side exception" looks like to a user.
      if (!Array.isArray(result?.items)) {
        throw new Error("Unexpected response from the server — try refreshing the page.");
      }
      setMembers(result.items);
      setTotal(result.total);
      setAppliedQ(query);
      setPage(result.page);
      setListError(null);
    } catch (err) {
      setListError(err instanceof Error ? err.message : "Could not load members");
    }
  }

  useEffect(() => {
    // Changing a filter or page size reloads from page 1 but keeps whatever
    // search text is already applied — q is submit-driven (handleSearch), so
    // it's deliberately not a dependency here.
    if (session) loadMembers(session.access_token, q, 1);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session, statusFilter, photoFilter, planFilter, pageSize]);

  useEffect(() => {
    if (!session) return;
    // Inactive plans included: members still hold them, so they have to stay
    // filterable. The add-member picker narrows to active ones separately.
    apiFetch<MembershipPlan[]>("/membership-plans?include_inactive=true", { token: session.access_token })
      .then(setPlans)
      .catch(() => {
        /* plan picker is optional at add-time; a failed fetch just leaves it empty */
      });
  }, [session]);

  function handleSearch(e: FormEvent) {
    e.preventDefault();
    if (session) loadMembers(session.access_token, q, 1); // new search always starts at page 1
  }

  function clearSearch() {
    setQ("");
    if (session) loadMembers(session.access_token, "", 1);
  }

  function goToPage(pageNum: number) {
    if (session) loadMembers(session.access_token, q, pageNum);
  }

  async function handleAdd(e: FormEvent) {
    e.preventDefault();
    if (!session) return;
    // Checked before the member is created so a rejected amount doesn't
    // leave a member saved without their plan.
    if (selectedPlan) {
      const finalPrice = Math.max(0, selectedPlan.price - (Number(discount) || 0));
      if ((Number(amountPaid) || 0) > finalPrice) {
        setError(`Amount paid is more than the final price after discount (₹${finalPrice}). Enter the amount actually received.`);
        return;
      }
    }
    setSaving(true);
    setError(null);
    try {
      const member = await apiFetch<Member>("/members", {
        method: "POST",
        token: session.access_token,
        body: {
          name,
          phone: phone || undefined,
          email: email || undefined,
        },
      });

      if (photoFile && tenantId) {
        await uploadMemberPhoto({
          file: photoFile,
          tenantId,
          memberId: member.id,
          token: session.access_token,
        });
      }

      // Plan is optional — a member can be added with no plan and assigned
      // one later via "Assign Plan" in the details modal.
      if (selectedPlan) {
        const paid = Number(amountPaid) || 0;
        const dueAmount = Math.max(0, selectedPlan.price - Number(discount || 0) - paid);
        const sub = await apiFetch<{ id: string }>(`/members/${member.id}/subscriptions`, {
          method: "POST",
          token: session.access_token,
          body: { plan_id: selectedPlan.id, start_date: startDate, due_amount: dueAmount },
        });
        if (paid > 0) {
          await apiFetch(`/subscriptions/${sub.id}/payments`, {
            method: "POST",
            token: session.access_token,
            body: { amount: paid, method, discount_amount: Number(discount) || 0, status: "completed" },
          });
        }
      }

      setName("");
      setPhone("");
      setEmail("");
      setPhotoFile(null);
      setPlanId("");
      setStartDate(new Date().toISOString().slice(0, 10));
      setAmountPaid("");
      setDiscount("0");
      setMethod("cash");
      setShowForm(false);
      await loadMembers(session.access_token, q, page);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not add member");
    } finally {
      setSaving(false);
    }
  }

  async function handleImportFile(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = ""; // allow re-selecting the same file later
    if (!file || !session) return;
    setImporting(true);
    setImportError(null);
    setImportResult(null);
    try {
      const text = await file.text();
      const result = await apiFetch<MemberImportResult>("/members/import", {
        method: "POST",
        token: session.access_token,
        body: { csv: text },
      });
      setImportResult(result);
      await loadMembers(session.access_token, q, page);
    } catch (err) {
      setImportError(err instanceof Error ? err.message : "Could not import CSV");
    } finally {
      setImporting(false);
    }
  }

  if (loading || !session) {
    return (
      <main className="min-h-screen flex items-center justify-center">
        <p>Loading…</p>
      </main>
    );
  }

  return (
    <Layout>
      <div className="flex flex-col gap-6">
        <div className="flex items-center justify-between flex-wrap gap-2">
          <h1 className="text-xl font-semibold">Members</h1>
          <div className="flex gap-2 flex-wrap">
            <input
              ref={importInputRef}
              type="file"
              accept=".csv,text/csv"
              hidden
              onChange={handleImportFile}
            />
            <button
              onClick={() => importInputRef.current?.click()}
              disabled={importing}
              title="CSV columns: name (required), phone, email, plan_name"
              className="rounded border px-3 py-1.5 text-sm disabled:opacity-50"
            >
              {importing ? "Importing…" : "Import CSV"}
            </button>
            {canExport && (
              <ExportMenu
                token={session.access_token}
                viewTotal={total}
                filters={{ q: appliedQ, status: statusFilter, photo: photoFilter, planId: planFilter }}
              />
            )}
            <button
              onClick={handleDownloadDirectory}
              disabled={downloadingDirectory}
              title="Printable PDF: every member's photo + name/ID/phone/status, as a grid"
              className="rounded border px-3 py-1.5 text-sm disabled:opacity-50"
            >
              {downloadingDirectory ? "Preparing…" : "Download Directory (PDF)"}
            </button>
            <button
              onClick={() => setShowForm((v) => !v)}
              className="rounded bg-yellow-400 text-black px-3 py-1.5 text-sm"
            >
              {showForm ? "Cancel" : "Add member"}
            </button>
          </div>
        </div>

        {importError && <p className="text-red-600 text-sm">{importError}</p>}
        {directoryError && <p className="text-red-600 text-sm">{directoryError}</p>}
        {importResult && (
          <div className="border rounded p-3 text-sm flex flex-col gap-1">
            <p>
              ✓ {importResult.imported} imported
              {importResult.subscriptions_started > 0 && ` · ${importResult.subscriptions_started} subscription(s) started`}
              {importResult.skipped.length > 0 && ` · ${importResult.skipped.length} skipped`}
              {importResult.plan_warnings.length > 0 && ` · ${importResult.plan_warnings.length} plan(s) not found`}
            </p>
            {importResult.skipped.length > 0 && (
              <ul className="text-xs opacity-70 list-disc list-inside">
                {importResult.skipped.map((s, i) => (
                  <li key={i}>
                    row {s.line}: {s.reason}
                  </li>
                ))}
              </ul>
            )}
            {importResult.plan_warnings.length > 0 && (
              <ul className="text-xs opacity-70 list-disc list-inside">
                {importResult.plan_warnings.map((w, i) => (
                  <li key={i}>
                    row {w.line}: plan &ldquo;{w.plan_name}&rdquo; {w.reason} — member imported, no subscription
                    started
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        {showForm && (
          <form onSubmit={handleAdd} className="flex flex-col gap-3 border rounded p-4">
            <label className="flex flex-col gap-1 text-sm">
              Name
              <input
                className="border rounded px-3 py-2"
                value={name}
                onChange={(e) => setName(e.target.value)}
                required
              />
            </label>
            <label className="flex flex-col gap-1 text-sm">
              Phone
              <input
                className="border rounded px-3 py-2"
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
              />
            </label>
            <label className="flex flex-col gap-1 text-sm">
              Email
              <input
                type="email"
                className="border rounded px-3 py-2"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
              />
            </label>
            <PhotoCapture onPhotoChange={setPhotoFile} />

            <hr className="my-1" />
            <p className="text-sm font-medium">Plan (optional — assign one now or later)</p>
            <label className="flex flex-col gap-1 text-sm">
              Plan
              <select
                className="border rounded px-3 py-2"
                value={planId}
                onChange={(e) => selectPlan(e.target.value)}
              >
                <option value="">No plan yet</option>
                {activePlans.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} — ₹{p.price}
                  </option>
                ))}
              </select>
            </label>
            {selectedPlan && (
              <>
                <p className="text-xs opacity-70">
                  {selectedPlan.session_limit
                    ? `${selectedPlan.session_limit} sessions`
                    : `${selectedPlan.duration_days} days`}{" "}
                  · ₹{selectedPlan.price}
                </p>
                <div className="flex flex-wrap gap-3">
                  <label className="flex flex-col gap-1 text-sm">
                    Start date
                    <input
                      type="date"
                      className="border rounded px-3 py-2"
                      value={startDate}
                      onChange={(e) => setStartDate(e.target.value)}
                    />
                  </label>
                  <label className="flex flex-col gap-1 text-sm">
                    Amount paid
                    <input
                      type="number"
                      min={0}
                      step="0.01"
                      className="border rounded px-3 py-2"
                      value={amountPaid}
                      onChange={(e) => setAmountPaid(e.target.value)}
                    />
                  </label>
                  <label className="flex flex-col gap-1 text-sm">
                    Discount given
                    <input
                      type="number"
                      min={0}
                      step="0.01"
                      className="border rounded px-3 py-2"
                      value={discount}
                      onChange={(e) => changeDiscount(e.target.value)}
                    />
                  </label>
                  <label className="flex flex-col gap-1 text-sm">
                    Payment method
                    <select
                      className="border rounded px-3 py-2"
                      value={method}
                      onChange={(e) => setMethod(e.target.value as typeof method)}
                    >
                      <option value="cash">Cash</option>
                      <option value="card">Card</option>
                      <option value="upi">UPI</option>
                      <option value="other">Other</option>
                    </select>
                  </label>
                </div>

                {/* Final price = plan price minus discount, highlighted so
                    it's never just buried in a sentence — this is the
                    number staff actually care about once a discount is
                    involved. Due amount (what's still owed after what's
                    paid now) sits right next to it for the same reason. */}
                <div className="flex flex-wrap gap-3">
                  <div className="rounded-lg border-2 border-yellow-400 bg-yellow-50 px-4 py-2">
                    <span className="block text-xs text-gray-600">Final price</span>
                    <span className="text-xl font-bold text-gray-900">
                      ₹{Math.max(0, selectedPlan.price - (Number(discount) || 0))}
                    </span>
                  </div>
                  <div className="rounded-lg border px-4 py-2">
                    <span className="block text-xs text-gray-600">Due amount</span>
                    <span className="text-xl font-bold text-amber-600">
                      ₹{Math.max(0, selectedPlan.price - (Number(discount) || 0) - (Number(amountPaid) || 0))}
                    </span>
                  </div>
                </div>

                <p className="text-xs opacity-70">
                  {selectedPlan.session_limit
                    ? `${selectedPlan.session_limit} sessions, no expiry date`
                    : `Expires ${new Date(
                        new Date(startDate).getTime() + selectedPlan.duration_days * 86_400_000,
                      ).toLocaleDateString()}`}{" "}
                  (set automatically from the plan and start date — correct it afterwards from the member&rsquo;s
                  page if needed).
                </p>
              </>
            )}

            {error && <p className="text-red-600 text-sm">{error}</p>}
            <button
              type="submit"
              disabled={saving}
              className="rounded bg-yellow-400 text-black py-2 disabled:opacity-50"
            >
              {saving ? "Saving…" : "Save member"}
            </button>
          </form>
        )}

        <div className="flex gap-2 flex-wrap items-center">
          <form onSubmit={handleSearch} className="flex gap-2 w-full sm:w-auto sm:flex-1 sm:min-w-[16rem]">
            <div className="relative flex-1">
              <input
                className="border rounded px-3 py-2 w-full pr-8"
                placeholder="Search by name or phone"
                value={q}
                onChange={(e) => setQ(e.target.value)}
              />
              {q && (
                <button
                  type="button"
                  onClick={clearSearch}
                  title="Clear search"
                  aria-label="Clear search"
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-700"
                >
                  ✕
                </button>
              )}
            </div>
            <button type="submit" className="rounded border px-3 py-2 text-sm">
              Search
            </button>
          </form>

          <select
            className="border rounded px-3 py-2 text-sm flex-1 min-w-0 sm:flex-none"
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            aria-label="Filter by status"
          >
            <option value="">All statuses</option>
            <option value="active">Active</option>
            <option value="expiring">Expiring (next 7 days)</option>
            <option value="expired">Expired</option>
            <option value="due">Due</option>
            <option value="paid">Paid</option>
          </select>

          {/* Independent of the status dropdown above — the two combine as
              AND (e.g. "Expired" + "Has photo"), not a single either/or choice. */}
          <select
            className="border rounded px-3 py-2 text-sm flex-1 min-w-0 sm:flex-none"
            value={photoFilter}
            onChange={(e) => setPhotoFilter(e.target.value)}
            aria-label="Filter by photo"
          >
            <option value="">Any photo</option>
            <option value="has_photo">Has photo</option>
            <option value="no_photo">No photo</option>
          </select>

          <select
            className="border rounded px-3 py-2 text-sm flex-1 min-w-0 sm:flex-none"
            value={planFilter}
            onChange={(e) => setPlanFilter(e.target.value)}
            aria-label="Filter by plan"
          >
            <option value="">All plans</option>
            {plans.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>

          {(statusFilter || photoFilter || planFilter || q) && (
            <button
              onClick={() => {
                setStatusFilter("");
                setPhotoFilter("");
                setPlanFilter("");
                setQ("");
                // Explicit args, not state defaults — the setters above
                // haven't actually updated yet at this point in the handler
                // (setState is async), so loadMembers's own default params
                // would still read the stale pre-clear values.
                if (session) loadMembers(session.access_token, "", 1, "", "", pageSize, "");
              }}
              className="rounded border px-3 py-2 text-sm"
            >
              Clear all · show everyone
            </button>
          )}
        </div>

        {listError && <p className="text-red-600 text-sm">{listError}</p>}

        <div className="flex items-center justify-between gap-2">
          <span className="text-sm text-gray-500">{total > 0 ? `${total} members` : ""}</span>
          <div role="group" aria-label="View" className="inline-flex rounded-lg border border-gray-300 overflow-hidden text-sm">
            {(["cards", "table"] as const).map((v) => (
              <button
                key={v}
                onClick={() => changeView(v)}
                aria-pressed={view === v}
                className={`px-3 py-1.5 ${
                  view === v ? "bg-black text-yellow-300 font-semibold" : "bg-white text-gray-700 hover:bg-gray-50"
                }`}
              >
                {v === "cards" ? "▦ Cards" : "☰ Table"}
              </button>
            ))}
          </div>
        </div>

        {view === "cards" && (
          <ul className="grid grid-cols-1 min-[480px]:grid-cols-2 md:grid-cols-3 xl:grid-cols-4 gap-3">
            {members.map((m) => {
              const sub = m.current_subscription;
              const days = sub ? daysUntil(sub.end_date) : null;
              const solid = sub ? STATUS_SOLID[sub.status] : null;
              return (
                <li
                  key={m.id}
                  className={`min-w-0 rounded-2xl border border-gray-200 border-l-4 ${
                    solid ? solid.accent : "border-l-gray-300"
                  } bg-white shadow-sm p-3 flex flex-col gap-3`}
                >
                  <button onClick={() => setSelectedMemberId(m.id)} className="flex items-start gap-3 text-left min-w-0">
                    <MemberPhoto path={m.photo_url} name={m.name} size={72} shape="square" />
                    <div className="flex flex-col min-w-0 flex-1 gap-0.5">
                      <span className="font-semibold text-gray-900 truncate">{m.name}</span>
                      <span className="text-xs text-gray-400 truncate">
                        #{m.member_number}
                        {m.phone ? ` · ${m.phone}` : ""}
                      </span>
                      {sub ? (
                        <>
                          <span
                            className={`self-start mt-1 text-xs font-extrabold tracking-wide px-2.5 py-0.5 rounded-full ${solid!.pill}`}
                          >
                            {sub.status}
                          </span>
                          <span className="text-sm text-gray-700 truncate mt-0.5" title={sub.plan_name}>
                            {sub.plan_name}
                          </span>
                        </>
                      ) : (
                        <span className="self-start mt-1 text-xs font-bold px-2.5 py-0.5 rounded-full bg-gray-100 text-gray-500">
                          NO PLAN
                        </span>
                      )}
                    </div>
                  </button>

                  {sub && (
                    <div className="flex items-end justify-between gap-2 border-t border-gray-100 pt-2">
                      <div className="flex flex-col min-w-0">
                        {days === null ? (
                          <span className="text-lg font-bold leading-tight text-gray-800">
                            {daysLeftLabel(sub.end_date, sub.sessions_remaining)}
                          </span>
                        ) : days >= 0 ? (
                          <>
                            <span
                              className={`text-lg font-bold leading-tight ${days <= 7 ? "text-amber-600" : "text-emerald-700"}`}
                            >
                              {days === 0 ? "Ends today" : `${days} day${days === 1 ? "" : "s"} left`}
                            </span>
                            <span className="text-xs text-gray-400">till {sub.end_date}</span>
                          </>
                        ) : (
                          <>
                            <span className="text-lg font-bold leading-tight text-red-600">
                              Expired {Math.abs(days)}d ago
                            </span>
                            <span className="text-xs text-gray-400">on {sub.end_date}</span>
                          </>
                        )}
                        {sub.due_amount > 0 && (
                          <span className="text-xs font-semibold text-amber-600">₹{sub.due_amount} due</span>
                        )}
                      </div>
                      <div className="flex gap-2 shrink-0">
                        {m.phone && (
                          <a
                            href={`https://wa.me/${digitsOnly(m.phone)}`}
                            target="_blank"
                            rel="noopener noreferrer"
                            title="WhatsApp"
                            className="w-10 h-10 rounded-full border border-emerald-600 text-emerald-700 flex items-center justify-center hover:bg-emerald-50"
                          >
                            🟢
                          </a>
                        )}
                        <button
                          onClick={() => setSelectedMemberId(m.id)}
                          title="View details"
                          className="w-10 h-10 rounded-full border flex items-center justify-center hover:bg-gray-50"
                        >
                          👁️
                        </button>
                      </div>
                    </div>
                  )}

                  <div className="flex flex-wrap gap-x-3 gap-y-0.5 border-t border-gray-100 pt-1.5 text-[11px] text-gray-400">
                    <span title={`Created ${formatDateTimeIST(m.created_at)} IST`}>
                      Created {formatDateIST(m.created_at)}
                    </span>
                    <span title={`Last updated ${formatDateTimeIST(memberUpdatedAt(m))} IST`}>
                      Updated {formatDateIST(memberUpdatedAt(m))}
                    </span>
                  </div>
                </li>
              );
            })}
            {members.length === 0 && !listError && (
              <li className="col-span-full p-4 text-center text-gray-400 text-sm">
                {statusFilter || photoFilter || planFilter || q ? "No members match these filters." : "No members yet."}
              </li>
            )}
          </ul>
        )}

        {view === "table" && (
          <div className="overflow-x-auto rounded-2xl shadow-sm border border-gray-200 bg-white">
            <table className="w-full text-sm">
              <thead>
                <tr className="bg-gray-50 text-left">
                  <th className="p-3 font-medium text-gray-600">ID</th>
                  <th className="p-3 font-medium text-gray-600">Member</th>
                  <th className="p-3 font-medium text-gray-600">Phone Number</th>
                  <th className="p-3 font-medium text-gray-600">Days Left</th>
                  <th className="p-3 font-medium text-gray-600">Expiry Date</th>
                  <th className="p-3 font-medium text-gray-600">Due Amount</th>
                  <th className="p-3 font-medium text-gray-600">Status</th>
                  <th className="p-3 font-medium text-gray-600">Created</th>
                  <th className="p-3 font-medium text-gray-600">Last Updated</th>
                  <th className="p-3 font-medium text-gray-600">Actions</th>
                </tr>
              </thead>
              <tbody>
                {members.map((m) => {
                  const sub = m.current_subscription;
                  return (
                    <tr key={m.id} className="border-t border-gray-100">
                      <td className="p-3 text-gray-500 font-medium">{m.member_number}</td>
                      <td className="p-3">
                        <button
                          onClick={() => setSelectedMemberId(m.id)}
                          className="flex items-center gap-3 text-left hover:underline"
                        >
                          <MemberPhoto path={m.photo_url} name={m.name} />
                          <div className="flex flex-col">
                            <span className="font-medium text-gray-900">{m.name}</span>
                            <span className="text-xs text-gray-400">#{shortId(m.id)}</span>
                          </div>
                        </button>
                      </td>
                      <td className="p-3 text-gray-700">{m.phone || "—"}</td>
                      {sub ? (
                        <>
                          <td
                            className={`p-3 ${
                              daysLeftLabel(sub.end_date, sub.sessions_remaining).startsWith("Expired")
                                ? "text-red-600 font-semibold"
                                : "text-gray-700"
                            }`}
                          >
                            {daysLeftLabel(sub.end_date, sub.sessions_remaining)}
                          </td>
                          <td className="p-3 text-gray-700">{sub.end_date ?? "—"}</td>
                          <td className="p-3">
                            {sub.due_amount > 0 ? (
                              <span className="text-amber-600 font-medium">₹{sub.due_amount}</span>
                            ) : (
                              "-"
                            )}
                          </td>
                          <td className="p-3">
                            <span className={`text-xs px-2 py-0.5 rounded-full font-bold tracking-wide ${STATUS_BADGE[sub.status]}`}>
                              {sub.status}
                            </span>
                          </td>
                        </>
                      ) : (
                        <td colSpan={4} className="p-3 text-gray-400">
                          No active plan
                        </td>
                      )}
                      <td className="p-3 text-gray-500 whitespace-nowrap" title={`${formatDateTimeIST(m.created_at)} IST`}>
                        {formatDateIST(m.created_at)}
                      </td>
                      <td
                        className="p-3 text-gray-500 whitespace-nowrap"
                        title={`${formatDateTimeIST(memberUpdatedAt(m))} IST`}
                      >
                        {formatDateIST(memberUpdatedAt(m))}
                      </td>
                      <td className="p-3">
                        <div className="flex gap-2">
                          {m.phone ? (
                            <a
                              href={`https://wa.me/${digitsOnly(m.phone)}`}
                              target="_blank"
                              rel="noopener noreferrer"
                              title="WhatsApp"
                              className="w-8 h-8 rounded-full border border-emerald-600 text-emerald-700 flex items-center justify-center hover:bg-emerald-50"
                            >
                              🟢
                            </a>
                          ) : (
                            <span className="w-8 h-8" />
                          )}
                          <button
                            onClick={() => setSelectedMemberId(m.id)}
                            title="View details"
                            className="w-8 h-8 rounded-full border flex items-center justify-center hover:bg-gray-50"
                          >
                            👁️
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
                {members.length === 0 && !listError && (
                  <tr>
                    <td colSpan={8} className="p-4 text-center text-gray-400">
                      {statusFilter || photoFilter || planFilter || q
                        ? "No members match these filters."
                        : "No members yet."}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        )}

        {total > 0 && (
          <div className="flex items-center justify-between flex-wrap gap-2 text-sm text-gray-500">
            <span>
              Showing {(page - 1) * pageSize + 1}–{Math.min(page * pageSize, total)} of {total} members
            </span>
            <div className="flex items-center gap-2 flex-wrap">
              <label className="flex items-center gap-1">
                Per page
                <select
                  className="border rounded px-2 py-1"
                  value={pageSize}
                  onChange={(e) => setPageSize(Number(e.target.value))}
                >
                  {PAGE_SIZE_OPTIONS.map((n) => (
                    <option key={n} value={n}>
                      {n}
                    </option>
                  ))}
                </select>
              </label>
              <button
                onClick={() => goToPage(page - 1)}
                disabled={page <= 1}
                className="rounded border px-3 py-1.5 disabled:opacity-40"
              >
                Previous
              </button>
              <button
                onClick={() => goToPage(page + 1)}
                disabled={page * pageSize >= total}
                className="rounded border px-3 py-1.5 disabled:opacity-40"
              >
                Next
              </button>
            </div>
          </div>
        )}
      </div>

      {selectedMemberId && (
        <MemberDetailsModal
          memberId={selectedMemberId}
          onClose={() => setSelectedMemberId(null)}
          onChanged={() => session && loadMembers(session.access_token, q, page)}
        />
      )}
    </Layout>
  );
}
