'use client'

import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import Link from 'next/link'
import { formatCents } from '@/lib/money'
import { minutesToLabel, formatDateLong } from '@/lib/time'
import { track } from '@/lib/track'
import { VENUE } from '@/lib/venue'
import PaymentStep from './PaymentStep'
import { HEARD_OPTIONS, HEARD_DETAIL_PROMPT, readHeard, type HeardOption } from '@/lib/heard'
import { portionNote } from '@/lib/portion'

// ---- Types (mirror the catalog API) ---------------------------------------
type Pkg = {
  id: string
  name: string
  tier: string
  eventType: string
  description: string
  includes: string[]
  durationMinutes: number
  bays: number
  pricingType: 'PER_PERSON' | 'FLAT' | 'BAY_RATE'
  pricePerPerson: number
  flatPrice: number
  displayPrice: number
  displayUnit: 'from' | 'guest' | 'flat'
  minGuests: number
  maxGuests: number
  popular: boolean
}
type Fnb = {
  id: string
  name: string
  description: string
  pricingType: 'PER_PERSON' | 'FLAT'
  price: number
  dietaryNotes?: string | null
}
type AddOn = {
  id: string
  name: string
  description: string
  category: string
  price: number
  unit: 'FLAT' | 'PER_PERSON' | 'PER_30_MIN'
  choiceCount: number
  choiceList: string[]
}
type Waiver = { version: string; title: string; body: string }
type Setting = {
  bayCapacity: number
  leadTimeDaysOnline: number
  maxGolfers: number
  maxFnbGuests: number
  depositPercent: number
  cardFeePct: number
  serviceChargePct: number
  taxPct: number
  cancelHoursLarge: number
  cancelHoursSmall: number
  cancelLargeThreshold: number
}
type Slot = {
  startMinutes: number
  endMinutes: number
  label: string
  availableBays: number
  peak: boolean
  afterHours?: boolean
}
type Quote = {
  baysNeeded: number
  durationMinutes: number
  lines: { label: string; detail?: string; amount: number }[]
  total: number
  depositAmount: number
  depositPercent: number
  balanceDue: number
  perPersonEffective: number
  serviceChargePct: number
  taxPct: number
}

const EVENT_TYPES = [
  { key: 'BIRTHDAY', label: '🎂 Birthday', instant: true },
  { key: 'GROUP', label: '🎉 Group hangout', instant: true },
  { key: 'CORPORATE', label: '💼 Corporate', instant: false },
  { key: 'LEAGUE', label: '🏆 League', instant: false },
  { key: 'OTHER', label: '✨ Something else', instant: false },
] as const

// Step numbers are kept as they were (0-6) because saved drafts, reminder links
// and the step tracking all speak in these numbers.
//
// Food and extras (steps 3-4) are no longer part of the path to the deposit.
// Since Sep 1, 91 of 106 families who picked a time quit before typing their
// name, and none of the 14 who came from ads since Nov 2 got past that point.
// So the time screen now asks for a name and phone (the party is held for a
// person staff can call), the next screen is the terms, then the deposit, and
// food is chosen after paying, on the event page. Each screen saves something
// the last one didn't (time, name and phone, signed terms, payment), so the
// booking record shows exactly which screen a family stopped on.
const STEPS = ['Start', 'Package', 'Date & time', 'Your details', 'Pay']
const progressIndex = (step: number) => (step <= 2 ? step : step <= 5 ? 3 : 4)

function formatDateShort(dateStr: string): string {
  const [y, m, d] = dateStr.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  })
}

