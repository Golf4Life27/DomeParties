import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { computeQuote } from '@/lib/pricing'

// TEMPORARY read-only check. Never merged. No contact details returned.
export const dynamic = 'force-dynamic'

const ctDay = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(d)
const days = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 864e5)

export async function GET(req: NextRequest) {
  if (req.nextUrl.searchParams.get('k') !== 'e55d6b76ee8099b7fbcf4ead') return NextResponse.json({ error: 'no' }, { status: 404 })
  const from = new Date(req.nextUrl.searchParams.get('from') ?? '2026-11-30T06:00:00Z')
  const rows = await prisma.booking.findMany({
    where: { createdAt: { gte: from }, customerEmail: { not: null }, packageId: { not: null } },
    include: { package: true },
    orderBy: { createdAt: 'asc' },
  })
  const noPkg = await prisma.booking.findMany({
    where: { createdAt: { gte: from }, customerEmail: { not: null }, packageId: null, status: 'DRAFT' },
    select: { createdAt: true, eventType: true, partySize: true, utmSource: true, utmCampaign: true, utmContent: true, fbclid: true, landingPath: true },
  })
  const out = []
  for (const b of rows) {
    const created = ctDay(b.createdAt)
    const dateSet = b.date.getUTCFullYear() > 2000
    const dateStr = dateSet ? b.date.toISOString().slice(0, 10) : null
    let total: number | null = null
    let deposit: number | null = null
    if (dateStr && b.startMinutes > 0 && b.packageId) {
      try {
        const q = await computeQuote({ partySize: b.partySize, fnbGuests: b.fnbGuests, packageId: b.packageId, dateStr, startMinutes: b.startMinutes, addOns: [] })
        total = q.total; deposit = q.depositAmount
      } catch { /* ignore */ }
    }
    out.push({
      created, hourCT: Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', hour: 'numeric', hour12: false }).format(b.createdAt)),
      fb: !!(b.fbclid || /facebook|fb|ig|instagram|meta/i.test(b.utmSource ?? '')), campaign: b.utmCampaign, content: b.utmContent, landing: b.landingPath,
      eventType: b.eventType, guests: b.partySize, fnb: b.fnbGuests, pkg: b.package?.name ?? null,
      date: dateStr, daysOut: dateStr ? days(created, dateStr) : null, weekday: dateStr ? new Date(`${dateStr}T12:00:00Z`).getUTCDay() : null,
      start: b.startMinutes || null, name: !!b.customerName, phone: !!b.customerPhone, waiver: b.waiverSigned,
      status: b.status, paid: b.depositPaid, recovery: b.recoveryStage, total, deposit,
    })
  }
  return NextResponse.json({
    now: new Date().toISOString(), from,
    noPackage: { count: noPkg.length, fb: noPkg.filter((b) => b.fbclid || /facebook|fb|ig|instagram|meta/i.test(b.utmSource ?? '')).length,
      byCampaign: noPkg.reduce((m: Record<string, number>, b) => { const k = b.utmCampaign ?? '(none)'; m[k] = (m[k] ?? 0) + 1; return m }, {}),
      sizes: noPkg.map((b) => b.partySize) },
    rows: out,
  })
}
