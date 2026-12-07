import { readHeard, withHeard, type HeardOption } from '@/lib/heard'
import { reviewLink } from '@/lib/review'
import { prisma } from '@/lib/db'
import { RECOVERY_STOPPED, RECOVERY_UNSUBSCRIBED, recoverySkipReason, slotReminderFacts } from '@/lib/recovery'
import { computeQuote, addOnLineTotal, baysFor } from '@/lib/pricing'
import { availability } from '@/lib/availability'
import { generateReference } from '@/lib/ref'
import { getStripe, PAYMENT_METHOD_TYPES } from '@/lib/stripe'
import { applyPercent, formatCents } from '@/lib/money'
import { addDays, formatDateLong, minutesToLabel, todayVenueMidnight, todayStr } from '@/lib/time'
import { debitGiftCard } from '@/lib/giftcards'
import { redeemPromo, featuredRecoveryPromo } from '@/lib/promos'
import { signApproval, bookingToken } from '@/lib/sign'
import { hoursContext, isSellable } from '@/lib/hours'
import { sendMetaEvent } from '@/lib/meta'
import type { Attribution } from '@/lib/attribution'
import {
  sendEmail,
  buildConfirmationEmail,
  buildIcs,
  buildQuoteEmail,
  buildRecoveryEmail,
  buildDepositReceivedEmail,
  buildReminderEmail,
  buildBalanceReceiptEmail,
  buildLeadFollowUpEmail,
  buildBalanceDueEmail,
  buildThankYouEmail,
  buildRescheduledEmail,
} from '@/lib/email'
import { notifyStaff } from '@/lib/notify'
import { readLive, commitLive, CHECKOUT_MAX_AGE_MS } from '@/lib/ygb'
import type { AddOnSelection } from '@/lib/types'
import type { EventType } from '@/generated/prisma'

// Re-exported: notifyStaff lived here historically and several routes import it
// from this module. It moved to @/lib/notify to break the booking → ygb →
// trackman → booking import cycle the live checkout check would have created.
export { notifyStaff }

function dateOnly(dateStr: string): Date {
  return new Date(`${dateStr}T00:00:00.000Z`)
}

function dateStrOf(d: Date): string {
  return d.toISOString().slice(0, 10)
}

/**
 * Serialize bay assignment per event date. Two simultaneous checkouts for the
 * same day would otherwise read the same availability and pick the same bays
 * (assignBays is deterministic). Writers take a Postgres advisory lock keyed on
 * the date; reads inside the callback see all previously committed holds.
 */