function todayLocal(): string {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

export default function BookPage() {
  const [step, setStep] = useState(0)
  const [catalog, setCatalog] = useState<{
    setting: Setting
    packages: Pkg[]
    fnb: Fnb[]
    addOns: AddOn[]
    waiver?: Waiver
  } | null>(null)

  // selections
  const [eventType, setEventType] = useState<string>('BIRTHDAY')
  const [email, setEmail] = useState('')
  const [partySize, setPartySize] = useState(12)
  const [fnbGuests, setFnbGuests] = useState(0)
  const [packageId, setPackageId] = useState<string | null>(null)
  const [dateStr, setDateStr] = useState('')
  const [slots, setSlots] = useState<Slot[]>([])
  const [slotsLoading, setSlotsLoading] = useState(false)
  // The next dates that really have a start time, shown as one-tap buttons
  // when the date screen opens (see /api/availability/open-dates).
  const [openDates, setOpenDates] = useState<{ date: string; times: number; firstLabel: string }[] | null>(null)
  // Why a date came back empty, and the next one that isn't. Without these the
  // customer is guess-and-checking a calendar with no visible pattern.
  const [emptyReason, setEmptyReason] = useState<'closed' | 'too_soon' | 'full' | null>(null)
  const [nextAvailableDate, setNextAvailableDate] = useState<string | null>(null)
  // A lookup that FAILED, as distinct from one that found nothing. Telling
  // someone the dome is closed when we simply could not ask is the most
  // expensive wrong answer this page can give.
  const [slotsError, setSlotsError] = useState(false)
  // Rapid date clicking can land responses out of order; only the newest wins.
  const slotReqRef = useRef(0)
  // The hold box (name and phone) opens below the list of start times. On a
  // phone that list runs two buttons wide for a dozen rows or more, so the box
  // opened off screen and the tap looked like it did nothing. In the first 3
  // days of the open-dates screen, 6 families picked a time and none gave a
  // name. Tapping a time now brings the box into view.
  const holdRef = useRef<HTMLDivElement>(null)
  const [startMinutes, setStartMinutes] = useState<number | null>(null)
  const [fnbPackageId, setFnbPackageId] = useState<string | null>(null)
  const [addOns, setAddOns] = useState<Record<string, number>>({})
  const [addOnChoices, setAddOnChoices] = useState<Record<string, string[]>>({})
  const [name, setName] = useState('')
  const [phone, setPhone] = useState('')
  const [notes, setNotes] = useState('')
  const [heard, setHeard] = useState<HeardOption | ''>('')
  const [heardDetail, setHeardDetail] = useState('')
  const [waiverSigned, setWaiverSigned] = useState(false)
  const [waiverName, setWaiverName] = useState('')
  const [waiverGuardian, setWaiverGuardian] = useState(false)

  const [embedded, setEmbedded] = useState(false)
  const [draftId, setDraftId] = useState<string | null>(null)
  const [quote, setQuote] = useState<Quote | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [payment, setPayment] = useState<{
    mode: 'dev' | 'stripe' | 'covered'
    clientSecret: string | null
    depositAmount: number
  } | null>(null)
  const [giftCode, setGiftCode] = useState('')
  const [giftApplied, setGiftApplied] = useState(0)
  const [giftError, setGiftError] = useState<string | null>(null)
  const [promoCode, setPromoCode] = useState('')
  const [promoApplied, setPromoApplied] = useState(0)
  const [promoError, setPromoError] = useState<string | null>(null)

  // Errors render at the top of the step. With the pay button now also in the
  // bottom bar on phones, bring the message into view so a missed tick box is
  // seen rather than read as a button that does nothing.
  useEffect(() => {
    if (error) window.scrollTo({ top: 0, behavior: 'smooth' })
  }, [error])

  // Load catalog
  useEffect(() => {
    fetch('/api/catalog')
      .then((r) => r.json())
      .then(setCatalog)
      .catch(() => setError('Could not load packages. Please refresh.'))
  }, [])

  // SCREENSHOT-ONLY demo (temporary branch, never merged): opens the date
  // screen for a 12-guest birthday with no draft, so nothing is written.
  useEffect(() => {
    if (!catalog) return
    if (new URLSearchParams(window.location.search).get('demo') !== '1') return
    /* eslint-disable react-hooks/set-state-in-effect */
    setEventType('BIRTHDAY')
    setPartySize(12)
    setPackageId('cmrqqn88c001p04l4xaeis7j7')
    setStep(2)
    /* eslint-enable react-hooks/set-state-in-effect */
  }, [catalog])

  // Embedded mode (in an iframe on the marketing site): hide chrome + auto-resize.
  // Set after mount (not a lazy initializer) to avoid an SSR hydration mismatch.
  useEffect(() => {
    if (new URLSearchParams(window.location.search).get('embed') === '1') {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setEmbedded(true)
    }
  }, [])

  useEffect(() => {
    if (!embedded) return
    const post = () =>
      window.parent?.postMessage(
        { type: 'dome:height', height: document.documentElement.scrollHeight },
        '*',
      )
    post()
    const ro = new ResizeObserver(post)
    ro.observe(document.body)
    return () => ro.disconnect()
  }, [embedded, step])

  // Prefill from a quote request just sent in this tab (see /inquire). Read
  // once and removed, so a later visit starts clean. A recovery link (?draft=)
  // wins: that family already has choices saved.
  useEffect(() => {
    const sp = new URLSearchParams(window.location.search)
    if (sp.get('draft')) return
    let raw: string | null = null
    try {
      raw = sessionStorage.getItem('dome:prefill')
      sessionStorage.removeItem('dome:prefill')
    } catch {}
    if (!raw) return
    try {
      const p = JSON.parse(raw) as { eventType?: string; guests?: number; date?: string | null; email?: string }
      /* eslint-disable react-hooks/set-state-in-effect */
      if (p.eventType && EVENT_TYPES.some((e) => e.key === p.eventType && e.instant)) setEventType(p.eventType)
      if (typeof p.guests === 'number' && p.guests > 0) setPartySize(p.guests)
      if (p.date && /^\d{4}-\d{2}-\d{2}$/.test(p.date)) setDateStr(p.date)
      if (p.email) setEmail(p.email)
      /* eslint-enable react-hooks/set-state-in-effect */
    } catch {}
  }, [])

  // Resume an abandoned cart from a recovery link (?draft=<id>)
  useEffect(() => {
    const draft = new URLSearchParams(window.location.search).get('draft')
    if (!draft) return
    fetch(`/api/bookings/${draft}`)
      .then((r) => r.json())
      .then(({ booking }) => {
        if (!booking || booking.status !== 'DRAFT') return
        setDraftId(booking.id)
        if (booking.customerEmail) setEmail(booking.customerEmail)
        if (booking.eventType) setEventType(booking.eventType)
        if (booking.partySize) setPartySize(booking.partySize)
        if (booking.fnbGuests) setFnbGuests(booking.fnbGuests)
        if (booking.packageId) setPackageId(booking.packageId)
        const ds = booking.date?.slice(0, 10)
        const hasDate = ds && ds !== '1970-01-01'
        if (hasDate) setDateStr(ds)
        if (booking.startMinutes) setStartMinutes(booking.startMinutes)
        setFnbPackageId(booking.fnbPackageId ?? null)
        if (booking.addOns?.length) {
          const m: Record<string, number> = {}
          const c: Record<string, string[]> = {}
          for (const a of booking.addOns) {
            m[a.addOnId] = a.quantity
            if (a.choices?.length) c[a.addOnId] = a.choices
          }
          setAddOns(m)
          setAddOnChoices(c)
        }
        if (booking.customerName) setName(booking.customerName)
        if (booking.customerPhone) setPhone(booking.customerPhone)
        if (booking.notes) {
          const h = readHeard(booking.notes)
          setNotes(h.rest)
          if (h.source) setHeard(h.source)
          if (h.detail) setHeardDetail(h.detail)
        }
        // Resume at the first incomplete step. A family who already chose a date
        // and time goes straight to "Your details" with every choice kept (food
        // and extras are optional and one Back away). Checkout re-checks the time,
        // and if it was taken meanwhile sends them back to pick another.
        // Without a name and phone they go back to the time screen, where the
        // time is picked again (re-checked against the calendar) and held.
        setStep(!booking.packageId ? 1 : hasDate && booking.startMinutes > 0 && booking.customerName ? 5 : 2)
      })
      .catch(() => {})
  }, [])

  // When resuming onto the date step with a saved date, (re)load its slots.
  useEffect(() => {
    if (step === 2 && dateStr && packageId && slots.length === 0 && !slotsLoading) {
      loadSlots(dateStr)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step])

  const selectedPkg = useMemo(
    () => catalog?.packages.find((p) => p.id === packageId) ?? null,
    [catalog, packageId],
  )

  const addOnSelections = useMemo(
    () =>
      Object.entries(addOns)
        .filter(([, q]) => q > 0)
        .map(([addOnId, quantity]) => ({
          addOnId,
          quantity,
          choices: addOnChoices[addOnId]?.length ? addOnChoices[addOnId] : undefined,
        })),
    [addOns, addOnChoices],
  )

  // Live quote whenever core selections change
  useEffect(() => {
    if (!packageId) return
    const controller = new AbortController()
    fetch('/api/quote', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        partySize,
        fnbGuests,
        packageId,
        fnbPackageId,
        addOns: addOnSelections,
        dateStr: dateStr || null,
        startMinutes,
      }),
      signal: controller.signal,
    })
      .then((r) => r.json())
      .then((d) => d.quote && setQuote(d.quote))
      .catch(() => {})
    return () => controller.abort()
  }, [packageId, partySize, fnbGuests, fnbPackageId, addOnSelections, dateStr, startMinutes])

  const patchDraft = useCallback(
    async (fields: Record<string, unknown>) => {
      if (!draftId) return
      await fetch(`/api/bookings/${draftId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(fields),
      })
    },
    [draftId],
  )

  const leadDays = catalog?.setting.leadTimeDaysOnline ?? 0
  // A date inside the online notice window is still pickable: it shows the
  // short-notice request below instead of a picker that silently refuses it.
  const minDate = todayLocal()
  // Hand-off to the quote request for a date inside the notice window. Only
  // non-personal details ride in the address (page addresses reach the ad
  // pixel); the email goes through sessionStorage.
  const shortNoticeHref = (() => {
    const params = new URLSearchParams()
    params.set('eventType', ['GROUP', 'CORPORATE', 'LEAGUE'].includes(eventType) ? eventType : 'OTHER')
    if (dateStr) params.set('date', dateStr)
    if (partySize) params.set('guests', String(partySize))
    const bits = [
      'Short notice',
      eventType === 'BIRTHDAY' ? 'birthday party' : null,
      dateStr ? `hoping for ${formatDateLong(dateStr)}` : null,
      partySize ? `${partySize} guests` : null,
      selectedPkg ? selectedPkg.name : null,
    ].filter(Boolean)
    params.set('message', bits.join(', ') + '.')
    return `/inquire?${params.toString()}`
  })()
  const goShortNotice = () => {
    try {
      if (email) sessionStorage.setItem('dome:inquire-prefill', JSON.stringify({ email }))
    } catch {
      // Storage blocked: the form still opens with the date and headcount filled.
    }
    window.location.href = shortNoticeHref
  }

  // ---- Step actions -------------------------------------------------------
  async function startBooking() {
    setError(null)
    // Custom/large event types go to the quote flow, not instant book.
    const et = EVENT_TYPES.find((e) => e.key === eventType)
    if (et && !et.instant) {
      window.location.href = '/inquire'
      return
    }
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
      setError('Please enter a valid email so we can send your confirmation.')
      return
    }
    setBusy(true)
    try {
      const res = await fetch('/api/bookings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, eventType }),
      })
      const data = await res.json().catch(() => null)
      // Nothing below is safe without a draft id, and there was no check here at
      // all: a failed POST left data.id undefined, yet the customer was advanced
      // to step 1 regardless. From there every save targeted
      // /api/bookings/undefined and silently failed, so they filled in a whole
      // booking that could never be completed. It also fired the conversion
      // event with an undefined id, which is why Meta counted 141 registrations
      // against 102 records that actually exist — 39 people walked into a dead
      // flow and were billed to the ad account as a success.
      if (!res.ok || !data?.id) {
        setError(
          data?.error === 'Invalid'
            ? 'That email doesn’t look right — please check it and try again.'
            : `Something went wrong starting your booking. Please try again, or call ${VENUE.phone}.`,
        )
        return
      }
      setDraftId(data.id)
      // Top-of-funnel conversion signal for ad delivery. The booking id is the
      // event id, matching the convention used by the lead and purchase events.
      // Fired only once a draft really exists, so the id can dedupe against the
      // server-side event.
      track('start_booking', { eventId: data.id, reference: data.reference })
      setStep(1)
    } catch {
      setError('Something went wrong. Please try again.')
    } finally {
      setBusy(false)
    }
  }

  async function choosePackage(p: Pkg) {
    setPackageId(p.id)
    const size = Math.min(Math.max(partySize, p.minGuests), p.maxGuests)
    setPartySize(size)
    await patchDraft({ packageId: p.id, partySize: size, fnbGuests })
    setStep(2)
  }

  const loadSlots = useCallback(
    async (date: string) => {
      if (!packageId) return
      const reqId = ++slotReqRef.current
      setSlotsLoading(true)
      setStartMinutes(null)
      // Clear the previous date's verdict before asking about this one. There
      // was no catch here and no reset: when the request failed, none of the
      // setters ran, `finally` stopped the spinner, and the page kept showing
      // the LAST date's answer as though it were this one's. Pick an open
      // Saturday in October after viewing a closed Tuesday and you were told
      // "We're not open for parties that day", with a next-opening button
      // pointing weeks into the past. The dates were never closed; the answer
      // on screen was left over.
      setSlots([])
      setEmptyReason(null)
      setNextAvailableDate(null)
      setSlotsError(false)
      try {
        const res = await fetch(
          `/api/availability?date=${date}&partySize=${partySize}&packageId=${packageId}`,
        )
        if (!res.ok) throw new Error(`availability ${res.status}`)
        const data = await res.json()
        if (slotReqRef.current !== reqId) return // a newer date won the race
        setSlots(data.slots ?? [])
        setEmptyReason(data.emptyReason ?? null)
        setNextAvailableDate(data.nextAvailableDate ?? null)
      } catch {
        if (slotReqRef.current !== reqId) return
        setSlotsError(true)
      } finally {
        if (slotReqRef.current === reqId) setSlotsLoading(false)
      }
    },
    [packageId, partySize],
  )

  // Load the next open dates when the date screen opens, so a family taps a
  // date that works instead of guessing one into a blank box.
  useEffect(() => {
    if (step !== 2 || !packageId) return
    const controller = new AbortController()
    fetch(`/api/availability/open-dates?partySize=${partySize}&packageId=${packageId}&count=6`, {
      signal: controller.signal,
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => setOpenDates(d?.dates ?? []))
      .catch(() => {})
    return () => controller.abort()
  }, [step, packageId, partySize])

  // A date is saved to the draft as soon as it is picked, before any time, so
  // the booking record shows which date a family looked at when they stop on
  // this screen. Nothing reads a draft's date without a start time (reminders
  // need both), and resuming a draft reloads that date's times.
  function pickDate(d: string) {
    setDateStr(d)
    if (!d) return
    loadSlots(d)
    patchDraft({ dateStr: d })
  }

  // Picking a time no longer moves on by itself: the hold box opens under the
  // times and asks who the party is for.
  async function chooseSlot(s: Slot) {
    setError(null)
    setStartMinutes(s.startMinutes)
    // Wait one frame so the box is on the page before scrolling to it.
    requestAnimationFrame(() =>
      holdRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' }),
    )
    await patchDraft({ dateStr, startMinutes: s.startMinutes })
  }

  // Reserve straight from the time screen. Families from the birthday ads
  // picked a time and then stopped: of 24 who picked one between Nov 30 and
  // Dec 29, 1 gave a name and none paid, while 14 of 37 other families gave a
  // name and 5 paid. Between the time and the payment form they met two screens
  // and up to nine fields. Now the time card holds what checkout needs (name,
  // mobile, the terms box) and goes straight to payment. The "how did you hear"
  // question stays, but optional; notes and food come after the deposit.
  async function reserveNow() {
    setError(null)
    if (!name.trim()) {
      setError('Please enter your name so we can reserve this time for you.')
      return
    }
    if (phone.replace(/\D/g, '').length < 10) {
      setError('Please enter a mobile number we can reach you at.')
      return
    }
    if (!waiverSigned) {
      setError('Please tick the box to agree to the reservation terms.')
      return
    }
    setBusy(true)
    try {
      await patchDraft({
        customerName: name.trim(),
        customerPhone: phone.trim(),
        ...(heard ? { heardAbout: heard } : {}),
        waiverSigned: true,
        // The name they just typed is the signature, as on the old details
        // screen until someone else signed.
        waiverSignedName: name.trim(),
        waiverGuardian,
        partySize,
        fnbGuests,
        addOns: addOnSelections,
      })
      setWaiverName(name.trim())
      const res = await fetch(`/api/bookings/${draftId}/checkout`, { method: 'POST' })
      const data = await res.json()
      if (!res.ok) {
        setError(data.error ?? 'Could not start checkout.')
        return
      }
      await refreshPayment()
      track('begin_checkout', { value: (quote?.total ?? 0) / 100, reference: draftId ?? undefined })
      setStep(6)
    } catch {
      setError('Checkout failed. Please try again.')
    } finally {
      setBusy(false)
    }
  }

  async function goToCheckout() {
    setError(null)
    if (!waiverSigned || !waiverName.trim()) {
      setError('Please review and accept the reservation terms and safety rules to continue.')
      return
    }
    if (!name.trim()) {
      setError('Please enter your name.')
      return
    }
    if (!heard) {
      setError('Please tell us how you heard about us.')
      return
    }
    setBusy(true)
    try {
      await patchDraft({
        customerName: name,
        customerPhone: phone,
        notes,
        heardAbout: heard,
        heardAboutDetail: HEARD_DETAIL_PROMPT[heard] ? heardDetail.trim() || null : null,
        waiverSigned: true,
        waiverSignedName: waiverName,
        waiverGuardian,
        // The authoritative hold prices from the DB — make sure guest counts
        // and every add-on (and its menu picks) are saved before checkout.
        partySize,
        fnbGuests,
        addOns: addOnSelections,
      })
      const res = await fetch(`/api/bookings/${draftId}/checkout`, { method: 'POST' })
      const data = await res.json()
      if (!res.ok) {
        setError(data.error ?? 'Could not start checkout.')
        if (data.code === 'CONFLICT') setStep(2)
        return
      }
      await refreshPayment()
      track('begin_checkout', { value: (quote?.total ?? 0) / 100, reference: draftId ?? undefined })
      setStep(6)
    } catch {
      setError('Checkout failed. Please try again.')
    } finally {
      setBusy(false)
    }
  }

  // Fetch (gift-aware) deposit payment info for the held booking.
  async function refreshPayment() {
    const res = await fetch(`/api/bookings/${draftId}/pay`, { method: 'POST' })
    const data = await res.json()
    if (res.ok) {
      setPayment({
        mode: data.payment.mode,
        clientSecret: data.payment.clientSecret,
        depositAmount: data.payment.amount,
      })
    }
  }

  async function applyPromo() {
    setPromoError(null)
    if (!promoCode.trim()) return
    const res = await fetch(`/api/bookings/${draftId}/apply-promo`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: promoCode }),
    })
    const data = await res.json()
    if (!res.ok) {
      setPromoError(data.error ?? 'Could not apply that code.')
      return
    }
    setPromoApplied(data.discount)
    await refreshPayment()
  }

  async function applyGift() {
    setGiftError(null)
    if (!giftCode.trim()) return
    const res = await fetch(`/api/bookings/${draftId}/redeem-gift`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: giftCode }),
    })
    const data = await res.json()
    if (!res.ok) {
      setGiftError(data.error ?? 'Could not apply gift card.')
      return
    }
    setGiftApplied(data.applied)
    await refreshPayment()
  }

  async function confirmCovered() {
    setBusy(true)
    const res = await fetch(`/api/bookings/${draftId}/confirm-covered`, { method: 'POST' })
    setBusy(false)
    if (res.ok) window.location.href = `/book/confirmation/${draftId}`
    else setError('Could not confirm. Please try again.')
  }

  if (!catalog) {
    return (
      <main className="flex flex-1 items-center justify-center p-10 text-foreground/60">
        Loading…
      </main>
    )
  }

  const currentEventType = EVENT_TYPES.find((e) => e.key === eventType)

  // Same arithmetic as OrderSummary (and the server's deposit intent): deposit
  // after any gift card, plus the card fee on what is left.
  const cardFeePct = catalog.setting.cardFeePct ?? 0
  const depositLeft = Math.max(0, (quote?.depositAmount ?? 0) - giftApplied)
  const dueNow = depositLeft + (cardFeePct > 0 ? Math.round((depositLeft * cardFeePct) / 100) : 0)

  // On a phone the order summary sits below the whole step, so the one number
  // that makes this easy (a small deposit today) was out of sight on every
  // screen where families stopped. This bar keeps it in view from the moment a
  // time is picked. Not shown when embedded: inside an auto-sized iframe a
  // fixed bar would sit at the bottom of the frame, not the screen.
  const showMobileBar = !embedded && !!quote && startMinutes !== null && step === 5

  return (
    <main className={`flex-1 ${showMobileBar ? 'pb-28 lg:pb-0' : ''}`}>
      {/* Header (hidden when embedded in the marketing site) */}
      {!embedded && (
        <header className="bg-brand-dark text-white">
          <div className="mx-auto flex max-w-5xl items-center justify-between px-6 py-4">
            <Link href="/" className="font-bold">
              Whitetail Ridge Golf Dome
            </Link>
            <a href={`tel:${VENUE.phoneDigits}`} className="text-sm text-white/70 hover:text-accent">
              Need help? Call {VENUE.phone} 🏌️
            </a>
          </div>
        </header>
      )}

      {/* Progress */}
      <div className="mx-auto max-w-5xl px-6 pt-6">
        <ProgressBar step={step} />
      </div>

      <div className="mx-auto grid max-w-5xl gap-8 px-6 py-8 lg:grid-cols-[1fr_340px]">
        {/* Step content */}
        <div key={step} className="animate-fade-up">
          {error && (
            <div className="mb-4 rounded-lg bg-red-400/10 p-3 text-sm text-red-300 ring-1 ring-red-400/30">
              {error}
            </div>
          )}

          {/* STEP 0 — Start */}
          {step === 0 && (
            <Section title="Let's plan your event 🎉" subtitle="A few quick taps and you're booked.">
              <Label>What are you celebrating?</Label>
              <div className="flex flex-wrap gap-2">
                {EVENT_TYPES.map((e) => (
                  <button
                    key={e.key}
                    onClick={() => setEventType(e.key)}
                    className={`rounded-full px-4 py-2 text-sm font-medium ring-1 transition ${
                      eventType === e.key
                        ? 'bg-brand text-ink ring-brand'
                        : 'bg-surface ring-white/15 hover:ring-brand'
                    }`}
                  >
                    {e.label}
                  </button>
                ))}
              </div>

              {currentEventType && !currentEventType.instant && (
                <div className="mt-4 rounded-lg bg-brand-light p-4 text-sm text-brand">
                  Big or custom events get a tailored quote and a dedicated planner.{' '}
                  <Link href="/inquire" className="font-semibold underline">
                    Request a quote →
                  </Link>{' '}
                  (we reply fast). Groups of 13 or more can also see the price and book right
                  now: pick 🎉 Group hangout above.
                </div>
              )}

              <div className="mt-6">
                <Label>How many golfers?</Label>
                <p className="mb-2 text-sm text-foreground/60">
                  Everyone who&apos;ll be hitting — this sets how many bays you need.
                </p>
                <GuestField
                  value={partySize}
                  min={1}
                  max={catalog.setting.maxGolfers}
                  onChange={setPartySize}
                />
              </div>

              <div className="mt-6">
                <Label>Additional food &amp; drink guests (optional)</Label>
                <p className="mb-2 text-sm text-foreground/60">
                  Guests who&apos;ll eat &amp; drink but not golf — food and drinks are billed for everyone.
                </p>
                <GuestField
                  value={fnbGuests}
                  min={0}
                  max={catalog.setting.maxFnbGuests}
                  onChange={setFnbGuests}
                />
                {partySize + fnbGuests > 0 && (
                  <p className="mt-2 text-sm text-brand">
                    {partySize} golfer{partySize === 1 ? '' : 's'}
                    {fnbGuests > 0 ? ` + ${fnbGuests} F&B guest${fnbGuests === 1 ? '' : 's'} = ${partySize + fnbGuests} total` : ''}
                  </p>
                )}
              </div>

              <div className="mt-6">
                <Label>Your email (for confirmation &amp; reminders)</Label>
                <input
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="you@email.com"
                  className="w-full rounded-lg border border-white/20 px-4 py-3 outline-none focus:border-brand"
                />
              </div>

              <PrimaryButton onClick={startBooking} disabled={busy}>
                {busy ? 'Starting…' : 'Start planning →'}
              </PrimaryButton>
            </Section>
          )}

          {/* STEP 1 — Package */}
          {step === 1 && (
            <Section title="Pick your party package" subtitle="Most groups choose the Most Popular tier.">
              <div className="grid gap-4 sm:grid-cols-3">
                {catalog.packages
                  .filter((p) => p.eventType === eventType)
                  .map((p) => (
                  <button
                    key={p.id}
                    onClick={() => choosePackage(p)}
                    className={`relative flex flex-col rounded-2xl border p-5 text-left transition hover:-translate-y-0.5 hover:shadow-lg ${
                      p.popular ? 'border-accent ring-2 ring-accent' : 'border-white/15'
                    } bg-surface`}
                  >
                    {p.popular && (
                      <span className="absolute -top-3 left-1/2 -translate-x-1/2 rounded-full bg-accent px-3 py-1 text-xs font-bold text-ink">
                        ⭐ Most Popular
                      </span>
                    )}
                    <span className="text-xs font-semibold uppercase tracking-wide text-brand">
                      {p.tier}
                    </span>
                    <span className="mt-1 text-xl font-bold text-brand">{p.name}</span>
                    <span className="mt-2 text-2xl font-extrabold">
                      {p.displayUnit === 'from' && (
                        <span className="text-sm font-normal text-foreground/60">from </span>
                      )}
                      {formatCents(p.displayPrice)}
                      {p.displayUnit === 'guest' && (
                        <span className="text-sm font-normal text-foreground/60"> /guest</span>
                      )}
                    </span>
                    <span className="mt-1 text-xs text-foreground/60">
                      {p.durationMinutes / 60} hrs · {p.bays} bays · up to {p.maxGuests} guests
                    </span>
                    <p className="mt-3 text-sm text-foreground/70">{p.description}</p>
                    <ul className="mt-3 space-y-1 text-sm">
                      {p.includes.map((inc) => (
                        <li key={inc} className="flex gap-2">
                          <span className="text-brand">✓</span>
                          <span>{inc}</span>
                        </li>
                      ))}
                    </ul>
                    <span className="mt-4 rounded-full bg-brand px-4 py-2 text-center text-sm font-semibold text-ink">
                      Choose {p.name}
                    </span>
                  </button>
                ))}
              </div>
              <BackButton onClick={() => setStep(0)} />
            </Section>
          )}

          {/* STEP 2 — Date & time */}
          {step === 2 && (
            <Section title="Choose your date & time" subtitle={`Online bookings start ${leadDays} days out so we can set staff and order food. Sooner than that? Pick the date and send a short-notice request.`}>
              {openDates === null ? (
                <p className="mb-4 text-sm text-foreground/60">Finding the next open dates…</p>
              ) : openDates.length > 0 ? (
                <div className="mb-6">
                  <Label>Next open dates</Label>
                  <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                    {openDates.map((o) => (
                      <button
                        key={o.date}
                        onClick={() => pickDate(o.date)}
                        className={`rounded-lg border px-3 py-3 text-left text-sm font-medium transition hover:border-brand hover:bg-brand-light ${
                          dateStr === o.date ? 'border-brand bg-brand-light ring-2 ring-brand' : 'border-white/15 bg-surface'
                        }`}
                      >
                        {formatDateShort(o.date)}
                        <span className="mt-0.5 block text-xs text-foreground/60">
                          {o.times} start time{o.times === 1 ? '' : 's'} · from {o.firstLabel}
                        </span>
                      </button>
                    ))}
                  </div>
                </div>
              ) : null}
              <Label>{openDates && openDates.length > 0 ? 'Or pick any date' : 'Event date'}</Label>
              <input
                type="date"
                min={minDate}
                value={dateStr}
                onChange={(e) => pickDate(e.target.value)}
                className="w-full rounded-lg border border-white/20 px-4 py-3 outline-none focus:border-brand sm:w-auto"
              />

              {dateStr && (
                <div className="mt-6">
                  <Label>Available start times</Label>
                  {slotsLoading ? (
                    <p className="text-sm text-foreground/60">Checking the calendar…</p>
                  ) : slotsError ? (
                    <div className="rounded-lg bg-amber-400/10 p-3 text-sm text-amber-300">
                      <p>
                        We couldn&apos;t check the calendar just now — this is us, not your
                        date.
                      </p>
                      <button
                        onClick={() => loadSlots(dateStr)}
                        className="mt-2 rounded-lg bg-brand px-3 py-2 text-sm font-semibold text-white transition hover:bg-brand-light"
                      >
                        Try again
                      </button>
                      <p className="mt-2 text-xs text-amber-300/80">
                        Still stuck? Call {VENUE.phone} and we&apos;ll book it for you.
                      </p>
                    </div>
                  ) : slots.length === 0 ? (
                    <div className="rounded-lg bg-amber-400/10 p-3 text-sm text-amber-300">
                      <p>
                        {emptyReason === 'closed'
                          ? "We're not taking parties online that day. Pick another date, or request a quote at /inquire and our events team will see what they can do."
                          : emptyReason === 'too_soon'
                            ? `Short notice? We book online ${leadDays} days out so staff and food are set. Send a request and our team will check staffing for that date.`
                            : `That day is fully booked for ${quote?.baysNeeded ?? 1} bay(s).`}
                      </p>
                      {emptyReason === 'too_soon' && (
                        <button
                          onClick={goShortNotice}
                          className="mt-2 mr-2 rounded-lg bg-brand px-3 py-2 text-sm font-semibold text-white transition hover:bg-brand-light"
                        >
                          Send a short-notice request →
                        </button>
                      )}
                      {nextAvailableDate && (
                        <button
                          onClick={() => pickDate(nextAvailableDate)}
                          className="mt-2 rounded-lg bg-brand px-3 py-2 text-sm font-semibold text-white transition hover:bg-brand-light"
                        >
                          Next opening: {formatDateLong(nextAvailableDate)} — use this date
                        </button>
                      )}
                    </div>
                  ) : (
                    <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                      {slots.map((s) => (
                        <button
                          key={s.startMinutes}
                          onClick={() => chooseSlot(s)}
                          className={`rounded-lg border px-3 py-3 text-sm font-medium transition hover:border-brand hover:bg-brand-light ${
                            startMinutes === s.startMinutes ? 'border-brand bg-brand-light ring-2 ring-brand' : 'border-white/15 bg-surface'
                          }`}
                        >
                          {s.label}
                          {s.afterHours ? (
                            <span className="mt-0.5 block text-xs font-semibold text-accent">
                              Runs past close — we&apos;ll confirm staffing
                            </span>
                          ) : (
                            s.availableBays <= 3 && (
                              <span className="mt-0.5 block text-xs font-semibold text-accent">
                                Only {s.availableBays} left
                              </span>
                            )
                          )}
                          {s.peak && s.availableBays > 3 && (
                            <span className="mt-0.5 block text-xs text-foreground/50">Prime time</span>
                          )}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {/* Reserve card: everything checkout needs, on the time screen,
                  so a family goes from a time to the payment form in one tap. */}
              {startMinutes !== null && slots.some((s) => s.startMinutes === startMinutes) && (
                <div ref={holdRef} className="mt-6 scroll-mt-24 rounded-xl border border-brand/40 bg-brand/10 p-4">
                  <h3 className="font-semibold text-brand">
                    Reserve {formatDateLong(dateStr)} at {minutesToLabel(startMinutes)}
                  </h3>
                  {quote && (
                    <div className="mt-2 rounded-lg bg-white/5 p-3 text-sm">
                      <div className="flex items-baseline justify-between gap-2">
                        <span className="text-foreground/70">
                          {partySize} golfer{partySize === 1 ? '' : 's'}, {(selectedPkg?.durationMinutes ?? 120) / 60} hours
                        </span>
                        <span className="font-semibold">{formatCents(quote.total)} total</span>
                      </div>
                      <div className="mt-1 flex items-baseline justify-between gap-2">
                        <span className="text-foreground/70">Due today to reserve</span>
                        <span className="text-lg font-bold text-brand">{formatCents(dueNow)}</span>
                      </div>
                      <p className="mt-1 text-xs text-foreground/60">
                        The rest is paid at your party. Food and drinks are picked after you reserve.
                      </p>
                    </div>
                  )}
                  <div className="mt-3 grid gap-3 sm:grid-cols-2">
                    <div>
                      <Label>Your name</Label>
                      <input
                        value={name}
                        onChange={(e) => setName(e.target.value)}
                        autoComplete="name"
                        placeholder="Jordan Smith"
                        className="w-full rounded-lg border border-white/20 px-4 py-3 outline-none focus:border-brand"
                      />
                    </div>
                    <div>
                      <Label>Mobile phone</Label>
                      <input
                        value={phone}
                        onChange={(e) => setPhone(e.target.value)}
                        type="tel"
                        autoComplete="tel"
                        inputMode="tel"
                        placeholder="(555) 555-5555"
                        className="w-full rounded-lg border border-white/20 px-4 py-3 outline-none focus:border-brand"
                      />
                    </div>
                  </div>
                  <label className="mt-3 flex items-start gap-2 text-sm">
                    <input
                      type="checkbox"
                      checked={waiverSigned}
                      onChange={(e) => setWaiverSigned(e.target.checked)}
                      className="mt-1"
                    />
                    <span>I agree to the reservation terms and safety rules.</span>
                  </label>
                  <details className="mt-1 text-xs text-foreground/70">
                    <summary className="cursor-pointer text-brand underline">Read the terms</summary>
                    <div className="mt-2 max-h-56 overflow-y-auto whitespace-pre-line rounded bg-white/5 p-3 leading-relaxed">
                      {catalog.waiver?.body ?? 'Loading terms…'}
                    </div>
                    <label className="mt-2 flex items-start gap-2 text-sm">
                      <input
                        type="checkbox"
                        checked={waiverGuardian}
                        onChange={(e) => setWaiverGuardian(e.target.checked)}
                        className="mt-1"
                      />
                      <span>
                        I am signing as the parent/guardian for guests under 18, and a guest aged
                        21+ will supervise them.
                      </span>
                    </label>
                  </details>
                  <div className="mt-3">
                    <Label>How did you hear about us? (optional)</Label>
                    <select
                      value={heard}
                      onChange={(e) => setHeard(e.target.value as HeardOption | '')}
                      className="w-full rounded-lg border border-white/20 bg-surface px-4 py-3 outline-none focus:border-brand"
                    >
                      <option value="">Choose one</option>
                      {HEARD_OPTIONS.map((o) => (
                        <option key={o} value={o}>
                          {o}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="mt-4">
                    <PrimaryButton onClick={reserveNow} disabled={busy}>
                      {busy ? 'Reserving…' : quote ? `Reserve for ${formatCents(dueNow)} →` : 'Reserve this time →'}
                    </PrimaryButton>
                  </div>
                </div>
              )}
              <BackButton onClick={() => setStep(1)} />
            </Section>
          )}

          {/* STEP 3 — Food & extras. No longer on the way to the deposit (food
              is chosen after paying, on the event page); kept so an old link
              that lands here still works. */}
          {(step === 3 || step === 4) && (
            <Section title="Food & extras" subtitle="All optional. Lock your time first and add these now or at the venue.">
              {/* Most families who picked a time never reached Your details.
                  Two optional screens stood between them and the deposit, so
                  they now share one, and skipping it is one obvious tap. */}
              <button
                onClick={() => setStep(5)}
                className="mb-4 w-full rounded-xl border border-brand/40 bg-brand/10 px-4 py-3 text-left text-sm font-semibold text-brand transition hover:bg-brand/20"
              >
                Skip extras, go to your details →
                <span className="block text-xs font-normal text-foreground/60">
                  You can add food and extras later or decide when you arrive.
                </span>
              </button>
              <h2 className="mb-3 text-lg font-bold text-brand">Food &amp; drink</h2>
              <div className="space-y-3">
                {catalog.fnb.map((f) => (
                  <SelectableRow
                    key={f.id}
                    selected={fnbPackageId === f.id}
                    onClick={() => {
                      const next = fnbPackageId === f.id ? null : f.id
                      setFnbPackageId(next)
                      patchDraft({ fnbPackageId: next })
                    }}
                    title={f.name}
                    price={`${formatCents(f.price)}${f.pricingType === 'PER_PERSON' ? ' /guest' : ''}`}
                    body={f.description}
                    note={f.dietaryNotes ?? undefined}
                  />
                ))}
                <SelectableRow
                  selected={fnbPackageId === null}
                  onClick={() => {
                    setFnbPackageId(null)
                    patchDraft({ fnbPackageId: null })
                  }}
                  title="We'll decide when we arrive"
                  price="—"
                  body="Lock your bays now and choose food & drinks at the venue."
                />
              </div>
              <h2 className="mb-3 mt-8 text-lg font-bold text-brand">Extras</h2>
              <div className="space-y-3">
                {catalog.addOns.map((a, i) => {
                  const qty = addOns[a.id] ?? 0
                  const on = qty > 0
                  const isTime = a.unit === 'PER_30_MIN'
                  const hasMenu = a.choiceCount > 0 && a.choiceList.length > 0
                  const picked = addOnChoices[a.id] ?? []
                  const needed = a.choiceCount * Math.max(1, qty)
                  const toggleChoice = (c: string) =>
                    setAddOnChoices((s) => {
                      const cur = s[a.id] ?? []
                      if (cur.includes(c)) return { ...s, [a.id]: cur.filter((x) => x !== c) }
                      if (cur.length >= needed) return s
                      return { ...s, [a.id]: [...cur, c] }
                    })
                  // The full bar is a CASH bar: always open, open to the public,
                  // and it costs the host nothing. Nowhere in this flow said so —
                  // the only bar-related thing on the page was four packages at
                  // $16–$27 a head. A budget-conscious planner multiplies that by
                  // their headcount, decides drinks are unaffordable, and leaves.
                  // The note sits directly above the first beverage package
                  // because that is where the arithmetic actually happens, not at
                  // the top of a list they may already have scrolled past.
                  const showCashBarNote =
                    a.category === 'Beverages' &&
                    catalog.addOns.findIndex((x) => x.category === 'Beverages') === i
                  return (
                    <Fragment key={a.id}>
                    {showCashBarNote && (
                      <div className="rounded-xl border border-brand/40 bg-brand/10 p-4">
                        <p className="text-sm font-semibold text-brand">Prefer a cash bar?</p>
                        <p className="mt-1 text-sm text-foreground/80">
                          Our full bar is open to your guests throughout your event — no package
                          needed, and nothing added to your total. Plenty of groups put their budget
                          into golf and food and let guests buy their own drinks.
                        </p>
                        <p className="mt-1 text-sm text-foreground/60">
                          The packages below are for hosting your guests&apos; drinks on your tab.
                        </p>
                      </div>
                    )}
                    <div
                      className={`rounded-xl border p-4 transition ${
                        on ? 'border-brand bg-brand-light' : 'border-white/15 bg-surface'
                      }`}
                    >
                      <div className="flex items-center gap-3">
                        <div className="flex-1">
                          <div className="flex items-center gap-2">
                            <span className="font-semibold">{a.name}</span>
                            <span className="rounded-full bg-white/10 px-2 py-0.5 text-xs text-foreground/60">
                              {a.category}
                            </span>
                          </div>
                          <p className="text-sm text-foreground/70">{a.description}</p>
                          {portionNote(a) && (
                            <p className="mt-1 text-sm font-semibold text-foreground/90">{portionNote(a)}</p>
                          )}
                          <p className="mt-1 text-sm font-semibold text-brand">
                            {formatCents(a.price)}
                            {a.unit === 'PER_PERSON' && ' /guest'}
                            {a.unit === 'PER_30_MIN' && ' /30 min'}
                          </p>
                        </div>
                        {isTime ? (
                          <Stepper
                            value={qty}
                            min={0}
                            max={8}
                            small
                            onChange={(v) => setAddOns((s) => ({ ...s, [a.id]: v }))}
                          />
                        ) : (
                          <button
                            onClick={() => {
                              setAddOns((s) => ({ ...s, [a.id]: on ? 0 : 1 }))
                              if (on) setAddOnChoices((s) => ({ ...s, [a.id]: [] }))
                            }}
                            className={`rounded-full px-4 py-2 text-sm font-semibold transition ${
                              on ? 'bg-brand text-ink' : 'bg-white/10 hover:bg-brand hover:text-ink'
                            }`}
                          >
                            {on ? '✓ Added' : 'Add'}
                          </button>
                        )}
                      </div>
                      {on && hasMenu && (
                        <div className="mt-3 border-t border-white/15 pt-3">
                          <p className="text-sm font-semibold">
                            Pick {needed}
                            <span className="ml-2 font-normal text-foreground/60">
                              {picked.length}/{needed} selected
                            </span>
                          </p>
                          <div className="mt-2 flex flex-wrap gap-2">
                            {a.choiceList.map((c) => {
                              const sel = picked.includes(c)
                              const full = !sel && picked.length >= needed
                              return (
                                <button
                                  key={c}
                                  onClick={() => toggleChoice(c)}
                                  disabled={full}
                                  className={`rounded-full px-3 py-1.5 text-sm transition ${
                                    sel
                                      ? 'bg-brand font-semibold text-ink'
                                      : full
                                        ? 'bg-white/5 text-foreground/40'
                                        : 'bg-white/10 hover:bg-brand hover:text-ink'
                                  }`}
                                >
                                  {sel ? '✓ ' : ''}
                                  {c}
                                </button>
                              )
                            })}
                          </div>
                          {picked.length < needed && (
                            <p className="mt-2 text-xs text-amber-400">
                              {`Pick ${needed - picked.length} more — or we'll confirm your choices at the event.`}
                            </p>
                          )}
                        </div>
                      )}
                    </div>
                    </Fragment>
                  )
                })}
              </div>
              <div className="mt-6 flex gap-3">
                <BackButton onClick={() => setStep(2)} inline />
                <PrimaryButton onClick={() => setStep(5)}>Continue to your details →</PrimaryButton>
              </div>
            </Section>
          )}

          {/* STEP 5 — Details + waiver */}
          {step === 5 && (
            <Section title="Your details" subtitle="Last step before your deposit. Food and drinks come after you reserve.">
              <Label>Full name</Label>
              <input
                value={name}
                onChange={(e) => {
                  const next = e.target.value
                  // Typing your name twice on a phone, one screen before paying,
                  // is friction with no purpose. The signature follows the name
                  // until they change it (someone else signing), and stays
                  // visible and editable, with the box still to tick.
                  if (waiverName === '' || waiverName === name) setWaiverName(next)
                  setName(next)
                }}
                placeholder="Jordan Smith"
                className="w-full rounded-lg border border-white/20 px-4 py-3 outline-none focus:border-brand"
              />
              <div className="mt-4">
                <Label>Phone (for day-of updates)</Label>
                <input
                  value={phone}
                  onChange={(e) => setPhone(e.target.value)}
                  placeholder="(555) 555-5555"
                  className="w-full rounded-lg border border-white/20 px-4 py-3 outline-none focus:border-brand"
                />
              </div>
              <div className="mt-4">
                <Label>How did you hear about us?</Label>
                <select
                  value={heard}
                  onChange={(e) => setHeard(e.target.value as HeardOption | '')}
                  className="w-full rounded-lg border border-white/20 bg-surface px-4 py-3 outline-none focus:border-brand"
                >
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
                    placeholder={HEARD_DETAIL_PROMPT[heard]}
                    className="mt-2 w-full rounded-lg border border-white/20 px-4 py-3 outline-none focus:border-brand"
                  />
                )}
              </div>
              <div className="mt-4">
                <Label>Anything we should know? (optional)</Label>
                <textarea
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  placeholder="Allergies, the birthday star's name, special requests…"
                  rows={3}
                  className="w-full rounded-lg border border-white/20 px-4 py-3 outline-none focus:border-brand"
                />
              </div>

              <div className="mt-6 rounded-xl border border-white/15 bg-surface p-4">
                <h3 className="font-semibold text-brand">
                  {catalog.waiver?.title ?? 'Reservation terms & safety rules'}
                </h3>
                {/* The real text, in full and scrollable. It used to be a
                    one-line summary ending "(placeholder for now)" — a document
                    that admitted it was not a document, collected one screen
                    before payment. Taller than the old box because terms nobody
                    can read are terms nobody agreed to. */}
                <div className="mt-2 max-h-56 overflow-y-auto whitespace-pre-line rounded bg-white/5 p-3 text-xs leading-relaxed text-foreground/70">
                  {catalog.waiver?.body ?? 'Loading terms…'}
                </div>
                <label className="mt-3 flex items-start gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={waiverSigned}
                    onChange={(e) => setWaiverSigned(e.target.checked)}
                    className="mt-1"
                  />
                  <span>I have read and agree to the reservation terms and safety rules.</span>
                </label>
                <label className="mt-2 flex items-start gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={waiverGuardian}
                    onChange={(e) => setWaiverGuardian(e.target.checked)}
                    className="mt-1"
                  />
                  <span>
                    I am signing as the parent/guardian for guests under 18, and a guest aged
                    21+ will supervise them (required at all times under 16, and after 9PM
                    under 18).
                  </span>
                </label>
                <div className="mt-3">
                  <Label>Signature (your name from above; change it if someone else is signing)</Label>
                  <input
                    value={waiverName}
                    onChange={(e) => setWaiverName(e.target.value)}
                    placeholder="Your signature"
                    className="w-full rounded-lg border border-white/20 px-4 py-3 italic outline-none focus:border-brand"
                  />
                </div>
              </div>

              <div className="mt-6 flex gap-3">
                <BackButton onClick={() => setStep(2)} inline />
                <PrimaryButton onClick={goToCheckout} disabled={busy}>
                  {busy
                    ? 'Reserving…'
                    : quote
                      ? `Lock it in: ${formatCents(dueNow)} today →`
                      : 'Review & pay deposit →'}
                </PrimaryButton>
              </div>
            </Section>
          )}

          {/* STEP 6 — Pay */}
          {step === 6 && payment && draftId && (
            <Section title="Pay your deposit to lock it in" subtitle={`Just ${quote?.depositPercent ?? 10}% now — the rest is due at your event.`}>
              {/* Promo code */}
              <div className="mb-4 rounded-xl border border-white/15 bg-surface p-4">
                <Label>Promo code?</Label>
                <div className="flex gap-2">
                  <input
                    value={promoCode}
                    onChange={(e) => setPromoCode(e.target.value.toUpperCase())}
                    placeholder="e.g. WEEKDAY15"
                    className="flex-1 rounded-lg border border-white/20 px-3 py-2 outline-none focus:border-brand"
                  />
                  <button
                    onClick={applyPromo}
                    className="rounded-lg bg-brand px-4 py-2 text-sm font-semibold text-ink transition hover:bg-accent-dark"
                  >
                    Apply
                  </button>
                </div>
                {promoApplied > 0 && (
                  <p className="mt-2 text-sm font-medium text-lime-300">
                    ✓ Promo applied: −{formatCents(promoApplied)} off your total
                  </p>
                )}
                {promoError && <p className="mt-2 text-sm text-red-400">{promoError}</p>}
              </div>

              {/* Gift card redemption */}
              <div className="mb-4 rounded-xl border border-white/15 bg-surface p-4">
                <Label>Have a gift card?</Label>
                <div className="flex gap-2">
                  <input
                    value={giftCode}
                    onChange={(e) => setGiftCode(e.target.value.toUpperCase())}
                    placeholder="GIFT-XXXX-XXXX"
                    className="flex-1 rounded-lg border border-white/20 px-3 py-2 outline-none focus:border-brand"
                  />
                  <button
                    onClick={applyGift}
                    className="rounded-lg bg-brand px-4 py-2 text-sm font-semibold text-ink transition hover:bg-accent-dark"
                  >
                    Apply
                  </button>
                </div>
                {giftApplied > 0 && (
                  <p className="mt-2 text-sm font-medium text-lime-300">
                    ✓ Gift card applied: −{formatCents(giftApplied)} · Due now: {formatCents(payment.depositAmount)}
                  </p>
                )}
                {giftError && <p className="mt-2 text-sm text-red-400">{giftError}</p>}
              </div>

              {payment.mode === 'covered' ? (
                <button
                  onClick={confirmCovered}
                  disabled={busy}
                  className="w-full rounded-full bg-accent px-6 py-4 text-lg font-bold text-ink shadow transition hover:bg-accent-dark hover:text-ink disabled:opacity-60"
                >
                  {busy ? 'Confirming…' : '🎉 Confirm booking — your gift card covers the deposit'}
                </button>
              ) : (
                <PaymentStep
                  bookingId={draftId}
                  depositAmount={payment.depositAmount}
                  mode={payment.mode}
                  clientSecret={payment.clientSecret}
                />
              )}
              <p className="mt-4 text-center text-xs text-foreground/50">
                🔒 Secure payment. Cancellation: {catalog.setting.cancelHoursLarge}h notice for
                parties over {catalog.setting.cancelLargeThreshold}, {catalog.setting.cancelHoursSmall}h for smaller.
              </p>
            </Section>
          )}
        </div>

        {/* Order summary sidebar */}
        <aside className="lg:sticky lg:top-6 lg:self-start">
          <OrderSummary
            pkg={selectedPkg}
            partySize={partySize}
            fnbGuests={fnbGuests}
            dateStr={dateStr}
            startMinutes={startMinutes}
            quote={quote}
            cardFeePct={catalog.setting.cardFeePct ?? 0}
            giftApplied={giftApplied}
          />
        </aside>
      </div>

      {showMobileBar && quote && (
        <div className="fixed inset-x-0 bottom-0 z-40 border-t border-white/15 bg-brand-dark/95 px-4 py-3 backdrop-blur lg:hidden">
          <div className="mx-auto flex max-w-5xl items-center gap-3">
            <div className="min-w-0 flex-1 text-sm leading-tight">
              <div className="font-bold text-white">
                {formatCents(dueNow)} today <span className="font-normal text-white/60">locks it in</span>
              </div>
              <div className="truncate text-xs text-white/60">
                {formatCents(quote.total)} total
                {dateStr ? ` · ${formatDateLong(dateStr)}` : ''}
                {startMinutes !== null ? ` · ${minutesToLabel(startMinutes)}` : ''}
              </div>
            </div>
            <button
              onClick={() => (step === 5 ? goToCheckout() : setStep(5))}
              disabled={busy}
              className="shrink-0 rounded-full bg-accent px-5 py-3 text-sm font-bold text-ink shadow disabled:opacity-60"
            >
              {step === 5 ? (busy ? 'Reserving…' : 'Pay deposit →') : 'Continue →'}
            </button>
          </div>
        </div>
      )}
    </main>
  )
}

