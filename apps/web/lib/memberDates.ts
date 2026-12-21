// Created / Last updated stamps for members, shown on the list cards, the
// list table and the member details views. Gym time is IST, written as
// DD-MM-YYYY like the members export, regardless of the viewer's device zone.
import type { Member } from "./types";

const IST = "Asia/Kolkata";

function parts(iso: string, withTime: boolean): string | null {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: IST,
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
      ...(withTime ? { hour: "2-digit", minute: "2-digit", hour12: true } : {}),
    })
      .formatToParts(d)
      .map((x) => [x.type, x.value]),
  );
  const date = `${p.day}-${p.month}-${p.year}`;
  return withTime ? `${date}, ${p.hour}:${p.minute} ${String(p.dayPeriod).toUpperCase()}` : date;
}

/** "21-12-2026" (IST). "—" when missing or unparseable. */
export function formatDateIST(iso: string | null | undefined): string {
  return (iso && parts(iso, false)) || "—";
}

/** "21-12-2026, 10:32 AM" (IST). "—" when missing or unparseable. */
export function formatDateTimeIST(iso: string | null | undefined): string {
  return (iso && parts(iso, true)) || "—";
}

/** Last change to the member row; falls back to created_at (never edited, or
 * an API without the updated_at column yet). */
export function memberUpdatedAt(m: Pick<Member, "created_at" | "updated_at">): string {
  return m.updated_at || m.created_at;
}