async function withBayLock<T>(dateStr: string, fn: (tx: Parameters<Parameters<typeof prisma.$transaction>[0]>[0]) => Promise<T>): Promise<T> {
  return prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'bays-' + dateStr}))`
      return fn(tx)
    },
    { timeout: 15_000 },
  )
}

/** Step 1: capture email, create a DRAFT (abandoned-cart recovery target). */
export async function createDraft(
  email: string,
  eventType: EventType,
  attribution?: Partial<Attribution>,
) {
  let reference = generateReference()
  // extremely unlikely collision guard
  for (let i = 0; i < 5; i++) {
    const exists = await prisma.booking.findUnique({ where: { reference } })
    if (!exists) break
    reference = generateReference()
  }
  return prisma.booking.create({
    data: {
      reference,
      status: 'DRAFT',
      eventType,
      customerEmail: email,
      date: dateOnly('1970-01-01'),
      startMinutes: 0,
      endMinutes: 0,
      // Attribution is stamped at draft creation — the earliest moment a row
      // exists — so a booking finished days later still credits the ad that
      // started it, and abandoned-draft recovery emails inherit it too.
      ...(attribution ?? {}),
    },
    select: { id: true, reference: true },
  })
}

export type UpdateBookingFields = {
  dateStr?: string
  startMinutes?: number
  partySize?: number
  fnbGuests?: number
  packageId?: string | null
  fnbPackageId?: string | null
  addOns?: AddOnSelection[]
  customerName?: string
  customerEmail?: string
  customerPhone?: string
  notes?: string
  heardAbout?: HeardOption
  heardAboutDetail?: string | null
  waiverSigned?: boolean
  waiverSignedName?: string
  waiverGuardian?: boolean
}

/** Persist in-progress selections on a DRAFT booking. */
export async function updateDraft(id: string, fields: UpdateBookingFields) {
  const data: Record<string, unknown> = {}
  if (fields.dateStr) data.date = dateOnly(fields.dateStr)
  if (fields.startMinutes !== undefined) data.startMinutes = fields.startMinutes
  if (fields.partySize !== undefined) data.partySize = fields.partySize
  if (fields.fnbGuests !== undefined) data.fnbGuests = fields.fnbGuests
  if (fields.packageId !== undefined) data.packageId = fields.packageId
  if (fields.fnbPackageId !== undefined) data.fnbPackageId = fields.fnbPackageId
  if (fields.customerName !== undefined) data.customerName = fields.customerName
  if (fields.customerEmail !== undefined) data.customerEmail = fields.customerEmail
  if (fields.customerPhone !== undefined) data.customerPhone = fields.customerPhone
  if (fields.heardAbout || fields.notes !== undefined) {
    // The "how did you hear about us" answer rides on the first line of notes
    // (see lib/heard.ts). Editing the guest's own notes keeps an earlier answer.
    const prev = (await prisma.booking.findUnique({ where: { id }, select: { notes: true } }))?.notes ?? null
    const base = fields.notes !== undefined ? fields.notes : prev
    const earlier = readHeard(prev)
    if (fields.heardAbout) data.notes = withHeard(base, fields.heardAbout, fields.heardAboutDetail)
    else if (earlier.source) data.notes = withHeard(base, earlier.source, earlier.detail)
    else data.notes = base
  }
  if (fields.waiverSigned !== undefined) {
    data.waiverSigned = fields.waiverSigned
    data.waiverSignedAt = fields.waiverSigned ? new Date() : null
  }
  if (fields.waiverSignedName !== undefined) data.waiverSignedName = fields.waiverSignedName
  if (fields.waiverGuardian !== undefined) data.waiverGuardian = fields.waiverGuardian

  await prisma.booking.update({ where: { id }, data })

  if (fields.addOns) {
    await prisma.bookingAddOn.deleteMany({ where: { bookingId: id } })
    if (fields.addOns.length) {
      const addOns = await prisma.addOn.findMany({
        where: { id: { in: fields.addOns.map((a) => a.addOnId) } },
      })
      const byId = new Map(addOns.map((a) => [a.id, a]))
      const booking = await prisma.booking.findUniqueOrThrow({ where: { id } })
      const headcount = booking.partySize + booking.fnbGuests
      for (const sel of fields.addOns) {
        const a = byId.get(sel.addOnId)
        if (!a) continue
        const qty = Math.max(1, sel.quantity)
        const lineTotal = addOnLineTotal(a.unit, a.price, headcount, sel.quantity)
        // Keep only picks that are actually on this add-on's choice menu,
        // capped at what the quantity entitles them to.
        const choices =
          a.choiceCount > 0 && sel.choices
            ? sel.choices.filter((c) => a.choiceList.includes(c)).slice(0, a.choiceCount * qty)
            : []
        await prisma.bookingAddOn.create({
          data: {
            bookingId: id,
            addOnId: a.id,
            quantity: qty,
            unitPrice: a.price,
            lineTotal,
            choices,
          },
        })
      }
    }
  }
  return prisma.booking.findUniqueOrThrow({ where: { id }, include: { addOns: true } })
}

export class BookingConflictError extends Error {}
export class BookingIncompleteError extends Error {}

/**
 * Place an authoritative hold: validate, compute the final quote, assign
 * concrete bays, persist amounts, and move DRAFT -> PENDING. Idempotent for a
 * given booking (re-running reassigns from the same inputs).
 */
export async function placeHold(id: string) {
  const booking = await prisma.booking.findUniqueOrThrow({
    where: { id },
    include: { addOns: { include: { addOn: true } } },
  })
  // A paid or finished booking must never be re-opened. placeHold rewrites
  // status to PENDING with a fresh hold and fresh pricing, and every check below
  // is satisfied by a CONFIRMED booking — so without this guard a public POST to
  // /checkout on a paid event dropped it back to PENDING with depositPaid still
  // true. releaseExpiredHolds skips those (it filters depositPaid: false), so it
  // sat PENDING forever: invisible to the day sheet, the reminder crons and
  // completePastEvents, all of which filter on CONFIRMED. Booking ids reach every
  // guest through the invite and manage links.
  if (booking.depositPaid) {
    throw new BookingIncompleteError('This booking is already paid — nothing to check out.')
  }
  if (booking.status !== 'DRAFT' && booking.status !== 'PENDING') {
    throw new BookingIncompleteError('This booking can no longer be checked out.')
  }

  if (!booking.packageId || !booking.partySize || booking.startMinutes === undefined) {
    throw new BookingIncompleteError('Missing package, party size, or time')
  }
  if (!booking.customerName || !booking.customerEmail) {
    throw new BookingIncompleteError('Missing customer details')
  }
  if (!booking.waiverSigned) {
    throw new BookingIncompleteError('Waiver not signed')
  }

  const dateStr = dateStrOf(booking.date)
  const startMinutes = booking.startMinutes

  // Server-side package validation: no booking retired packages by id, and no
  // oversized parties on fixed-bay packages (undercharge + overcrowding risk).
  const pkg = await prisma.package.findUniqueOrThrow({ where: { id: booking.packageId } })
  if (!pkg.active) {
    throw new BookingIncompleteError('That package is no longer available — please pick a current one.')
  }
  if (pkg.maxGuests > 0 && booking.partySize > pkg.maxGuests) {
    throw new BookingIncompleteError(
      `This package covers up to ${pkg.maxGuests} golfers — for ${booking.partySize}, pick a larger package.`,
    )
  }
  const settingCaps = await prisma.setting.findUniqueOrThrow({ where: { id: 1 } })
  // The online notice window, checked at checkout too: the date picker only
  // lists times outside it, but a draft started earlier (and resumed from a
  // reminder link) can carry a date that is now inside it. Staff bookings and
  // quotes never come through here, so the team can still say yes.
  if (dateStr < addDays(todayStr(), settingCaps.leadTimeDaysOnline)) {
    throw new BookingIncompleteError(
      `That date is inside our ${settingCaps.leadTimeDaysOnline}-day online booking window, so we can set staff and order food. Send a short-notice request at /inquire and our team will check staffing.`,
    )
  }
  if (booking.partySize > settingCaps.maxGolfers) {
    throw new BookingIncompleteError(
      `We can seat up to ${settingCaps.maxGolfers} golfers online — call us for a larger event.`,
    )
  }
  if (booking.fnbGuests > settingCaps.maxFnbGuests) {
    throw new BookingIncompleteError(
      `Up to ${settingCaps.maxFnbGuests} additional food & drink guests can be added online — call us for more.`,
    )
  }

  const quote = await computeQuote({
    partySize: booking.partySize,
    fnbGuests: booking.fnbGuests,
    packageId: booking.packageId,
    fnbPackageId: booking.fnbPackageId,
    addOns: booking.addOns.map((a) => ({ addOnId: a.addOnId, quantity: a.quantity })),
    dateStr,
    startMinutes,
  })

  // A checkout always has a concrete date+time; if the rate engine could only
  // produce a fallback "from" estimate (or $0), the rate table has a gap for
  // this slot. Refuse to silently book at the wrong price and alert staff.
  if (pkg.pricingType === 'BAY_RATE' && (quote.estimated || quote.packageTotal <= 0)) {
    void notifyStaff({
      title: `Rate table gap blocked a checkout — ${booking.reference}`,
      lines: [
        `${dateStr} at ${minutesToLabel(startMinutes)} for ${quote.baysNeeded} bays has no matching ${pkg.rateTag} rate.`,
        'Add the missing rate row in admin → Bay rates; the customer was asked to call.',
      ],
      adminPath: '/admin/rates',
      urgent: true,
    })
    throw new BookingIncompleteError(
      'We can’t price that time slot online — please call us and we’ll book it for you.',
    )
  }

  // "+30 min" style add-ons extend the actual reserved window, not just the bill.
  const extraMinutes = booking.addOns
    .filter((a) => a.addOn.unit === 'PER_30_MIN')
    .reduce((sum, a) => sum + a.quantity * 30, 0)
  const endMinutes = startMinutes + quote.durationMinutes + extraMinutes

  const setting = await prisma.setting.findUniqueOrThrow({ where: { id: 1 } })
  // Respect the day's real party hours (and any closure), not a global window.
  const ctx = await hoursContext(dateStr)
  const dayClose = ctx.party ? ctx.party.closeMinute : setting.closeHour * 60
  // Party hours already run past the dome's public close, so a booking that
  // spills into the small hours is inside this limit rather than beyond it.
  // Only a window past the LATEST we will serve is refused; one that merely
  // runs past closing is good business that needs a coordinator, and is routed
  // to review below instead of being turned away.
  if (endMinutes > dayClose || (ctx.party && !isSellable(ctx, startMinutes, endMinutes))) {
    throw new BookingConflictError(
      'That window runs later than we can serve on this day — pick an earlier start time or trim the extra time.',
    )
  }

  const holdExpiresAt = new Date(Date.now() + setting.holdMinutes * 60_000)

  // Ask Trackman what it has sold for this date, right now, before committing.
  //
  // The network call is deliberately outside the lock below: it takes as long as
  // it takes, and running it inside would queue every other checkout for this
  // date behind it and eat into the transaction timeout. The resulting rows are
  // written inside the lock, so they cannot interleave with a competing
  // checkout's refresh.
  //
  // This runs for every window, including ones configured golf hours call
  // uncontested. That shortcut is not trustworthy: the hours table has the dome
  // shut Mon–Thu through the off-season, while the live feed shows those days
  // reaching all 30 bays. An assumption about the calendar is not a substitute
  // for asking.
  // Widened by the same buffer assignBays applies, so "is anything of theirs
  // near this window" is asked exactly the way the engine asks it.
  const live = await readLive(
    dateStr,
    Math.max(0, startMinutes - setting.bufferMinutes),
    endMinutes + setting.bufferMinutes,
    CHECKOUT_MAX_AGE_MS,
  )

  // Assignment + persistence run under a per-date advisory lock so two
  // simultaneous checkouts can't read the same availability and take the
  // same bays.
  await withBayLock(dateStr, async (tx) => {
    await commitLive(dateStr, live, tx)
    const assignment = await availability.assignBays(
      dateStr,
      startMinutes,
      endMinutes,
      quote.baysNeeded,
      booking.id,
    )
    if (!assignment) {
      throw new BookingConflictError('That time was just taken — please pick another slot.')
    }
    await tx.bookingResource.deleteMany({ where: { bookingId: id } })
    await tx.bookingResource.createMany({
      data: assignment.resourceIds.map((resourceId) => ({ bookingId: id, resourceId })),
    })
    await tx.booking.update({
      where: { id },
      data: {
        status: 'PENDING',
        // Shared bays need a human look unless Trackman has POSITIVELY told us
        // this window is free — which takes more than a zero.
        //
        // Parties are booked weeks or months out, and Trackman's book for those
        // dates is empty: across the whole forward horizon it currently returns
        // no bookings at all, on any date. So "zero bays busy" is the answer for
        // essentially every booking made here, and treating it as safety would
        // auto-confirm the entire calendar against bays Trackman goes on to sell
        // underneath it as each date approaches. That is the exact failure this
        // check exists to prevent, and reading absence as evidence would cause
        // it rather than catch it.
        //
        // Review is therefore skipped only when the feed shows Trackman IS
        // selling that date and our window is clear within it. No data, an empty
        // date, or a failed read all keep the human in the loop.
        //
        // An after-hours event always goes to a coordinator regardless of bays.
        // Running past close is a staffing decision — bar, kitchen, front desk —
        // and no amount of free floor answers it.
        needsReview:
          assignment.afterHours ||
          (assignment.usedShared && !(live.ok && live.datePopulated && live.demandInWindow === 0)),
        holdExpiresAt,
        endMinutes,
        baysNeeded: quote.baysNeeded,
        packageTotal: quote.packageTotal + quote.peakAdjustment, // fold peak into package line
        fnbTotal: quote.fnbTotal,
        addOnsTotal: quote.addOnsTotal,
        serviceCharge: quote.serviceCharge,
        taxAmount: quote.taxAmount,
        total: quote.total,
        depositAmount: quote.depositAmount,
        balanceDue: quote.balanceDue,
      },
    })
  })

  return { booking: await prisma.booking.findUniqueOrThrow({ where: { id } }), quote }
}

export type QuoteInput = {
  total: number // cents
  dateStr: string
  startMinutes: number
  durationMinutes: number
  partySize: number
  message?: string | null
}

/**
 * Staff action: turn a lead into a PENDING quote booking with a custom total,
 * attempt to hold bays, email the customer a deposit pay link, and advance the
 * lead to PROPOSAL_SENT. Returns the booking + the pay URL.
 */
export async function createQuoteBookingFromLead(leadId: string, input: QuoteInput) {
  const [lead, setting] = await Promise.all([
    prisma.lead.findUniqueOrThrow({ where: { id: leadId } }),
    prisma.setting.findUniqueOrThrow({ where: { id: 1 } }),
  ])

  const depositAmount = applyPercent(input.total, setting.depositPercent)
  const balanceDue = input.total - depositAmount
  const endMinutes = input.startMinutes + input.durationMinutes
  const baysNeeded = baysFor(input.partySize, setting.bayCapacity)

  let reference = generateReference()
  for (let i = 0; i < 5; i++) {
    if (!(await prisma.booking.findUnique({ where: { reference } }))) break
    reference = generateReference()
  }

  const booking = await prisma.booking.create({
    data: {
      reference,
      status: 'PENDING',
      eventType: lead.eventType,
      date: new Date(`${input.dateStr}T00:00:00.000Z`),
      startMinutes: input.startMinutes,
      endMinutes,
      partySize: input.partySize,
      baysNeeded,
      customerName: lead.customerName,
      customerEmail: lead.customerEmail,
      customerPhone: lead.customerPhone,
      // Carry the inquiry's "how did you hear about us" answer onto the booking.
      notes: (() => {
        const h = readHeard(lead.message)
        return h.source ? withHeard(input.message ?? '', h.source, h.detail) : (input.message ?? null)
      })(),
      packageTotal: input.total, // lump custom quote
      total: input.total,
      depositAmount,
      balanceDue,
    },
  })

  // Best-effort bay hold (custom events may be coordinated manually if full).
  // Quotes hold bays for 14 days max — an unpaid quote must not block a prime
  // date forever (the cron frees the bays but keeps the quote payable).
  const assignment = await withBayLock(input.dateStr, async (tx) => {
    const a = await availability.assignBays(
      input.dateStr,
      input.startMinutes,
      endMinutes,
      baysNeeded,
      booking.id,
    )
    if (a) {
      await tx.bookingResource.createMany({
        data: a.resourceIds.map((resourceId) => ({ bookingId: booking.id, resourceId })),
      })
    }
    return a
  })
  await prisma.booking.update({
    where: { id: booking.id },
    data: {
      // Quotes on shared bays (or with no bays held) need the same Trackman
      // check as instant bookings before their deposit auto-confirms them.
      needsReview: assignment ? assignment.usedShared && !assignment.uncontested : true,
      holdExpiresAt: new Date(Date.now() + 14 * 86_400_000),
    },
  })

  await prisma.lead.update({ where: { id: leadId }, data: { status: 'PROPOSAL_SENT' } })

  const appUrl = process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000'
  const payUrl = `${appUrl}/pay/${booking.id}?t=${bookingToken(booking.id)}`
  const email = buildQuoteEmail({
    name: lead.customerName,
    reference,
    total: input.total,
    depositAmount,
    payUrl,
    message: input.message,
  })
  if (lead.customerEmail) {
    await sendEmail({ to: lead.customerEmail, subject: email.subject, html: email.html, text: email.text })
  }

  return { booking, payUrl, baysAssigned: !!assignment }
}

/**
 * Create a Stripe PaymentIntent for the deposit, or return dev-mode info when
 * Stripe is not configured.
 */
export async function createDepositIntent(id: string) {
  const [booking, setting] = await Promise.all([
    prisma.booking.findUniqueOrThrow({ where: { id } }),
    prisma.setting.findUniqueOrThrow({ where: { id: 1 } }),
  ])
  const amountDue = Math.max(0, booking.depositAmount - booking.giftCardApplied)

  // A gift card covering the full deposit means nothing to charge now.
  if (amountDue <= 0) {
    return { mode: 'covered' as const, clientSecret: null, amount: 0, cardFee: 0 }
  }

  // Optional card convenience fee (off by default; setting.cardFeePct = 0).
  const cardFee = setting.cardFeePct > 0 ? Math.round((amountDue * setting.cardFeePct) / 100) : 0
  const charge = amountDue + cardFee

  const stripe = getStripe()
  if (!stripe) {
    return { mode: 'dev' as const, clientSecret: null, amount: charge, cardFee }
  }
  // ONE deposit intent per booking, kept in step with what is owed.
  //
  // This used to mint a fresh intent on every call — and the checkout page calls
  // it again whenever a promo or gift card is applied, and every time the pay
  // link is opened. The card form already on screen stays bound to the FIRST
  // intent (Stripe's payment form cannot switch intents once mounted), so the
  // guest saw the new, lower amount on the button but was charged the old one,
  // and the webhook then refused the payment because it was not the intent on
  // file: money taken, booking left unconfirmed, hold released 30 minutes later.
  // Updating the existing intent's amount instead means whichever form the guest
  // pays from charges what is owed now.
  if (booking.stripePaymentIntentId) {
    const existing = await stripe.paymentIntents.retrieve(booking.stripePaymentIntentId)
    if (existing.status === 'succeeded' || existing.status === 'processing') {
      // Money is already in (or on its way). Never open a second charge; the
      // webhook will confirm the booking.
      return { mode: 'paid' as const, clientSecret: null, amount: existing.amount, cardFee: 0 }
    }
    if (existing.status !== 'canceled') {
      if (existing.amount === charge) {
        return { mode: 'stripe' as const, clientSecret: existing.client_secret, amount: charge, cardFee }
      }
      try {
        const live = await stripe.paymentIntents.update(existing.id, { amount: charge })
        return { mode: 'stripe' as const, clientSecret: live.client_secret, amount: charge, cardFee }
      } catch (e) {
        // Stripe refused the change (e.g. mid-authentication). Retire the old
        // intent so it can no longer be paid, then mint a fresh one below.
        console.error('deposit intent update failed; replacing it', e)
        await stripe.paymentIntents.cancel(existing.id).catch(() => undefined)
      }
    }
  }
  const intent = await stripe.paymentIntents.create({
    amount: charge,
    currency: 'usd',
    payment_method_types: PAYMENT_METHOD_TYPES,
    metadata: { bookingId: booking.id, reference: booking.reference, kind: 'deposit' },
    description: `Deposit — ${booking.reference} — Whitetail Ridge Golf Dome`,
  })
  await prisma.booking.update({
    where: { id },
    data: { stripePaymentIntentId: intent.id },
  })
  return { mode: 'stripe' as const, clientSecret: intent.client_secret, amount: charge, cardFee }
}

/**
 * Housekeeping: revert expired, unpaid checkout holds to DRAFT and free their
 * bays. (Availability already ignores them in real time; this keeps the admin
 * clean and makes the drafts recovery-email eligible.) Quote bookings have no
 * expiry and are untouched.
 */
export async function releaseExpiredHolds() {
  // Instant-book checkout holds (have a package): revert to DRAFT, free bays.
  const expired = await prisma.booking.findMany({
    where: {
      status: 'PENDING',
      depositPaid: false,
      packageId: { not: null },
      holdExpiresAt: { not: null, lt: new Date() },
    },
    select: { id: true },
  })
  for (const { id } of expired) {
    await prisma.$transaction([
      prisma.bookingResource.deleteMany({ where: { bookingId: id } }),
      prisma.booking.update({
        where: { id },
        data: { status: 'DRAFT', needsReview: false, holdExpiresAt: null },
      }),
    ])
  }

  // Staff quotes (no package): free the bays but keep the quote PENDING so the
  // pay link still works — the deposit just re-checks availability when it lands.
  const staleQuotes = await prisma.booking.findMany({
    where: {
      status: 'PENDING',
      depositPaid: false,
      packageId: null,
      holdExpiresAt: { not: null, lt: new Date() },
      resources: { some: {} },
    },
    select: { id: true, reference: true, customerName: true, date: true },
  })
  for (const q of staleQuotes) {
    await prisma.$transaction([
      prisma.bookingResource.deleteMany({ where: { bookingId: q.id } }),
      prisma.booking.update({ where: { id: q.id }, data: { holdExpiresAt: null } }),
    ])
    await notifyStaff({
      title: `Quote hold released — ${q.reference}`,
      lines: [
        `${q.customerName ?? 'Guest'}'s quote for ${dateStrOf(q.date)} went unpaid for 14 days; its bays are back on sale.`,
        'The pay link still works — if they pay later, availability is re-checked automatically.',
      ],
      adminPath: `/admin/bookings/${q.id}`,
    })
  }
  return { released: expired.length, quoteHoldsReleased: staleQuotes.length }
}