// ---- Presentational helpers ------------------------------------------------
function ProgressBar({ step }: { step: number }) {
  return (
    <div className="flex items-center gap-1">
      {STEPS.map((label, i) => (
        <div key={label} className="flex-1">
          <div
            className={`h-1.5 rounded-full transition ${i <= progressIndex(step) ? 'bg-brand' : 'bg-white/15'}`}
          />
          <span
            className={`mt-1 hidden text-xs sm:block ${i === progressIndex(step) ? 'font-semibold text-brand' : 'text-foreground/40'}`}
          >
            {label}
          </span>
        </div>
      ))}
    </div>
  )
}

function Section({
  title,
  subtitle,
  children,
}: {
  title: string
  subtitle?: string
  children: React.ReactNode
}) {
  return (
    <div>
      <h1 className="text-2xl font-bold text-brand sm:text-3xl">{title}</h1>
      {subtitle && <p className="mt-1 text-foreground/60">{subtitle}</p>}
      <div className="mt-6">{children}</div>
    </div>
  )
}

function Label({ children }: { children: React.ReactNode }) {
  return <label className="mb-2 block text-sm font-medium text-foreground/80">{children}</label>
}

function PrimaryButton({
  onClick,
  disabled,
  children,
}: {
  onClick: () => void
  disabled?: boolean
  children: React.ReactNode
}) {
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      className="mt-6 w-full rounded-full bg-accent px-6 py-4 text-lg font-bold text-ink shadow transition hover:bg-accent-dark hover:text-ink disabled:opacity-60"
    >
      {children}
    </button>
  )
}

