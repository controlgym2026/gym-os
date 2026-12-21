import { useState } from "react";
import MemberDetailsModal from "./MemberDetailsModal";
import type { DashboardSummary, TransactionType } from "@/lib/types";
import { RefundedPill } from "./PaymentEditDialog";

const TYPE_LABEL: Record<TransactionType, string> = {
  admission: "Admission",
  renewal: "Renewal",
  due_payment: "Due Payment",
  pt: "PT",
  service: "Service",
  product: "Product",
};

const TYPE_COLOR: Record<TransactionType, string> = {
  admission: "bg-yellow-400 text-black",
  renewal: "bg-black text-yellow-300",
  due_payment: "bg-amber-600 text-white",
  pt: "bg-emerald-600 text-white",
  service: "bg-blue-600 text-white",
  product: "bg-purple-600 text-white",
};

function fmtMoney(n: number) {
  return `₹${n.toLocaleString()}`;
}

// One consistent white card surface for every tile — color lives in the
// icon badge, the number, and (for Profit) a left accent bar, never in the
// card's own background. That's what keeps cards, table, and the page's
// white background reading as one theme instead of patches of white/
// light-green/dark floating on top of each other.
function StatCard({ icon, label, value, hero = false }: { icon: string; label: string; value: number; hero?: boolean }) {
  return (
    <div
      className={`min-w-0 rounded-2xl p-3 sm:p-4 flex items-center gap-2 sm:gap-3 shadow-sm border bg-white border-gray-200 ${
        hero ? "border-l-4 border-l-yellow-400" : ""
      }`}
    >
      <span className="shrink-0 w-8 h-8 sm:w-10 sm:h-10 rounded-full flex items-center justify-center sm:text-lg bg-yellow-50">
        {icon}
      </span>
      <div className="flex flex-col min-w-0">
        <span className="text-xs text-gray-500">{label}</span>
        <span className="text-base sm:text-xl font-bold text-gray-900 truncate">{fmtMoney(value)}</span>
      </div>
    </div>
  );
}

function CategoryCard({
  icon,
  label,
  count,
  amount,
}: {
  icon: string;
  label: string;
  count: number;
  amount: number;
}) {
  return (
    <div className="min-w-0 rounded-xl p-3 flex flex-col gap-1 bg-white border border-gray-200 shadow-sm">
      <span className="text-sm">
        {icon} <span className="text-gray-500">{label}</span>
      </span>
      <span className="text-base sm:text-lg font-semibold text-gray-900 truncate">{fmtMoney(amount)}</span>
      <span className="text-xs text-gray-400">
        {count} {count === 1 ? "txn" : "txns"}
      </span>
    </div>
  );
}

/** Stat cards + category cards + recent-transactions table for a
 * DashboardSummary. Shared between "/" and "/finance" so the two pages
 * render identically, just fed different date ranges. One white surface
 * throughout (matching the app's single fixed light theme) — green is an
 * accent (icons, numbers, badges), never a card background.
 *
 * A transaction's member name opens the same member-details popup the
 * members list uses, rather than navigating away — `onMemberChanged` is an
 * optional hook for the caller to refresh its own summary fetch if an edit
 * in that popup (e.g. a payment logged via Early Renew) should be
 * reflected immediately. */