/** Send one abandoned-cart recovery email (next stage) and stamp the booking. */
export async function sendRecoveryEmail(
  id: string,
  promo?: { code: string; percentOff: number; amountOff: number } | null,
) {
  const booking = await prisma.booking.findUniqueOrThrow({ where: { id } })
  if (booking.status !== 'DRAFT' || !booking.customerEmail) return false
  if (booking.recoveryStage === RECOVERY_UNSUBSCRIBED) return false // they asked us to stop
  const stage = Math.min(booking.recoveryStage + 1, 3) as 1 | 2 | 3
  const token = bookingToken(booking.id)
  const resumeUrl = `${appUrl()}/book?draft=${booking.id}&t=${token}`
  const unsubscribeUrl = `${appUrl()}/unsubscribe?b=${booking.id}&t=${token}`
  // A family who already chose a date and time gets a reminder about THAT party:
  // the day, the time, the price and what it takes to lock it in.
  const slot = await slotReminderFacts(booking.id).catch(() => null)
  const email = buildRecoveryEmail({
    name: booking.customerName,
    resumeUrl,
    unsubscribeUrl,
    stage,
    slot,
    promo: stage >= 2 ? promo : null, // sweeten only the later touches
  })
  await sendEmail({ to: booking.customerEmail, subject: email.subject, html: email.html, text: email.text })
  await prisma.booking.update({
    where: { id },
    data: { recoveryEmailSentAt: new Date(), recoveryStage: stage },
  })
  return true
}

