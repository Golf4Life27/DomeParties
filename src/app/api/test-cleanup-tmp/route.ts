import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/db'

// TEMPORARY. Never merged. Reads and cancels ONLY Claude's own test bookings,
// identified by the test email addresses below. Nothing else can be touched.
export const dynamic = 'force-dynamic'
const TEST_EMAILS = ['claude-preview-test@example.com', 'claude-live-test@example.com']

export async function GET(req: NextRequest) {
  if (req.nextUrl.searchParams.get('k') !== 'e55d6b76ee8099b7fbcf4ead') return NextResponse.json({ error: 'no' }, { status: 404 })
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
  })
}