export default function DashboardSummaryView({
  summary,
  onMemberChanged,
}: {
  summary: DashboardSummary;
  onMemberChanged?: () => void;
}) {
  const [selectedMemberId, setSelectedMemberId] = useState<string | null>(null);

  return (
    <div className="flex flex-col gap-6 w-full">
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        <StatCard icon="💰" label="Profit" value={summary.profit} hero />
        <StatCard icon="📈" label="Income" value={summary.income} />
        <StatCard icon="📉" label="Expense" value={summary.expense} />
        <StatCard icon="🏷️" label="Discount" value={summary.discount_total} />
      </div>

      {/* Income-category cards — matches GymOps' own 6: Admission/
          Renewals/Due Paid/PT/Service/Product. */}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
        <CategoryCard icon="🆕" label="Admission" count={summary.admissions.count} amount={summary.admissions.amount} />
        <CategoryCard icon="🔁" label="Renewals" count={summary.renewals.count} amount={summary.renewals.amount} />
        <CategoryCard icon="⏳" label="Due Paid" count={summary.due_paid.count} amount={summary.due_paid.amount} />
        <CategoryCard icon="🏋️" label="PT" count={summary.pt.count} amount={summary.pt.amount} />
        <CategoryCard icon="🧾" label="Service" count={summary.service.count} amount={summary.service.amount} />
        <CategoryCard icon="🛍️" label="Product" count={summary.product.count} amount={summary.product.amount} />
      </div>

      {/* Payment-mode split — a separate row from the categories above,
          same as GymOps' own layout (Online/Cash sum to the same income
          total the categories do, just sliced the other way). */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        <CategoryCard icon="💳" label="Online" count={summary.online.count} amount={summary.online.amount} />
        <CategoryCard icon="💵" label="Cash" count={summary.cash.count} amount={summary.cash.amount} />
      </div>

      <div>
        <h2 className="font-semibold mb-2 text-gray-900">Recent Transactions</h2>
        <div className="overflow-x-auto rounded-2xl shadow-sm border border-gray-200 bg-white">
          <table className="w-full text-sm">
            <thead>
              <tr className="bg-black text-yellow-300 text-left">
                <th className="p-2.5 font-medium">Type</th>
                <th className="p-2.5 font-medium">Date</th>
                <th className="p-2.5 font-medium">Plan</th>
                <th className="p-2.5 font-medium">Amount</th>
                <th className="p-2.5 font-medium">Member</th>
                <th className="p-2.5 font-medium">Method</th>
              </tr>
            </thead>
            <tbody>
              {summary.recent_transactions.map((t, i) => (
                <tr key={t.id} className={i % 2 === 1 ? "bg-gray-50" : "bg-white"}>
                  <td className="p-2.5 whitespace-nowrap">
                    <span className={`text-xs px-2 py-0.5 rounded-full ${TYPE_COLOR[t.transaction_type]}`}>
                      {TYPE_LABEL[t.transaction_type]}
                    </span>
                  </td>
                  <td className="p-2.5 text-gray-500 whitespace-nowrap">{new Date(t.date).toLocaleDateString()}</td>
                  <td className="p-2.5 text-gray-900">{t.plan_name ?? "—"}</td>
                  <td className="p-2.5 font-medium text-gray-900 whitespace-nowrap">
                    {t.status === "refunded" ? (
                      <>
                        <span className="line-through text-gray-400">{fmtMoney(t.amount)}</span>
                        <RefundedPill className="ml-1.5" />
                      </>
                    ) : (
                      fmtMoney(t.amount)
                    )}
                  </td>
                  <td className="p-2.5">
                    {t.member_id ? (
                      <button
                        onClick={() => setSelectedMemberId(t.member_id)}
                        className="underline text-gray-900 hover:opacity-70 text-left"
                      >
                        {t.member_name}
                      </button>
                    ) : (
                      <span className="text-gray-900">{t.member_name}</span>
                    )}
                  </td>
                  <td className="p-2.5">
                    <span
                      className={`text-xs px-2 py-0.5 rounded-full border ${
                        t.method === "cash"
                          ? "border-gray-300 text-gray-600"
                          : "border-black text-black bg-yellow-50"
                      }`}
                    >
                      {t.method === "cash" ? "Cash" : "Online"}
                    </span>
                  </td>
                </tr>
              ))}
              {summary.recent_transactions.length === 0 && (
                <tr>
                  <td colSpan={6} className="p-4 text-center text-gray-400">
                    No transactions yet.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {selectedMemberId && (
        <MemberDetailsModal
          memberId={selectedMemberId}
          onClose={() => setSelectedMemberId(null)}
          onChanged={() => onMemberChanged?.()}
        />
      )}
    </div>
  );
}