function BackButton({ onClick, inline }: { onClick: () => void; inline?: boolean }) {
  return (
    <button
      onClick={onClick}
      className={`${inline ? 'mt-6' : 'mt-6'} rounded-full px-5 py-4 text-sm font-medium text-foreground/60 ring-1 ring-white/15 transition hover:ring-brand`}
    >
      ← Back
    </button>
  )
}

// Typeable count field with −/+ buttons and a hard max. Clamps on blur so a
// half-typed number isn't fought mid-keystroke.
function GuestField({
  value,
  min,
  max,
  onChange,
}: {
  value: number
  min: number
  max: number
  onChange: (v: number) => void
}) {
  const [text, setText] = useState(String(value))
  const [focused, setFocused] = useState(false)
  // Resync the box when value changes from outside (e.g. a package clamp),
  // but never yank the text out from under someone mid-type.
  useEffect(() => {
    if (!focused) setText(String(value))
  }, [value, focused])
  const commit = (raw: string) => {
    const n = parseInt(raw.replace(/\D/g, '') || String(min), 10)
    const clamped = Math.min(max, Math.max(min, n))
    onChange(clamped)
    setText(String(clamped))
  }
  return (
    <div className="flex items-center gap-3">
      <button
        type="button"
        onClick={() => commit(String(value - 1))}
        className="h-12 w-12 rounded-full bg-white/10 text-xl font-bold transition hover:bg-brand hover:text-ink"
      >
        −
      </button>
      <input
        type="text"
        inputMode="numeric"
        value={text}
        onChange={(e) => setText(e.target.value.replace(/\D/g, '').slice(0, 3))}
        onFocus={(e) => {
          setFocused(true)
          e.target.select()
        }}
        onBlur={(e) => {
          setFocused(false)
          commit(e.target.value)
        }}
        className="w-20 rounded-lg border border-white/20 bg-surface px-3 py-2.5 text-center text-xl font-bold outline-none focus:border-brand"
      />
      <button
        type="button"
        onClick={() => commit(String(value + 1))}
        className="h-12 w-12 rounded-full bg-white/10 text-xl font-bold transition hover:bg-brand hover:text-ink"
      >
        +
      </button>
      <span className="text-sm text-foreground/50">max {max}</span>
    </div>
  )
}