/**
 * Staged abandoned-cart recovery (cron): touch 1 after `minutesOld`, touch 2
 * after 24h, touch 3 after 72h (later touches can feature a promo code).
 *
 * Before each send it checks the reminder still makes sense (see
 * recoverySkipReason): not unsubscribed, not already booked under the same
 * address, not superseded by a newer try from the same family, and — for a
 * family that chose a time — that the time can still be booked. A draft that
 * fails those checks is stamped RECOVERY_STOPPED so it leaves the queue.
 */
export async function sendRecoveryEmailsToStaleDrafts(minutesOld = 60) {
  const now = Date.now()
  const [first, second, third] = await Promise.all([
    prisma.booking.findMany({
      where: {
        status: 'DRAFT',
        customerEmail: { not: null },
        recoveryStage: 0,
        recoveryEmailSentAt: null,
        updatedAt: { lt: new Date(now - minutesOld * 60_000) },
      },
      select: { id: true },
      orderBy: { updatedAt: 'desc' },
      take: 200,
    }),
    prisma.booking.findMany({
      where: {
        status: 'DRAFT',
        customerEmail: { not: null },
        OR: [{ recoveryStage: 1 }, { recoveryStage: 0, recoveryEmailSentAt: { not: null } }],
        recoveryEmailSentAt: { lt: new Date(now - 24 * 3_600_000) },
      },
      select: { id: true },
      orderBy: { updatedAt: 'desc' },
      take: 200,
    }),
    prisma.booking.findMany({
      where: {
        status: 'DRAFT',
        customerEmail: { not: null },
        recoveryStage: 2,
        recoveryEmailSentAt: { lt: new Date(now - 72 * 3_600_000) },
      },
      select: { id: true },
      orderBy: { updatedAt: 'desc' },
      take: 200,
    }),
  ])

  const promo = await featuredRecoveryPromo()
  let sent = 0
  let skipped = 0
  for (const { id } of [...first, ...second, ...third]) {
    try {
      const draft = await prisma.booking.findUniqueOrThrow({
        where: { id },
        select: { id: true, createdAt: true, customerEmail: true, packageId: true, date: true, startMinutes: true },
      })
      const reason = await recoverySkipReason(draft)
      if (reason) {
        skipped++
        if (reason !== 'unsubscribed') {
          await prisma.booking.update({ where: { id }, data: { recoveryStage: RECOVERY_STOPPED } })
        }
        continue
      }
      if (await sendRecoveryEmail(id, promo)) sent++
    } catch (e) {
      console.error('recovery email failed for', id, e)
    }
  }
  return { eligible: first.length + second.length + third.length, sent, recoverySkipped: skipped }
}

/** 24h follow-up for NEW leads no one has closed yet (speed-to-lead insurance). */
export async function sendLeadFollowUps() {
  const cutoff = new Date(Date.now() - 24 * 3_600_000)
  const leads = await prisma.lead.findMany({
    where: { status: 'NEW', followUpSentAt: null, createdAt: { lt: cutoff } },
    take: 100,
  })
  let sent = 0
  for (const lead of leads) {
    try {
      const email = buildLeadFollowUpEmail({ name: lead.customerName, inquireUrl: `${appUrl()}/inquire` })
      await sendEmail({ to: lead.customerEmail, subject: email.subject, html: email.html, text: email.text })
      await prisma.lead.update({ where: { id: lead.id }, data: { followUpSentAt: new Date() } })
      sent++
    } catch (e) {
      console.error('lead follow-up failed for', lead.id, e)
    }
  }
  return { leadFollowUps: sent }
}

function confirmationData(b: {
  reference: string
  customerName: string | null
  date: Date
  startMinutes: number
  endMinutes: number
  partySize: number
  fnbGuests?: number
  package: { name: string } | null
  total: number
  depositAmount: number
  balanceDue: number
}) {
  return {
    reference: b.reference,
    customerName: b.customerName ?? 'Guest',
    dateStr: dateStrOf(b.date),
    startMinutes: b.startMinutes,
    endMinutes: b.endMinutes,
    partySize: b.partySize,
    fnbGuests: b.fnbGuests ?? 0,
    packageName: b.package?.name ?? 'Event package',
    total: b.total,
    depositAmount: b.depositAmount,
    balanceDue: b.balanceDue,
  }
}

/** Move a paid booking to CONFIRMED: debit gift, send confirmation + invite. */
async function finalizeConfirmed(id: string, paymentIntentId?: string) {
  const updated = await prisma.booking.update({
    where: { id },
    data: {
      status: 'CONFIRMED',
      depositPaid: true,
      needsReview: false,
      holdExpiresAt: null,
      paidAt: new Date(),
      ...(paymentIntentId ? { stripePaymentIntentId: paymentIntentId } : {}),
    },
    include: { package: true },
  })

  // Server-side Purchase to Meta — this fires from the payment webhook, the one
  // place a deposit is definitely real, so ad optimization learns from money
  // rather than page views. event_id = booking.id dedupes against the
  // confirmation page's pixel event, and the value matches that event: the
  // booking TOTAL (the contracted event value), not the 10% deposit, so Meta
  // optimizes toward big bookings rather than small ones. Both transports must
  // carry the same value or dedup makes the reporting untrustworthy.
  await sendMetaEvent({
    eventName: 'Purchase',
    eventId: updated.id,
    email: updated.customerEmail,
    phone: updated.customerPhone,
    value: updated.total / 100,
    fbclid: updated.fbclid,
    // Stamped on the draft at the email step, because this fires from the Stripe
    // webhook where there is no browser request and therefore no cookies.
    fbp: updated.fbp,
    fbc: updated.fbc,
    sourceUrl: `${appUrl()}/book`,
  })

  if (updated.giftCardCode && updated.giftCardApplied > 0) {
    try {
      const debit = await debitGiftCard(updated.giftCardCode, updated.giftCardApplied)
      if (!debit.ok) {
        // Card no longer covers what was applied (spent on another booking in
        // the meantime). The event stays confirmed; the shortfall moves to the
        // balance and staff are told to collect it.
        await prisma.booking.update({
          where: { id },
          data: {
            balanceDue: { increment: updated.giftCardApplied },
            giftCardApplied: 0,
            balancePaid: false,
          },
        })
        await notifyStaff({
          title: `Gift card shortfall — ${updated.reference}`,
          lines: [
            `Gift card ${updated.giftCardCode} no longer covers the ${formatCents(updated.giftCardApplied)} applied at checkout (used elsewhere first).`,
            'The amount was added to the balance due — collect it at the event.',
          ],
          adminPath: `/admin/bookings/${updated.id}`,
          urgent: true,
        })
      }
    } catch (e) {
      console.error('gift debit failed', e)
    }
  }
  if (updated.promoCode) await redeemPromo(updated.promoCode)

  const data = confirmationData(updated)
  const links = guestLinks(updated.id)
  const email = buildConfirmationEmail({ ...data, manageUrl: links.manageUrl, inviteUrl: links.inviteUrl })
  if (updated.customerEmail) {
    await sendEmail({
      to: updated.customerEmail,
      subject: email.subject,
      html: email.html,
      text: email.text,
      icsContent: buildIcs(data),
    })
  }

  await notifyStaff({
    title: `🟢 BOOKED: ${updated.customerName ?? 'Guest'} · ${formatCents(updated.total)} · ${data.dateStr} — ${updated.reference}`,
    lines: [
      `${updated.customerName ?? 'Guest'} · ${updated.partySize} guests · ${data.packageName}`,
      `${data.dateStr}, ${minutesToLabel(updated.startMinutes)}–${minutesToLabel(updated.endMinutes)}`,
      `Total ${formatCents(updated.total)} · deposit paid ${formatCents(updated.depositAmount)}`,
    ],
    adminPath: `/admin/bookings/${updated.id}`,
  })
  return updated
}

/**
 * Deposit succeeded. If the booking uses only Exclusive bays, confirm instantly.
 * If it touched Shared bays (needsReview), capture the deposit but hold for staff
 * confirmation against Trackman and send a "deposit received" email.
 */
