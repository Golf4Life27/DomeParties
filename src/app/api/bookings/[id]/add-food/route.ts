import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { addFoodToBooking, BookingIncompleteError } from '@/lib/booking'

const schema = z.object({ fnbPackageId: z.string().min(1) })

// POST /api/bookings/[id]/add-food — food chosen after the deposit; the cost
// lands on the balance due at the event.
export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params
  const body = await req.json().catch(() => null)
  const parsed = schema.safeParse(body)
  if (!parsed.success) return NextResponse.json({ error: 'Invalid' }, { status: 400 })
  try {
    const result = await addFoodToBooking(id, parsed.data.fnbPackageId)
    return NextResponse.json({ ok: true, ...result })
  } catch (e) {
    if (e instanceof BookingIncompleteError) {
      return NextResponse.json({ error: e.message }, { status: 400 })
    }
    // A second tap after the first one landed finds food already on the party.
    if ((e as { code?: string })?.code === 'P2025') {
      return NextResponse.json({ error: 'Food is already on your party.' }, { status: 409 })
    }
    console.error('add-food failed', e)
    return NextResponse.json({ error: 'Could not add food — please call us.' }, { status: 500 })
  }
}