function Stepper({
  value,
  min,
  max,
  onChange,
  small,
}: {
  value: number
  min: number
  max: number
  onChange: (v: number) => void
  small?: boolean
}) {
  const sz = small ? 'h-9 w-9' : 'h-12 w-12'
  return (
    <div className="flex items-center gap-3">
      <button
        onClick={() => onChange(Math.max(min, value - 1))}
        className={`${sz} rounded-full bg-white/10 text-xl font-bold transition hover:bg-brand hover:text-ink`}
      >
        −
      </button>
      <span className={`${small ? 'w-8' : 'w-12'} text-center text-xl font-bold`}>{value}</span>
      <button
        onClick={() => onChange(Math.min(max, value + 1))}
        className={`${sz} rounded-full bg-white/10 text-xl font-bold transition hover:bg-brand hover:text-ink`}
      >
        +
      </button>
    </div>
  )
}

function SelectableRow({
  selected,
  onClick,
  title,
  price,
  body,
  note,
}: {
  selected: boolean
  onClick: () => void
  title: string
  price: string
  body: string
  note?: string
}) {
  return (
    <button
      onClick={onClick}
      className={`flex w-full items-start gap-3 rounded-xl border p-4 text-left transition ${
        selected ? 'border-brand bg-brand-light' : 'border-white/15 bg-surface hover:border-brand'
      }`}
    >
      <span
        className={`mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full border-2 ${
          selected ? 'border-brand bg-brand text-ink' : 'border-white/30'
        }`}
      >
        {selected && '✓'}
      </span>
      <span className="flex-1">
        <span className="flex items-center justify-between">
          <span className="font-semibold">{title}</span>
          <span className="font-semibold text-brand">{price}</span>
        </span>
        <span className="block text-sm text-foreground/70">{body}</span>
        {note && <span className="mt-1 block text-xs text-foreground/50">🌱 {note}</span>}
      </span>
    </button>
  )
}