export async function confirmPaid(id: string, paymentIntentId?: string) {
  const booking = await prisma.booking.findUniqueOrThrow({
    where: { id },
    include: { package: true, resources: true },
  })
  if (booking.status === 'CONFIRMED' || booking.depositPaid) {
    // A webhook retry of the SAME intent is normal and must stay silent — that's
    // the idempotency this early return exists for. A DIFFERENT intent means a
    // second deposit was genuinely captured for this event: money we now owe
    // back, which used to disappear here with no alert and no refund path.
    const duplicateCharge =
      !!paymentIntentId &&
      !!booking.stripePaymentIntentId &&
      paymentIntentId !== booking.stripePaymentIntentId
    if (duplicateCharge) {
      await prisma.booking.update({ where: { id }, data: { needsReview: true } })
      await notifyStaff({
        title: `Second deposit captured — ${booking.reference}`,
        lines: [
          `${booking.customerName ?? 'Guest'} has been charged twice for ${booking.reference}.`,
          `Already recorded: ${booking.stripePaymentIntentId}. New payment: ${paymentIntentId}.`,
          `Refund ${formatCents(booking.depositAmount)} in Stripe and tell the guest.`,
        ],
        adminPath: `/admin/bookings/${booking.id}`,
        urgent: true,
      })
    }
    return booking
  }

  // A payment landing on a CANCELLED booking must never resurrect it — record
  // the payment for staff to refund, and stop.
  if (booking.status === 'CANCELLED') {
    await prisma.booking.update({
      where: { id },
      data: { ...(paymentIntentId ? { stripePaymentIntentId: paymentIntentId } : {}) },
    })
    await notifyStaff({
      title: `Payment received on a CANCELLED booking — ${booking.reference}`,
      lines: [
        `${booking.customerName ?? 'Guest'} paid ${formatCents(booking.depositAmount)} on a booking that was already cancelled.`,
        'Refund it in Stripe and contact the guest.',
      ],
      adminPath: `/admin/bookings/${booking.id}`,
      urgent: true,
    })
    return booking
  }

  // Stripe delivers at-least-once, and two concurrent deliveries both cleared the
  // depositPaid check above before either had written anything — enough to debit
  // the gift card twice, increment the promo redemption twice, and send the guest
  // two confirmations. Claim the booking atomically: exactly one caller can flip
  // depositPaid from false, and the loser stops here.
  //
  // The trade: if the work below then throws, the row is left paid-but-
  // unconfirmed and a Stripe retry will short-circuit on the guard above rather
  // than finishing the job. That was already true of the existing write ordering,
  // and it surfaces as a needs-review booking rather than a silent double-charge.
  const claim = await prisma.booking.updateMany({
    where: { id, depositPaid: false },
    data: { depositPaid: true },
  })
  if (claim.count === 0) return booking // another delivery is already handling it

  // If the payment landed after the hold expired — or the hold was already
  // released (reverted to DRAFT, bays freed) — the bays may have been given
  // away. Re-assign under the date lock before confirming. If that fails, keep
  // the deposit and route to staff review rather than double-booking.
  let needsReview = booking.needsReview
  const holdLapsed = booking.holdExpiresAt !== null && booking.holdExpiresAt < new Date()
  const noBays = booking.resources.length === 0 || booking.status === 'DRAFT'
  if (holdLapsed || noBays) {
    const dateStr = dateStrOf(booking.date)
    needsReview = await withBayLock(dateStr, async (tx) => {
      const assignment = await availability.assignBays(
        dateStr,
        booking.startMinutes,
        booking.endMinutes,
        booking.baysNeeded,
        booking.id,
      )
      if (assignment) {
        await tx.bookingResource.deleteMany({ where: { bookingId: id } })
        await tx.bookingResource.createMany({
          data: assignment.resourceIds.map((resourceId) => ({ bookingId: id, resourceId })),
        })
        return assignment.usedShared && !assignment.uncontested
      }
      return true // bays gone — staff will re-slot with the guest
    })
    await prisma.booking.update({
      where: { id },
      data: { needsReview, status: 'PENDING' }, // late payment on a released DRAFT re-enters the pipeline
    })
  }

  if (needsReview) {
    const updated = await prisma.booking.update({
      where: { id },
      data: {
        depositPaid: true,
        paidAt: new Date(),
        ...(paymentIntentId ? { stripePaymentIntentId: paymentIntentId } : {}),
      },
      include: { package: true },
    })
    const email = buildDepositReceivedEmail(confirmationData(updated))
    if (updated.customerEmail) {
      await sendEmail({ to: updated.customerEmail, subject: email.subject, html: email.html, text: email.text })
    }
    // Give staff the one fact the Trackman check needs (which bays) and a
    // one-tap approve link so review doesn't require the admin login dance.
    const held = await prisma.bookingResource.findMany({
      where: { bookingId: id },
      include: { resource: true },
    })
    const bayNames = held.map((r) => r.resource.name).join(', ') || 'none assigned'
    const approval = signApproval(updated.id)
    await notifyStaff({
      title: `Booking needs review — ${updated.reference}`,
      lines: [
        `${updated.customerName ?? 'Guest'} paid a ${formatCents(updated.depositAmount)} deposit`,
        `${dateStrOf(updated.date)}, ${minutesToLabel(updated.startMinutes)}–${minutesToLabel(updated.endMinutes)} · ${updated.partySize} guests`,
        `Bays held: ${bayNames}`,
        'Check Trackman for conflicts on those bays, then tap Approve to finalize.',
      ],
      adminPath: `/admin/bookings/${updated.id}`,
      urgent: true,
      actionUrl: `${appUrl()}/api/staff/approve?bid=${updated.id}&exp=${approval.exp}&sig=${approval.sig}`,
      actionLabel: 'Approve booking',
    })
    return updated // stays PENDING, awaiting staff review
  }

  return finalizeConfirmed(id, paymentIntentId)
}

function appUrl(): string {
  return process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000'
}

export function guestLinks(bookingId: string) {
  const base = appUrl()
  const t = bookingToken(bookingId)
  return {
    // Personal links carry the booking token — they open the record.
    manageUrl: `${base}/manage/${bookingId}?t=${t}`,
    balanceUrl: `${base}/balance/${bookingId}?t=${t}`,
    // The invite is meant to be forwarded to every guest, so it gets NO token.
    // Its page renders only the host's first name, the date, the time and the
    // address, and now that ids alone unlock nothing, sharing it is safe.
    inviteUrl: `${base}/invite/${bookingId}`,
  }
}

/**
 * Send pre-event reminders (cron): a "week out" upsell reminder and a
 * "tomorrow" logistics reminder, each once per confirmed booking.
 */
export async function sendEventReminders() {
  const todayMidnight = todayVenueMidnight()
  const in1 = new Date(todayMidnight.getTime() + 1 * 86_400_000)
  const in7 = new Date(todayMidnight.getTime() + 7 * 86_400_000)

  const [weekOut, dayBefore] = await Promise.all([
    prisma.booking.findMany({
      where: {
        status: 'CONFIRMED',
        customerEmail: { not: null },
        reminder7SentAt: null,
        date: { gt: in1, lte: in7 },
      },
      include: { package: true },
      take: 200,
    }),
    prisma.booking.findMany({
      where: {
        status: 'CONFIRMED',
        customerEmail: { not: null },
        reminder1SentAt: null,
        date: { gte: todayMidnight, lte: in1 },
      },
      include: { package: true },
      take: 200,
    }),
  ])

  let sent = 0
  for (const [list, kind, stamp] of [
    [weekOut, 'week', 'reminder7SentAt'],
    [dayBefore, 'day', 'reminder1SentAt'],
  ] as const) {
    for (const b of list) {
      try {
        const email = buildReminderEmail(
          { ...confirmationData(b), balanceDue: b.balancePaid ? 0 : b.balanceDue, ...guestLinks(b.id) },
          kind,
        )
        await sendEmail({ to: b.customerEmail!, subject: email.subject, html: email.html, text: email.text })
        await prisma.booking.update({ where: { id: b.id }, data: { [stamp]: new Date() } })
        sent++
      } catch (e) {
        console.error(`${kind} reminder failed for`, b.id, e)
      }
    }
  }
  return { reminders: sent }
}

/** Stripe intent (or dev fallback) for the outstanding event balance. */
export async function createBalanceIntent(id: string) {
  const [booking, setting] = await Promise.all([
    prisma.booking.findUniqueOrThrow({ where: { id } }),
    prisma.setting.findUniqueOrThrow({ where: { id: 1 } }),
  ])
  if (booking.status !== 'CONFIRMED' || booking.balancePaid || booking.balanceDue <= 0) {
    return null
  }
  const cardFee = setting.cardFeePct > 0 ? Math.round((booking.balanceDue * setting.cardFeePct) / 100) : 0
  const charge = booking.balanceDue + cardFee

  const stripe = getStripe()
  if (!stripe) return { mode: 'dev' as const, clientSecret: null, amount: charge, cardFee }
  const intent = await stripe.paymentIntents.create({
    amount: charge,
    currency: 'usd',
    payment_method_types: PAYMENT_METHOD_TYPES,
    metadata: {
      bookingId: booking.id,
      reference: booking.reference,
      kind: 'balance',
      // What this intent was minted to settle. A guest can leave the balance page
      // open, get upsold, and only then pay — at which point the intent covers a
      // balance that no longer exists. Stamping it here lets the webhook tell a
      // current intent from a stale one without guessing from the amount.
      balanceDueAtCreation: String(booking.balanceDue),
    },
    description: `Balance — ${booking.reference} — Whitetail Ridge Golf Dome`,
  })
  return { mode: 'stripe' as const, clientSecret: intent.client_secret, amount: charge, cardFee }
}

/**
 * Mark the event balance paid; receipt to guest, heads-up to staff.
 *
 * `paymentIntentId` is the Stripe intent that actually paid, and is recorded so
 * the balance can be refunded and so a dispute on it can be traced back here.
 * It is genuinely absent when staff mark a cash payment at the venue, so it is
 * optional rather than required.
 */
