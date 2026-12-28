// Which inquiries the team must call first.
//
// The staff Leads list used to sort by when an inquiry arrived, newest first,
// and never showed the party date. So a family asking about a party two days
// out looked exactly like one asking about March, and a newer inquiry pushed
// it down. Two short-notice birthday requests sat over a holiday weekend that
// way (Dec 26, 2026). An inquiry nobody has marked contacted, whose party date
// is today or within the next few days, now goes to the top, soonest party first.

import { addDays } from '@/lib/time'

/** How many days ahead counts as "call today". Today itself is day 0. */
export const CALL_FIRST_DAYS = 3

type LeadLike = { id: string; status: string; preferredDate: Date | null; createdAt: Date }

/** Party date as the venue's calendar day (dates are stored at UTC midnight). */
export function eventDay(lead: Pick<LeadLike, 'preferredDate'>): string | null {
  return lead.preferredDate ? lead.preferredDate.toISOString().slice(0, 10) : null
}

/** Days from `today` to the party date: 0 = today, negative = already passed. */
export function daysUntilEvent(lead: Pick<LeadLike, 'preferredDate'>, today: string): number | null {
  const day = eventDay(lead)
  if (!day) return null
  const [a, b] = [Date.parse(`${today}T00:00:00Z`), Date.parse(`${day}T00:00:00Z`)]
  return Math.round((b - a) / 86_400_000)
}

/** Not yet marked contacted, and the party is today or in the next CALL_FIRST_DAYS days. */
export function needsCallFirst(lead: LeadLike, today: string): boolean {
  if (lead.status !== 'NEW') return false
  const d = daysUntilEvent(lead, today)
  return d !== null && d >= 0 && d <= CALL_FIRST_DAYS
}

/** The date range that can hold a call-first inquiry, for the database query. */
export function callFirstRange(today: string): { gte: Date; lte: Date } {
  return {
    gte: new Date(`${today}T00:00:00.000Z`),
    lte: new Date(`${addDays(today, CALL_FIRST_DAYS)}T00:00:00.000Z`),
  }
}

/**
 * Call-first inquiries on top, soonest party first (then oldest inquiry first,
 * since that family has waited longest). Everything else keeps its order.
 * Duplicates by id are dropped, so the two queries the page runs can be merged.
 */
export function orderLeadsForStaff<T extends LeadLike>(leads: T[], today: string): T[] {
  const seen = new Set<string>()
  const unique = leads.filter((l) => (seen.has(l.id) ? false : (seen.add(l.id), true)))
  const first = unique
    .filter((l) => needsCallFirst(l, today))
    .sort(
      (a, b) =>
        (daysUntilEvent(a, today) ?? 0) - (daysUntilEvent(b, today) ?? 0) ||
        a.createdAt.getTime() - b.createdAt.getTime(),
    )
  const rest = unique.filter((l) => !needsCallFirst(l, today))
  return [...first, ...rest]
}

/** "Mon, Dec 28": the party date as staff read it, or null when none was given. */
export function eventDayLabel(lead: Pick<LeadLike, 'preferredDate'>): string | null {
  const day = eventDay(lead)
  if (!day) return null
  const [y, m, d] = day.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  })
}
