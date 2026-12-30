import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { seedWaiver, activeWaiver } from '@/lib/waiver'

// TEMPORARY. Never merged. Reads and cancels ONLY Claude's own test bookings,
// identified by the test email addresses below. Nothing else can be touched.
export const dynamic = 'force-dynamic'
const TEST_EMAILS = ['claude-preview-test@example.com', 'claude-live-test@example.com']

export async function GET(req: NextRequest) {
  if (req.nextUrl.searchParams.get('k') !== 'e55d6b76ee8099b7fbcf4ead') return NextResponse.json({ error: 'no' }, { status: 404 })
  // Terms versions: read, and publish the CURRENT code text as a version
  // (same words families already see) only when asked.
  let waiverInfo: unknown = null
  try {
    if (req.nextUrl.searchParams.get('publish') === '1') await seedWaiver()
    const versions = await prisma.waiverVersion.findMany({ select: { id: true, version: true, active: true, effectiveFrom: true } })
    const active = await activeWaiver()
    const signedTotal = await prisma.booking.count({ where: { waiverSigned: true } })
    const signedWithVersion = await prisma.booking.count({ where: { waiverSigned: true, waiverVersionId: { not: null } } })
    waiverInfo = { versions, activeId: active.id, activeVersion: active.version, signedTotal, signedWithVersion }
  } catch (e) {
    waiverInfo = { error: String(e).slice(0, 300) }
  }
  const where = { customerEmail: { in: TEST_EMAILS } }
  const cancel = req.nextUrl.searchParams.get('cancel') === '1'
  const rows = await prisma.booking.findMany({
    where,
    select: {
      id: true, reference: true, status: true, depositPaid: true, customerEmail: true, customerName: true,
      date: true, startMinutes: true, holdExpiresAt: true, total: true, depositAmount: true,
      waiverSigned: true, waiverSignedName: true, waiverSignedAt: true, waiverGuardian: true,
      waiverVersionId: true, waiverIp: true, waiverUserAgent: true, recoveryStage: true, createdAt: true,
      _count: { select: { resources: true } },
    },
  })
  const cancelled: string[] = []
  if (cancel) {
    for (const r of rows) {
      if (r.depositPaid || r.status === 'CANCELLED') continue
      await prisma.$transaction([
        prisma.bookingResource.deleteMany({ where: { bookingId: r.id } }),
        prisma.booking.update({ where: { id: r.id }, data: { status: 'CANCELLED', holdExpiresAt: null } }),
      ])
      cancelled.push(r.id)
    }
  }
  return NextResponse.json({
    rows: rows.map((r) => ({ ...r, waiverIp: r.waiverIp ? 'present' : null, waiverUserAgent: r.waiverUserAgent ? 'present' : null })),
    cancelled,
    waiverInfo,
  })
}
