import Link from 'next/link'
import { prisma } from '@/lib/db'
import { heardLabel } from '@/lib/heard'
import { todayStr } from '@/lib/time'
import { callFirstRange, daysUntilEvent, eventDayLabel, needsCallFirst, orderLeadsForStaff } from '@/lib/lead-order'

export const dynamic = 'force-dynamic'

const LEAD_BADGE: Record<string, string> = {
  NEW: 'bg-accent/20 text-accent-dark',
  CONTACTED: 'bg-blue-100 text-blue-800',
  PROPOSAL_SENT: 'bg-amber-100 text-amber-800',
  WON: 'bg-green-100 text-green-800',
  LOST: 'bg-black/5 text-foreground/50',
}

export default async function LeadsList() {
  const today = todayStr()
  // A close-date inquiry is fetched on its own too, so it can never fall off
  // the end of the newest-100 list while it still needs a call.
  const [recent, callFirst] = await Promise.all([
    prisma.lead.findMany({ orderBy: { createdAt: 'desc' }, take: 100 }),
    prisma.lead.findMany({ where: { status: 'NEW', preferredDate: callFirstRange(today) } }),
  ])
  const leads = orderLeadsForStaff([...callFirst, ...recent], today)
  const callFirstCount = leads.filter((l) => needsCallFirst(l, today)).length

  return (
    <div>
      <h1 className="text-2xl font-bold text-brand-dark">Leads</h1>
      <p className="mt-1 text-foreground/60">Inquiries from the website. Respond fast — speed wins events.</p>
      {callFirstCount > 0 && (
        <p className="mt-3 rounded-xl bg-red-50 px-4 py-3 text-sm font-medium text-red-800 ring-1 ring-red-200">
          {callFirstCount === 1 ? '1 family' : `${callFirstCount} families`} asking about a party in the next few days
          {callFirstCount === 1 ? ' has' : ' have'} not been contacted yet. They are at the top: call them first.
        </p>
      )}

      <div className="mt-6 overflow-x-auto rounded-2xl bg-white shadow-sm ring-1 ring-black/5">
        <table className="w-full text-sm">
          <thead className="border-b border-black/5 text-left text-xs uppercase text-foreground/50">
            <tr>
              <th className="px-4 py-3">Received</th>
              <th className="px-4 py-3">Name</th>
              <th className="px-4 py-3">Event</th>
              <th className="px-4 py-3">Party date</th>
              <th className="px-4 py-3">Headcount</th>
              <th className="px-4 py-3">Budget</th>
              <th className="px-4 py-3">Status</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-black/5">
            {leads.length === 0 && (
              <tr><td colSpan={7} className="px-4 py-8 text-center text-foreground/50">No leads yet.</td></tr>
            )}
            {leads.map((l) => (
              <tr key={l.id} className="hover:bg-brand-light/40">
                <td className="px-4 py-3 text-xs text-foreground/60">{l.createdAt.toISOString().slice(0, 10)}</td>
                <td className="px-4 py-3">
                  <Link href={`/admin/leads/${l.id}`} className="font-medium text-brand hover:underline">
                    {l.customerName}
                  </Link>
                  <span className="block text-xs text-foreground/50">{l.customerEmail}</span>
                  {heardLabel(l.message) && <span className="block text-xs text-foreground/50">Heard: {heardLabel(l.message)}</span>}
                </td>
                <td className="px-4 py-3">{l.eventType}</td>
                <td className="px-4 py-3">
                  {eventDayLabel(l) ?? '—'}
                  {needsCallFirst(l, today) && (
                    <span className="mt-1 block w-fit rounded-full bg-red-100 px-2 py-0.5 text-xs font-semibold text-red-800">
                      {daysUntilEvent(l, today) === 0 ? 'Today: call now' : `In ${daysUntilEvent(l, today)} day${daysUntilEvent(l, today) === 1 ? '' : 's'}: call first`}
                    </span>
                  )}
                </td>
                <td className="px-4 py-3">
                  {l.headcountMin || l.headcountMax ? `${l.headcountMin ?? '?'}–${l.headcountMax ?? '?'}` : '—'}
                </td>
                <td className="px-4 py-3">{l.budget ?? '—'}</td>
                <td className="px-4 py-3">
                  <span className={`rounded-full px-2.5 py-1 text-xs font-medium ${LEAD_BADGE[l.status] ?? 'bg-black/5'}`}>
                    {l.status.replace('_', ' ').toLowerCase()}
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}