export async function confirmBalancePaid(id: string, paymentIntentId?: string) {
  const booking = await prisma.booking.findUniqueOrThrow({ where: { id }, include: { package: true } })
  if (booking.balancePaid) {
    // Already settled. Stripe redelivers, so the SAME intent arriving twice is
    // routine and silent. A DIFFERENT one means we captured a second balance
    // payment the guest is owed back — money in limbo, so say so loudly.
    if (paymentIntentId && booking.stripeBalanceIntentId && booking.stripeBalanceIntentId !== paymentIntentId) {
      await prisma.booking.update({ where: { id }, data: { needsReview: true } })
      await notifyStaff({
        title: `Balance paid twice — ${booking.reference}`,
        lines: [
          `The balance was already settled by ${booking.stripeBalanceIntentId}, but ${paymentIntentId} also succeeded.`,
          `${booking.customerName ?? 'Guest'} · ${dateStrOf(booking.date)}.`,
          'The second charge was NOT recorded against the booking. Refund it in Stripe.',
        ],
        adminPath: `/admin/bookings/${booking.id}`,
        urgent: true,
      })
    }
    return booking // idempotent
  }

  // Move the outstanding amount into "collected" in one statement.
  //
  // balanceDue means what is STILL owed. Leaving it set once paid meant a later
  // upsell — which does `balanceDue: { increment: delta }` — incremented a base
  // that had already been collected, re-billing the whole balance on top of the
  // new line. Column-to-column in raw SQL so the add and the zeroing can't be
  // split by a concurrent upsell, and gated on balancePaid = false so Stripe's
  // at-least-once delivery can't count the same payment twice.
  // The intent id is set in the same statement as the claim, so a row can never
  // read as paid while the charge that paid it is unrecorded. COALESCE keeps any
  // existing value when there is no intent (a cash payment marked by staff).
  const claimed = await prisma.$executeRaw`
    UPDATE "Booking"
       SET "balancePaid" = true,
           "balancePaidAt" = NOW(),
           "balancePaidAmount" = "balancePaidAmount" + "balanceDue",
           "balanceDue" = 0,
           "stripeBalanceIntentId" = COALESCE(${paymentIntentId ?? null}::text, "stripeBalanceIntentId")
     WHERE "id" = ${id} AND "balancePaid" = false`
  if (claimed === 0) return booking

  const updated = await prisma.booking.findUniqueOrThrow({ where: { id } })
  // Read the amount back off the row rather than trusting the value we read
  // before the update, so the receipt and the staff note quote what was actually
  // collected even if an upsell moved the balance in between.
  const paidNow = updated.balancePaidAmount - booking.balancePaidAmount

  const receipt = buildBalanceReceiptEmail({ ...confirmationData(booking), balanceDue: paidNow })
  if (booking.customerEmail) {
    await sendEmail({ to: booking.customerEmail, subject: receipt.subject, html: receipt.html, text: receipt.text })
  }
  await notifyStaff({
    title: `🟢 PAID IN FULL: ${booking.customerName ?? 'Guest'} · ${formatCents(paidNow)} — ${booking.reference}`,
    lines: [
      `${booking.customerName ?? 'Guest'} paid the remaining ${formatCents(paidNow)}`,
      `Event ${dateStrOf(booking.date)} · fully paid`,
    ],
    adminPath: `/admin/bookings/${booking.id}`,
  })
  return updated
}

export type RescheduleResult =
  | { ok: false; error: string }
  | {
      ok: true
      previousDateStr: string
      dateStr: string
      startMinutes: number
      endMinutes: number
      needsReview: boolean
      /** What these same selections would cost on the new date, and the difference. */
      priceOnNewDate: number | null
      priceDelta: number | null
      warnings: string[]
      guestNotified: boolean
    }

/**
 * Move a booking to a new date/time, keeping the money, the reference and the
 * guest's paid deposit exactly as they are.
 *
 * Before this the only way to move an event was cancel-and-rebook, which refunds
 * the deposit, issues a new reference, and loses the gift card and promo already
 * applied — so in practice staff edited nothing and the calendar went stale.
 *
 * Deliberately does NOT re-price. Peak/off-peak and the bay rate table both key
 * off the date, so a Saturday party moved to a Tuesday really is worth less (and
 * vice versa), but silently re-billing a guest whose party WE moved is hostile,
 * and silently absorbing a shortfall surprises the venue. The new price is
 * computed and reported so staff can decide; nothing is charged either way.
 */
export async function rescheduleBooking(
  id: string,
  input: { dateStr: string; startMinutes: number; notifyGuest?: boolean },
): Promise<RescheduleResult> {
  const booking = await prisma.booking.findUnique({
    where: { id },
    include: { package: true, addOns: true },
  })
  if (!booking) return { ok: false, error: 'Booking not found.' }

  // DRAFT has no slot worth moving, and moving something CANCELLED or COMPLETED
  // is almost always a misclick on the wrong booking.
  if (booking.status !== 'CONFIRMED' && booking.status !== 'PENDING') {
    return { ok: false, error: `A ${booking.status.toLowerCase()} booking can't be rescheduled.` }
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.dateStr)) {
    return { ok: false, error: 'Date must be YYYY-MM-DD.' }
  }
  if (!Number.isInteger(input.startMinutes) || input.startMinutes < 0 || input.startMinutes >= 1440) {
    return { ok: false, error: 'Start time is outside the day.' }
  }
  if (input.dateStr < todayStr()) {
    return { ok: false, error: 'That date is in the past.' }
  }

  // Duration is preserved: this action moves an event, it does not resize it.
  // Changing the length would change the bay-rate block and so the price.
  const duration = booking.endMinutes - booking.startMinutes
  const endMinutes = input.startMinutes + duration
  if (endMinutes > 1440) {
    return { ok: false, error: 'That start time runs the event past midnight.' }
  }

  const previousDateStr = dateStrOf(booking.date)
  if (previousDateStr === input.dateStr && booking.startMinutes === input.startMinutes) {
    return { ok: false, error: 'The booking is already at that date and time.' }
  }

  // Take bays on the NEW date under the same lock a checkout uses, excluding this
  // booking so its own hold doesn't block it — which matters when only the time
  // changes and the old and new windows overlap.
  const assignment = await withBayLock(input.dateStr, async (tx) => {
    const a = await availability.assignBays(
      input.dateStr,
      input.startMinutes,
      endMinutes,
      booking.baysNeeded,
      booking.id,
    )
    if (!a) return null
    await tx.bookingResource.deleteMany({ where: { bookingId: id } })
    await tx.bookingResource.createMany({
      data: a.resourceIds.map((resourceId) => ({ bookingId: id, resourceId })),
    })
    return a
  })
  if (!assignment) {
    return {
      ok: false,
      error: `No ${booking.baysNeeded} bays are free then. Nothing was moved — the booking still holds ${previousDateStr}.`,
    }
  }

  const contested = assignment.usedShared && !assignment.uncontested
  const warnings: string[] = []
  if (contested) {
    warnings.push('The new slot uses shared bays, so it needs checking against Trackman.')
  }
  // Staff can place an event outside selling hours on purpose — a private party on
  // a day we don't sell online is a real thing. Say so rather than refuse.
  const ctx = await hoursContext(input.dateStr)
  if (!ctx.party) {
    warnings.push('We do not normally host events that day — placed anyway.')
  } else if (!isSellable(ctx, input.startMinutes, endMinutes)) {
    warnings.push('That window is outside party hours or inside a closure — placed anyway.')
  }

  const updated = await prisma.booking.update({
    where: { id },
    data: {
      date: dateOnly(input.dateStr),
      startMinutes: input.startMinutes,
      endMinutes,
      // Only ever raised here. Clearing it would silently discard a review flag
      // set for another reason (a refund, an amount mismatch) that nobody has
      // acted on; staff clear it with the Confirm button.
      needsReview: booking.needsReview || contested,
      rescheduledAt: new Date(),
      rescheduledFromDate: booking.date,
      // These are "sent once" stamps tied to the OLD date. Left set, a booking
      // moved further out would never get its week-out or day-before reminder,
      // and one moved past an already-sent thank-you would never get another.
      reminder7SentAt: null,
      reminder1SentAt: null,
      balanceReminderSentAt: null,
      thankYouSentAt: null,
    },
    include: { package: true },
  })

  // What the same selections would cost on the new date. Reported, never applied.
  let priceOnNewDate: number | null = null
  let priceDelta: number | null = null
  if (booking.packageId) {
    try {
      const quote = await computeQuote({
        partySize: booking.partySize,
        fnbGuests: booking.fnbGuests,
        packageId: booking.packageId,
        fnbPackageId: booking.fnbPackageId,
        addOns: booking.addOns.map((a) => ({ addOnId: a.addOnId, quantity: a.quantity })),
        dateStr: input.dateStr,
        startMinutes: input.startMinutes,
      })
      priceOnNewDate = quote.total
      priceDelta = quote.total - booking.total
    } catch (e) {
      // The reprice is a nicety; failing it must not undo a move that succeeded.
      console.error('reschedule reprice failed', e)
    }
  }

  const links = guestLinks(id)
  let guestNotified = false
  if (input.notifyGuest !== false && updated.customerEmail) {
    const data = confirmationData(updated)
    const email = buildRescheduledEmail({
      ...data,
      previousDateStr,
      manageUrl: links.manageUrl,
      balanceUrl: links.balanceUrl,
    })
    const sent = await sendEmail({
      to: updated.customerEmail,
      subject: email.subject,
      html: email.html,
      text: email.text,
      // Stamp the revision so this invite supersedes the one they already accepted.
      icsContent: buildIcs(data, updated.rescheduledAt ?? new Date()),
    })
    guestNotified = sent.ok
  }

  await notifyStaff({
    title: `Rescheduled — ${updated.reference}`,
    lines: [
      `${updated.customerName ?? 'Guest'} · ${updated.partySize} golfers · ${updated.baysNeeded} bays.`,
      `${previousDateStr} → ${input.dateStr}, ${minutesToLabel(input.startMinutes)}–${minutesToLabel(endMinutes)}.`,
      priceDelta === null
        ? 'The price on the new date could not be recalculated — check it by hand.'
        : priceDelta === 0
          ? `Prices the same on the new date (${formatCents(updated.total)}). Nothing to adjust.`
          : `The new date prices at ${formatCents(priceOnNewDate ?? 0)} — ${
              priceDelta > 0 ? `${formatCents(priceDelta)} MORE` : `${formatCents(-priceDelta)} LESS`
            } than the ${formatCents(updated.total)} on this booking. Nothing was charged or credited; adjust it if you want to.`,
      guestNotified ? 'The guest has been emailed a new calendar invite.' : 'The guest was NOT emailed.',
      ...warnings,
    ],
    adminPath: `/admin/bookings/${id}`,
    urgent: contested,
  })

  return {
    ok: true,
    previousDateStr,
    dateStr: input.dateStr,
    startMinutes: input.startMinutes,
    endMinutes,
    needsReview: updated.needsReview,
    priceOnNewDate,
    priceDelta,
    warnings,
    guestNotified,
  }
}

