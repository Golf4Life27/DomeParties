'use client'

import { use, useEffect, useState } from 'react'
import Link from 'next/link'
import { track } from '@/lib/track'
import { HEARD_OPTIONS, HEARD_DETAIL_PROMPT, type HeardOption } from '@/lib/heard'

const EVENT_TYPES = [
  { key: 'CORPORATE', label: '💼 Corporate / team' },
  { key: 'LEAGUE', label: '🏆 League' },
  { key: 'BACHELOR', label: '🥂 Bachelor(ette)' },
  { key: 'GROUP', label: '🎉 Large group' },
  { key: 'OTHER', label: '✨ Something else' },
]
const BUDGETS = ['Under $1,000', '$1,000–$2,500', '$2,500–$5,000', '$5,000–$10,000', '$10,000+', 'Not sure yet']
const MUST_HAVES = ['Private space', 'Full bar', 'Catered food', 'AV / presentation', 'Décor', 'Photographer']

type Search = Promise<Record<string, string | string[] | undefined>>

/** First value of a query param, trimmed and length-capped, or '' when absent. */
function q(sp: Record<string, string | string[] | undefined>, key: string, max = 200): string {
  const raw = sp[key]
  const v = Array.isArray(raw) ? raw[0] : raw
  return typeof v === 'string' ? v.trim().slice(0, max) : ''
}