function OrderSummary({
  pkg,
  partySize,
  fnbGuests,
  dateStr,
  startMinutes,
  quote,
  cardFeePct,
  giftApplied,
}: {
  pkg: Pkg | null
  partySize: number
  fnbGuests: number
  dateStr: string
  startMinutes: number | null
  quote: Quote | null
  cardFeePct: number
  giftApplied: number
}) {
  // Mirrors createDepositIntent: a gift card is spent against the deposit
  // first, and the card fee is charged on whatever is left to pay.
  const depositBeforeFee = Math.max(0, (quote?.depositAmount ?? 0) - giftApplied)
  const cardFee = cardFeePct > 0 ? Math.round((depositBeforeFee * cardFeePct) / 100) : 0
  return (
    <div className="rounded-2xl bg-surface p-5 shadow-sm ring-1 ring-white/10">
      <h3 className="font-bold text-brand">Your event</h3>
      {!pkg ? (
        <p className="mt-2 text-sm text-foreground/50">Pick a package to see your quote.</p>
      ) : (
        <>
          <dl className="mt-3 space-y-1 text-sm">
            <Row k="Package" v={pkg.name} />
            <Row k="Golfers" v={String(partySize)} />
            {fnbGuests > 0 && <Row k="F&B guests" v={String(fnbGuests)} />}
            {dateStr && <Row k="Date" v={dateStr} />}
            {startMinutes !== null && <Row k="Time" v={minutesToLabel(startMinutes)} />}
            {quote && <Row k="Bays" v={String(quote.baysNeeded)} />}
          </dl>

          {quote && (
            <>
              <div className="my-3 border-t border-white/15" />
              <dl className="space-y-1.5 text-sm">
                {quote.lines.map((l, i) => (
                  <div key={i} className="flex justify-between gap-2">
                    <dt className="text-foreground/70">
                      {l.label}
                      {l.detail && <span className="block text-xs text-foreground/40">{l.detail}</span>}
                    </dt>
                    <dd className="shrink-0 font-medium">{formatCents(l.amount)}</dd>
                  </div>
                ))}
              </dl>
              <div className="my-3 border-t border-white/15" />
              <div className="flex justify-between text-base font-bold">
                <span>Total</span>
                <span>{formatCents(quote.total)}</span>
              </div>
              {quote.taxPct === 0 && (
                <p className="text-xs text-foreground/40">Sales tax included in listed prices.</p>
              )}
              {/* The card fee is charged by createDepositIntent on top of the
                  deposit. It used to appear for the first time on the Pay
                  button — the summary promised $96.71 and the button asked for
                  $100.09 — so the price changed at the final click, which is
                  the worst possible moment to surprise someone. Same arithmetic
                  as the server, shown from the first quote onward. */}
              <div className="mt-1 flex justify-between text-sm">
                <span className="text-foreground/70">Deposit ({quote.depositPercent}%)</span>
                <span className="font-medium">{formatCents(depositBeforeFee)}</span>
              </div>
              {cardFee > 0 && (
                <div className="flex justify-between text-sm">
                  <span className="text-foreground/70">
                    Card processing fee ({cardFeePct}%)
                  </span>
                  <span className="font-medium">{formatCents(cardFee)}</span>
                </div>
              )}
              <div className="mt-0.5 flex justify-between text-sm text-brand">
                <span className="font-semibold">Due now</span>
                <span className="font-bold">{formatCents(depositBeforeFee + cardFee)}</span>
              </div>
              <div className="flex justify-between text-xs text-foreground/50">
                <span>Balance at event</span>
                <span>{formatCents(quote.balanceDue)}</span>
              </div>
              <p className="mt-3 rounded-lg bg-brand-light p-2 text-center text-xs text-brand">
                That&apos;s about {formatCents(quote.perPersonEffective)} per guest, all-in.
              </p>
            </>
          )}
        </>
      )}
    </div>
  )
}

function Row({ k, v }: { k: string; v: string }) {
  return (
    <div className="flex justify-between">
      <dt className="text-foreground/60">{k}</dt>
      <dd className="font-medium">{v}</dd>
    </div>
  )
}