/**
 * Post-booking upsell: add a FLAT or PER_PERSON add-on to a CONFIRMED booking.
 * The line (plus service charge + tax) is added to the balance due at the event.
 * PER_30_MIN is excluded post-booking (it would change the reserved window).
 */
export async function addAddOnToConfirmed(bookingId: string, addOnId: string, quantity = 1) {
  const [booking, addOn, setting] = await Promise.all([
    prisma.booking.findUniqueOrThrow({ where: { id: bookingId } }),
    prisma.addOn.findUniqueOrThrow({ where: { id: addOnId } }),
    prisma.setting.findUniqueOrThrow({ where: { id: 1 } }),
  ])
  if (!depositSecured(booking)) throw new BookingIncompleteError('Booking is not confirmed')
  if (!addOn.active || addOn.unit === 'PER_30_MIN') {
    throw new BookingIncompleteError('This extra can’t be added online — give us a call!')
  }

  const qty = Math.max(1, Math.min(50, quantity))
  const line = addOnLineTotal(addOn.unit, addOn.price, booking.partySize, qty)
  const sc = addOn.serviceCharge ? applyPercent(line, setting.serviceChargePct) : 0
  const tax = Math.round((line * setting.taxPct) / 100)
  const delta = line + sc + tax

  await prisma.$transaction(async (tx) => {
    const existing = await tx.bookingAddOn.findUnique({
      where: { bookingId_addOnId: { bookingId, addOnId } },
    })
    if (existing) {
      await tx.bookingAddOn.update({
        where: { id: existing.id },
        data: { quantity: existing.quantity + qty, lineTotal: existing.lineTotal + line },
      })
    } else {
      await tx.bookingAddOn.create({
        data: { bookingId, addOnId, quantity: qty, unitPrice: addOn.price, lineTotal: line },
      })
    }
    await tx.booking.update({
      where: { id: bookingId },
      data: {
        addOnsTotal: { increment: line },
        serviceCharge: { increment: sc },
        taxAmount: { increment: tax },
        total: { increment: delta },
        balanceDue: { increment: delta },
        balancePaid: false, // new charges reopen the balance
      },
    })
  })

  return { added: addOn.name, delta }
}

/**
 * A booking whose deposit is in: confirmed, or paid and waiting on a staff bay
 * check. Both are real parties, so both can add food and extras afterwards.
 */
export function depositSecured(b: { status: string; depositPaid: boolean }) {
  return b.status === 'CONFIRMED' || (b.status === 'PENDING' && b.depositPaid)
}

/**
 * Food after the deposit. The booking flow no longer asks about food before
 * payment (most families who picked a time quit on the screens between the time
 * and the deposit), so the food package is chosen here, after the party is
 * reserved. The difference it makes to the price (food, its service charge and
 * tax, worked out by the same quote the checkout uses) lands on the balance due
 * at the event; nothing is charged now. Online only while the kitchen still has
 * its notice window; inside it, a call.
 */
export async function addFoodToBooking(bookingId: string, fnbPackageId: string) {
  const [booking, fnb, setting] = await Promise.all([
    prisma.booking.findUniqueOrThrow({ where: { id: bookingId }, include: { addOns: true } }),
    prisma.fnbPackage.findUniqueOrThrow({ where: { id: fnbPackageId } }),
    prisma.setting.findUniqueOrThrow({ where: { id: 1 } }),
  ])
  if (!depositSecured(booking)) throw new BookingIncompleteError('Booking is not confirmed')
  if (!fnb.active) throw new BookingIncompleteError('That food package isn’t available — give us a call!')
  if (!booking.packageId) throw new BookingIncompleteError('Give us a call and we’ll add food for you.')
  if (booking.fnbPackageId) {
    throw new BookingIncompleteError('Your party already has food. To change it, give us a call.')
  }
  const dateStr = dateStrOf(booking.date)
  if (dateStr < addDays(todayStr(), setting.leadTimeDaysOnline)) {
    throw new BookingIncompleteError(
      `Your party is less than ${setting.leadTimeDaysOnline} days away, so food is added by phone. Give us a call!`,
    )
  }

  const base = {
    partySize: booking.partySize,
    fnbGuests: booking.fnbGuests,
    packageId: booking.packageId,
    addOns: booking.addOns.map((a) => ({ addOnId: a.addOnId, quantity: a.quantity })),
    dateStr,
    startMinutes: booking.startMinutes,
  }
  const [without, withFood] = await Promise.all([
    computeQuote({ ...base, fnbPackageId: null }),
    computeQuote({ ...base, fnbPackageId }),
  ])
  const fnbDelta = withFood.fnbTotal - without.fnbTotal
  const scDelta = withFood.serviceCharge - without.serviceCharge
  const taxDelta = withFood.taxAmount - without.taxAmount
  const delta = withFood.total - without.total

  const updated = await prisma.booking.update({
    where: { id: bookingId, fnbPackageId: null }, // a double tap adds food once
    data: {
      fnbPackageId,
      fnbTotal: { increment: fnbDelta },
      serviceCharge: { increment: scDelta },
      taxAmount: { increment: taxDelta },
      total: { increment: delta },
      balanceDue: { increment: delta },
      balancePaid: false, // new charges reopen the balance
    },
  })

  await notifyStaff({
    title: `Food added — ${updated.reference}`,
    lines: [
      `${updated.customerName ?? 'Guest'} added ${fnb.name} for ${updated.partySize + updated.fnbGuests} guests.`,
      `${formatCents(delta)} added to the balance due at the event (${formatDateLong(dateStr)}).`,
    ],
    adminPath: `/admin/bookings/${bookingId}`,
  }).catch((e) => console.error('food-added staff note failed', e))

  return { added: fnb.name, delta }
}

/** Staff action: confirm a deposit-paid booking that was held for review. */
export async function approveBooking(id: string) {
  const booking = await prisma.booking.findUniqueOrThrow({ where: { id } })
  if (booking.status === 'CONFIRMED') return booking
  if (booking.status === 'CANCELLED') {
    throw new BookingIncompleteError('This booking was cancelled — it can’t be approved.')
  }
  // The deposit may be in Stripe without the booking knowing — the webhook
  // parks a payment it is unsure of and tells staff to "approve or refund". That
  // approve used to dead-end right here on "Deposit not yet paid", leaving staff
  // no way to put a paid guest on the books. Look the money up in Stripe itself:
  // a succeeded deposit raised for THIS booking is proof enough for a human
  // approving it by hand.
  let paidIntentId: string | undefined
  if (!booking.depositPaid) {
    paidIntentId = await findPaidDepositIntent(booking.id)
    if (!paidIntentId) throw new BookingIncompleteError('Deposit not yet paid')
  }

  // The queue exists because a conflict was suspected — never approve on stale
  // bay data. Re-assign under the date lock; if the slot is truly gone, tell
  // the admin instead of silently double-booking.
  const dateStr = dateStrOf(booking.date)
  await withBayLock(dateStr, async (tx) => {
    const assignment = await availability.assignBays(
      dateStr,
      booking.startMinutes,
      booking.endMinutes,
      booking.baysNeeded,
      booking.id,
    )
    if (!assignment) {
      throw new BookingConflictError(
        'Those bays are no longer available in this system — re-slot the event with the guest before approving.',
      )
    }
    await tx.bookingResource.deleteMany({ where: { bookingId: id } })
    await tx.bookingResource.createMany({
      data: assignment.resourceIds.map((resourceId) => ({ bookingId: id, resourceId })),
    })
  })
  return finalizeConfirmed(id, paidIntentId)
}

