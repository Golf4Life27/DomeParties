import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { getBayRate } from '@/lib/pricing'
import { activeWaiver } from '@/lib/waiver'

// Catalog for the booking wizard: active packages, F&B, add-ons, and settings.
// Each package gets a display price: BAY_RATE → a "from" estimate; otherwise the
// per-person or flat price.
export async function GET() {
  const [setting, packages, fnb, addOns] = await Promise.all([
    prisma.setting.findUniqueOrThrow({ where: { id: 1 } }),
    prisma.package.findMany({
      where: { active: true },
      orderBy: { sortOrder: 'asc' },
    }),
    prisma.fnbPackage.findMany({ where: { active: true }, orderBy: { sortOrder: 'asc' } }),
    prisma.addOn.findMany({ where: { active: true }, orderBy: { sortOrder: 'asc' } }),
  ])

  const enriched = await Promise.all(
    packages.map(async (p) => {
      let displayPrice = p.flatPrice
      let displayUnit: 'from' | 'guest' | 'flat' = 'flat'
      if (p.pricingType === 'BAY_RATE') {
        const hours = p.durationMinutes / 60
        const { perBayTotal } = await getBayRate(p.bays, hours, null, null, p.rateTag)
        displayPrice = p.bays * perBayTotal
        displayUnit = 'from'
      } else if (p.pricingType === 'PER_PERSON') {
        displayPrice = p.pricePerPerson
        displayUnit = 'guest'
      }
      return { ...p, displayPrice, displayUnit }
    }),
  )

  const waiver = await activeWaiver()
  // This route is public, so it sends only the settings the booking page reads.
  // It used to send the whole settings row, which put the staff alert email
  // addresses (and internal fields like the digest date) in front of anyone who
  // opened the URL.
  const publicSetting = {
    bayCapacity: setting.bayCapacity,
    leadTimeDaysOnline: setting.leadTimeDaysOnline,
    maxGolfers: setting.maxGolfers,
    maxFnbGuests: setting.maxFnbGuests,
    depositPercent: setting.depositPercent,
    cardFeePct: setting.cardFeePct,
    serviceChargePct: setting.serviceChargePct,
    taxPct: setting.taxPct,
    cancelHoursLarge: setting.cancelHoursLarge,
    cancelHoursSmall: setting.cancelHoursSmall,
    cancelLargeThreshold: setting.cancelLargeThreshold,
  }
  return NextResponse.json({ setting: publicSetting, packages: enriched, fnb, addOns, waiver })
}