export default function InquirePage({ searchParams }: { searchParams: Search }) {
  // Prefill from the query string so Birdie can hand a guest a one-click link
  // with everything she already learned in the chat filled in. She used to
  // promise "I'll pass this to the team" and then have nowhere to put it; this
  // form already fires the urgent staff alert and the instant auto-response, so
  // routing her through it is what makes that promise true.
  //
  // Read as useState initialisers rather than an effect: it runs once, and this
  // project's lint forbids setState inside an effect.
  const sp = use(searchParams)
  const presetType = EVENT_TYPES.some((t) => t.key === q(sp, 'eventType'))
    ? q(sp, 'eventType')
    : 'CORPORATE'

  const [eventType, setEventType] = useState(presetType)
  const [preferredDate, setPreferredDate] = useState(
    /^\d{4}-\d{2}-\d{2}$/.test(q(sp, 'date')) ? q(sp, 'date') : '',
  )
  const [dateFlexible, setDateFlexible] = useState(false)
  const [headcountMin, setHeadcountMin] = useState(q(sp, 'guests', 4).replace(/\D/g, ''))
  const [headcountMax, setHeadcountMax] = useState('')
  const [budget, setBudget] = useState(BUDGETS.includes(q(sp, 'budget')) ? q(sp, 'budget') : '')
  const [mustHaves, setMustHaves] = useState<string[]>([])
  const [customerName, setName] = useState(q(sp, 'name', 120))
  const [customerEmail, setEmail] = useState(q(sp, 'email', 160))
  const [customerPhone, setPhone] = useState(q(sp, 'phone', 40))
  const [message, setMessage] = useState(q(sp, 'message', 2000))
  const [heard, setHeard] = useState<HeardOption | ''>('')
  const [heardDetail, setHeardDetail] = useState('')
  const [busy, setBusy] = useState(false)
  // A family sent here from the booking page with a short-notice date already
  // typed their email there; it comes through sessionStorage, never the address.
  useEffect(() => {
    try {
      const raw = sessionStorage.getItem('dome:inquire-prefill')
      if (!raw) return
      sessionStorage.removeItem('dome:inquire-prefill')
      const saved = JSON.parse(raw) as { email?: unknown }
      if (typeof saved.email === 'string' && saved.email.length <= 160) {
        // eslint-disable-next-line react-hooks/set-state-in-effect
        setEmail((cur) => cur || saved.email as string)
      }
    } catch {
      // Storage blocked or bad data: the form just starts without the email.
    }
  }, [])
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState(false)
  // Birdie appends ?src=birdie, so staff can see which leads the chatbot earned.
  const source = q(sp, 'src') === 'birdie' ? 'chatbot' : 'website'

  // Size used to offer the instant route after they send the request. Large
  // Group packages book online from 13 guests; past 100 the events team should
  // plan it, so no instant offer. Leagues are run differently and never offered.
  const groupSize = parseInt(headcountMax || headcountMin || '0', 10) || 0
  const offerInstant = eventType !== 'LEAGUE' && groupSize >= 13 && groupSize <= 100

  function toggleMust(m: string) {
    setMustHaves((s) => (s.includes(m) ? s.filter((x) => x !== m) : [...s, m]))
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    setError(null)
    if (!customerName.trim() || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(customerEmail)) {
      setError('Please enter your name and a valid email.')
      return
    }
    if (!heard) {
      setError('Please tell us how you heard about us.')
      return
    }
    setBusy(true)
    const res = await fetch('/api/leads', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        eventType,
        preferredDate: preferredDate || null,
        dateFlexible,
        headcountMin: headcountMin ? parseInt(headcountMin, 10) : null,
        headcountMax: headcountMax ? parseInt(headcountMax, 10) : null,
        budget: budget || null,
        mustHaves,
        customerName,
        customerEmail,
        customerPhone: customerPhone || null,
        message: message || null,
        source,
        heardAbout: heard,
        heardAboutDetail: HEARD_DETAIL_PROMPT[heard] ? heardDetail.trim() || null : null,
      }),
    })
    setBusy(false)
    if (res.ok) {
      // The lead id doubles as the Meta event id so the pixel event and the
      // server's Conversions API event dedupe into one conversion.
      const data = await res.json().catch(() => null)
      track('generate_lead', { eventId: data?.id })
      // Hand what they just typed to the booking page in this tab only, so the
      // "see my price" button below opens with their group size, date and
      // email filled in. Kept out of the URL on purpose: page addresses are
      // sent to the ad pixel, and an email address does not belong there.
      try {
        sessionStorage.setItem(
          'dome:prefill',
          JSON.stringify({
            eventType: 'GROUP',
            guests: groupSize,
            date: preferredDate || null,
            email: customerEmail,
          }),
        )
      } catch {}
      setDone(true)
    }
    else setError('Something went wrong. Please try again or call us.')
  }

  return (
    <main className="flex-1">
      <header className="bg-brand-dark text-white">
        <div className="mx-auto flex max-w-3xl items-center justify-between px-6 py-4">
          <Link href="/" className="font-bold">Whitetail Ridge Golf Dome</Link>
          <Link href="/book" className="text-sm text-white/80 hover:text-white">Instant book →</Link>
        </div>
      </header>

      <div className="mx-auto max-w-2xl px-6 py-10">
        {done ? (
          <div className="rounded-2xl bg-surface p-8 text-center shadow-sm ring-1 ring-white/10">
            <div className="text-5xl">🎉</div>
            <h1 className="mt-4 text-2xl font-bold text-brand">Request received!</h1>
            <p className="mt-2 text-foreground/70">
              Check your inbox — we just sent a confirmation. Our events team will follow up
              shortly with a custom proposal (usually within one business day).
            </p>
            {offerInstant && (
              // Nearly every quote request is a group the online Large Group
              // packages already cover, yet the only next step was waiting for a
              // call back. Offering the instant route here lets the ones who are
              // ready lock a date tonight; the request stays with the team either way.
              <div className="mt-6 rounded-xl border border-accent/50 bg-accent/10 p-5 text-left">
                <p className="font-semibold text-accent">Want it locked in now?</p>
                <p className="mt-1 text-sm text-foreground/80">
                  See the exact price for {groupSize} guests, pick an open time, and hold it with a
                  10% deposit. Takes about 3 minutes. Our team still has your request.
                </p>
                <Link
                  href="/book?from=quote"
                  className="mt-4 inline-block rounded-full bg-accent px-6 py-3 font-bold text-ink shadow transition hover:bg-accent-dark"
                >
                  See my price and open times →
                </Link>
              </div>
            )}
            <Link href="/" className="mt-6 inline-block text-sm font-medium text-brand hover:underline">
              ← Back to home
            </Link>
          </div>
        ) : (
          <form onSubmit={submit} className="animate-fade-up">
            <h1 className="text-3xl font-bold text-brand">Request a custom quote</h1>
            <p className="mt-1 text-foreground/60">
              For corporate outings, leagues, big groups, and custom events. Takes a minute —
              we&apos;ll reply fast.
            </p>

            <div className="mt-6 space-y-6 rounded-2xl bg-surface p-6 shadow-sm ring-1 ring-white/10">
              <div>
                <Label>Event type</Label>
                <div className="flex flex-wrap gap-2">
                  {EVENT_TYPES.map((e) => (
                    <button
                      type="button"
                      key={e.key}
                      onClick={() => setEventType(e.key)}
                      className={`rounded-full px-4 py-2 text-sm font-medium ring-1 transition ${
                        eventType === e.key ? 'bg-brand text-ink ring-brand' : 'bg-surface ring-white/15 hover:ring-brand'
                      }`}
                    >
                      {e.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="grid gap-4 sm:grid-cols-2">
                <div>
                  <Label>Preferred date</Label>
                  <input type="date" value={preferredDate} onChange={(e) => setPreferredDate(e.target.value)} className={input} />
                  <label className="mt-2 flex items-center gap-2 text-sm text-foreground/70">
                    <input type="checkbox" checked={dateFlexible} onChange={(e) => setDateFlexible(e.target.checked)} />
                    My dates are flexible
                  </label>
                </div>
                <div>
                  <Label>Estimated headcount</Label>
                  <div className="flex items-center gap-2">
                    <input type="number" min="1" placeholder="Min" value={headcountMin} onChange={(e) => setHeadcountMin(e.target.value)} className={input} />
                    <span className="text-foreground/40">–</span>
                    <input type="number" min="1" placeholder="Max" value={headcountMax} onChange={(e) => setHeadcountMax(e.target.value)} className={input} />
                  </div>
                </div>
              </div>

              <div>
                <Label>Budget range</Label>
                <select value={budget} onChange={(e) => setBudget(e.target.value)} className={input}>
                  <option value="">Select a range (optional)</option>
                  {BUDGETS.map((b) => <option key={b} value={b}>{b}</option>)}
                </select>
              </div>

              <div>
                <Label>Must-haves</Label>
                <div className="flex flex-wrap gap-2">
                  {MUST_HAVES.map((m) => (
                    <button
                      type="button"
                      key={m}
                      onClick={() => toggleMust(m)}
                      className={`rounded-full px-3 py-1.5 text-sm ring-1 transition ${
                        mustHaves.includes(m) ? 'bg-brand text-ink ring-brand' : 'bg-surface ring-white/15 hover:ring-brand'
                      }`}
                    >
                      {mustHaves.includes(m) ? '✓ ' : ''}{m}
                    </button>
                  ))}
                </div>
              </div>

              <div className="grid gap-4 sm:grid-cols-2">
                <div>
                  <Label>Your name</Label>
                  <input value={customerName} onChange={(e) => setName(e.target.value)} className={input} placeholder="Jordan Smith" />
                </div>
                <div>
                  <Label>Email</Label>
                  <input type="email" value={customerEmail} onChange={(e) => setEmail(e.target.value)} className={input} placeholder="you@email.com" />
                </div>
                <div>
                  <Label>Phone (optional)</Label>
                  <input value={customerPhone} onChange={(e) => setPhone(e.target.value)} className={input} placeholder="(555) 555-5555" />
                </div>
              </div>

              <div>
                <Label>How did you hear about us?</Label>
                <select value={heard} onChange={(e) => setHeard(e.target.value as HeardOption | '')} className={input}>
                  <option value="">Choose one</option>
                  {HEARD_OPTIONS.map((o) => (
                    <option key={o} value={o}>
                      {o}
                    </option>
                  ))}
                </select>
                {heard && HEARD_DETAIL_PROMPT[heard] && (
                  <input
                    value={heardDetail}
                    onChange={(e) => setHeardDetail(e.target.value)}
                    maxLength={80}
                    className={`${input} mt-2`}
                    placeholder={HEARD_DETAIL_PROMPT[heard]}
                  />
                )}
              </div>

              <div>
                <Label>Anything else?</Label>
                <textarea value={message} onChange={(e) => setMessage(e.target.value)} rows={3} className={input} placeholder="Tell us about your event…" />
              </div>

              {error && <p className="text-sm text-red-400">{error}</p>}

              <button
                disabled={busy}
                className="w-full rounded-full bg-accent px-6 py-4 text-lg font-bold text-ink shadow transition hover:bg-accent-dark hover:text-ink disabled:opacity-60"
              >
                {busy ? 'Sending…' : 'Send my request →'}
              </button>
              <p className="text-center text-xs text-foreground/50">
                Prefer to book instantly? <Link href="/book" className="text-brand hover:underline">Book a standard package →</Link>
              </p>
            </div>
          </form>
        )}
      </div>
    </main>
  )
}

const input = 'w-full rounded-lg border border-white/20 px-4 py-3 outline-none focus:border-brand'

function Label({ children }: { children: React.ReactNode }) {
  return <label className="mb-2 block text-sm font-medium text-foreground/80">{children}</label>
}