/** The largest succeeded deposit Stripe holds for this booking, if any. */
async function findPaidDepositIntent(bookingId: string): Promise<string | undefined> {
  const stripe = getStripe()
  if (!stripe) return undefined
  const found = await stripe.paymentIntents.search({
    query: `metadata['bookingId']:'${bookingId.replace(/[^a-z0-9]/gi, '')}' AND status:'succeeded'`,
    limit: 20,
  })
  const deposits = found.data
    .filter((pi) => pi.metadata?.kind !== 'balance' && pi.metadata?.bookingId === bookingId)
    .sort((a, b) => b.amount_received - a.amount_received)
  return deposits[0]?.id
}


// ---------------------------------------------------------------------------
// Revenue-automation cron jobs (multiplexed from /api/cron/recovery)
// ---------------------------------------------------------------------------

/**
 * A paid booking stuck in the review queue is a customer waiting on their
 * confirmation. Re-alert staff every ~4h (first nudge after 2h), with the
 * one-tap approve link, escalating as the event approaches.
 */
export async function escalateStaleReviews() {
  const now = Date.now()
  const stale = await prisma.booking.findMany({
    where: {
      status: 'PENDING',
      depositPaid: true,
      needsReview: true,
      OR: [
        { reviewNotifiedAt: null, paidAt: { lt: new Date(now - 2 * 3_600_000) } },
        { reviewNotifiedAt: { lt: new Date(now - 4 * 3_600_000) } },
      ],
    },
    include: { resources: { include: { resource: true } } },
    take: 50,
  })
  for (const b of stale) {
    const hoursWaiting = b.paidAt ? Math.round((now - b.paidAt.getTime()) / 3_600_000) : 0
    const approval = signApproval(b.id)
    await notifyStaff({
      title: `STILL awaiting review (${hoursWaiting}h) — ${b.reference}`,
      lines: [
        `${b.customerName ?? 'Guest'} paid ${formatCents(b.depositAmount)} and is waiting on confirmation.`,
        `${dateStrOf(b.date)}, ${minutesToLabel(b.startMinutes)}–${minutesToLabel(b.endMinutes)} · ${b.partySize} guests`,
        `Bays held: ${b.resources.map((r) => r.resource.name).join(', ') || 'none'}`,
      ],
      adminPath: `/admin/bookings/${b.id}`,
      urgent: true,
      actionUrl: `${appUrl()}/api/staff/approve?bid=${b.id}&exp=${approval.exp}&sig=${approval.sig}`,
      actionLabel: 'Approve booking',
    })
    await prisma.booking.update({ where: { id: b.id }, data: { reviewNotifiedAt: new Date() } })
  }
  return { reviewEscalations: stale.length }
}

/** T-3 "settle your balance, skip the line" email — once per booking. */
export async function sendBalanceReminders() {
  const today = todayVenueMidnight()
  const in3 = new Date(today.getTime() + 3 * 86_400_000)
  const due = await prisma.booking.findMany({
    where: {
      status: 'CONFIRMED',
      balancePaid: false,
      balanceDue: { gt: 0 },
      customerEmail: { not: null },
      balanceReminderSentAt: null,
      date: { gt: today, lte: in3 },
    },
    take: 100,
  })
  for (const b of due) {
    const email = buildBalanceDueEmail({
      customerName: b.customerName ?? 'there',
      reference: b.reference,
      dateStr: dateStrOf(b.date),
      balanceDue: b.balanceDue,
      balanceUrl: `${appUrl()}/balance/${b.id}`,
    })
    await sendEmail({ to: b.customerEmail!, subject: email.subject, html: email.html, text: email.text })
    await prisma.booking.update({ where: { id: b.id }, data: { balanceReminderSentAt: new Date() } })
  }
  return { balanceReminders: due.length }
}

/**
 * Morning staff digest: today's events with times, bays, and who still owes —
 * the run sheet, delivered. Sent once per venue day (first cron run after 6am).
 */
export async function sendMorningDigest() {
  const todayStrVal = dateStrOf(todayVenueMidnight())
  const setting = await prisma.setting.findUniqueOrThrow({ where: { id: 1 } })
  if (setting.dayDigestSentFor === todayStrVal) return { digestSent: 0 }
  // Only send from ~6am venue time so the digest lands in the morning.
  const hourChicago = parseInt(
    new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', hour: 'numeric', hour12: false }).format(new Date()),
    10,
  )
  if (hourChicago < 6) return { digestSent: 0 }

  const events = await prisma.booking.findMany({
    where: {
      date: todayVenueMidnight(),
      OR: [{ status: 'CONFIRMED' }, { status: 'PENDING', depositPaid: true }],
    },
    include: { resources: { include: { resource: true } } },
    orderBy: { startMinutes: 'asc' },
  })
  await prisma.setting.update({ where: { id: 1 }, data: { dayDigestSentFor: todayStrVal } })
  if (events.length === 0) return { digestSent: 0 }

  await notifyStaff({
    title: `Today at the Dome — ${events.length} event${events.length === 1 ? '' : 's'}`,
    lines: events.map((b) => {
      const bays = b.resources.map((r) => r.resource.name).join(', ') || 'no bays'
      const money = b.balancePaid ? 'paid in full' : `owes ${formatCents(b.balanceDue)}`
      const review = b.status === 'PENDING' ? ' ⚠ NEEDS REVIEW' : ''
      return `${minutesToLabel(b.startMinutes)}–${minutesToLabel(b.endMinutes)} · ${b.customerName ?? 'Guest'} (${b.partySize}) · ${bays} · ${money}${review}`
    }),
    adminPath: `/admin/day`,
  })
  return { digestSent: 1 }
}

/**
 * Post-event: auto-complete past confirmed events, thank the host (with a
 * review ask + rebook CTA), and flag any event that left with money owing.
 */
export async function completePastEvents() {
  const today = todayVenueMidnight()
  const past = await prisma.booking.findMany({
    where: { status: 'CONFIRMED', date: { lt: today } },
    take: 100,
  })
  for (const b of past) {
    await prisma.booking.update({ where: { id: b.id }, data: { status: 'COMPLETED' } })
    if (b.balanceDue > 0 && !b.balancePaid) {
      await notifyStaff({
        title: `Event ended with balance unpaid — ${b.reference}`,
        lines: [
          `${b.customerName ?? 'Guest'}'s event on ${dateStrOf(b.date)} shows ${formatCents(b.balanceDue)} still owing.`,
          'If it was settled at the venue, mark it paid on the booking; otherwise follow up now.',
        ],
        adminPath: `/admin/bookings/${b.id}`,
        urgent: true,
      })
    }
  }
  const thanked = await sendDayAfterThankYous()
  return { completed: past.length, thanked }
}

/**
 * The day after each party, thank the host and ask for an honest Google review.
 * Every family that held a booking gets the same email: no reward, no screening
 * on how it went, and no longer skipped when a balance shows owing (it is often
 * settled at the venue and not marked). Sent from 10am venue time, not at
 * midnight when the event rolls over. Looks back two days so a missed run still
 * catches up, never further, so old events don't suddenly get one.
 */
export async function sendDayAfterThankYous() {
  const hour = Number(
    new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', hour: 'numeric', hour12: false }).format(new Date()),
  )
  if (hour < 10 || hour >= 20) return 0
  const today = todayVenueMidnight()
  const twoDaysAgo = new Date(today.getTime() - 2 * 86_400_000)
  const due = await prisma.booking.findMany({
    where: {
      status: 'COMPLETED',
      thankYouSentAt: null,
      customerEmail: { not: null },
      date: { gte: twoDaysAgo, lt: today },
    },
    take: 100,
  })
  if (!due.length) return 0
  const setting = await prisma.setting.findUniqueOrThrow({ where: { id: 1 } })
  const link = reviewLink(setting)
  let sent = 0
  for (const b of due) {
    const email = buildThankYouEmail({
      customerName: b.customerName ?? 'there',
      reference: b.reference,
      reviewUrl: link,
      bookUrl: `${appUrl()}/book`,
    })
    // Mark first so a send that throws is never retried into a duplicate.
    await prisma.booking.update({ where: { id: b.id }, data: { thankYouSentAt: new Date() } })
    await sendEmail({ to: b.customerEmail as string, subject: email.subject, html: email.html, text: email.text })
    sent++
  }
  return sent
}
