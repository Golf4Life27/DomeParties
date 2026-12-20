import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { prisma } from '@/lib/db'
import { availability } from '@/lib/availability'
import { baysFor } from '@/lib/pricing'
import { addDays, todayStr } from '@/lib/time'

const schema = z.object({
  partySize: z.coerce.number().int().min(1).max(300),
  packageId: z.string().min(1),
  count: z.coerce.number().int().min(1).max(8).default(6),
})

/** How far forward to look for open dates. */
const SCAN_DAYS = 45

// GET /api/availability/open-dates?partySize=12&packageId=...&count=6
//
// The date screen used to open on a blank date box. Since Nov 1, 37 of the 50
// families who gave an email and never picked a time had already chosen a
// package, so they stopped on that blank box: they had to guess a date, and a
// guess inside the online notice window, on a closed day or on a full day came
// back empty. This hands back the next dates that really have a start time, so
// the screen opens on dates a family can tap. Cached occupancy only (no
// Trackman refresh per day scanned); the date they tap is re-checked live when
// its times load, and again at checkout.
export async function GET(req: NextRequest) {
  const sp = req.nextUrl.searchParams
  const parsed = schema.safeParse({
    partySize: sp.get('partySize'),
    packageId: sp.get('packageId'),
    count: sp.get('count') ?? undefined,
  })
  if (!parsed.success) {
    return NextResponse.json({ error: 'Invalid query', details: parsed.error.issues }, { status: 400 })
  }
  const { partySize, packageId, count } = parsed.data
  const [setting, pkg] = await Promise.all([
    prisma.setting.findUniqueOrThrow({ where: { id: 1 } }),
    prisma.package.findUnique({ where: { id: packageId } }),
  ])
  if (!pkg) return NextResponse.json({ error: 'Unknown package' }, { status: 404 })

  const baysNeeded =
    pkg.pricingType === 'BAY_RATE'
      ? pkg.dynamicBays
        ? Math.max(pkg.bays, baysFor(partySize, setting.bayCapacity))
        : pkg.bays
      : baysFor(partySize, setting.bayCapacity)

  const start = addDays(todayStr(), setting.leadTimeDaysOnline)
  const dates: { date: string; times: number; firstLabel: string }[] = []
  for (let i = 0; i < SCAN_DAYS && dates.length < count; i++) {
    const date = addDays(start, i)
    const slots = await availability.getSlots(date, baysNeeded, pkg.durationMinutes)
    if (slots.length > 0) dates.push({ date, times: slots.length, firstLabel: slots[0].label })
  }
  return NextResponse.json({ dates })
}
