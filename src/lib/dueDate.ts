/** Display status of a card's `dueAt`; "ready" matches isDue in srs.ts. */
export type DueStatus = { kind: "ready" } | { kind: "today" } | { kind: "future"; days: number };

/** UTC timestamp of a date's local calendar day, so that subtracting two of
 * them is always a whole number of days, even across DST changes. */
function calendarDay(date: Date): number {
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
}

/** Compares `dueAt` with `now` by the learner's local calendar days; null for
 * an unparsable date. */
export function dueStatus(dueAt: string, now: Date = new Date()): DueStatus | null {
  const due = new Date(dueAt);
  if (Number.isNaN(due.getTime())) return null;
  if (due.getTime() <= now.getTime()) return { kind: "ready" };
  const days = (calendarDay(due) - calendarDay(now)) / 86_400_000;
  return days <= 0 ? { kind: "today" } : { kind: "future", days };
}
