'use client'

import { useRouter } from 'next/navigation'
import { useState } from 'react'
import { formatCents } from '@/lib/money'
import { portionNote } from '@/lib/portion'

type Fnb = {
  id: string
  name: string
  description: string
  price: number
  pricingType: 'PER_PERSON' | 'FLAT' | string
  dietaryNotes: string | null
}

// Food is chosen after the deposit now. One tap adds the package; the cost goes
// on the balance due at the event, so nothing is charged here.
export default function FoodPicker({
  bookingId,
  headcount,
  packages,
  current,
  phoneCutoff,
  venuePhone,
}: {
  bookingId: string
  headcount: number
  packages: Fnb[]
  current: string | null
  phoneCutoff: boolean
  venuePhone: string
}) {
  const router = useRouter()
  const [busyId, setBusyId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  if (current) {
    return (
      <p className="mt-3 rounded-xl bg-brand-light p-4 text-sm font-semibold text-brand">
        ✓ {current} is on your party. To change it, call {venuePhone}.
      </p>
    )
  }
  if (phoneCutoff) {
    return (
      <p className="mt-3 rounded-xl border border-white/15 bg-surface p-4 text-sm text-foreground/70">
        Your party is coming up soon, so food is added by phone. Call {venuePhone} and we&apos;ll set it up.
      </p>
    )
  }

  async function add(f: Fnb) {
    setBusyId(f.id)
    setError(null)
    const res = await fetch(`/api/bookings/${bookingId}/add-food`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fnbPackageId: f.id }),
    })
    setBusyId(null)
    if (res.ok) router.refresh()
    else {
      const d = await res.json().catch(() => null)
      setError(d?.error ?? `Could not add — please call ${venuePhone}.`)
    }
  }

  return (
    <div className="mt-4 space-y-3">
      {error && <p className="rounded-lg bg-red-400/10 p-3 text-sm text-red-300 ring-1 ring-red-400/30">{error}</p>}
      {packages.map((f) => (
        <div key={f.id} className="flex items-center gap-3 rounded-xl border border-white/15 bg-surface p-4">
          <div className="flex-1">
            <span className="font-semibold">{f.name}</span>
            <p className="text-sm text-foreground/70">{f.description}</p>
            {portionNote(f) && <p className="mt-1 text-sm font-semibold text-foreground/90">{portionNote(f)}</p>}
            {f.dietaryNotes && <p className="mt-0.5 text-xs text-foreground/50">{f.dietaryNotes}</p>}
            <p className="mt-1 text-sm font-semibold text-brand">
              {f.pricingType === 'PER_PERSON'
                ? `${formatCents(f.price)} /guest (${formatCents(f.price * headcount)} for ${headcount} guests)`
                : formatCents(f.price)}
            </p>
          </div>
          <button
            onClick={() => add(f)}
            disabled={busyId !== null}
            className="rounded-full bg-white/10 px-4 py-2 text-sm font-semibold transition hover:bg-brand hover:text-ink disabled:opacity-60"
          >
            {busyId === f.id ? 'Adding…' : 'Add'}
          </button>
        </div>
      ))}
    </div>
  )
}
