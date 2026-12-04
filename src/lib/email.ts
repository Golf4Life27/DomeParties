import nodemailer from 'nodemailer'
import { prisma } from '@/lib/db'
import { formatCents } from '@/lib/money'
import { minutesToLabel } from '@/lib/time'

type EmailInput = {
  /** One address, or several — staff alerts go to the whole events team. */
  to: string | string[]
  subject: string
  html: string
  text: string
  icsContent?: string
}

/**
 * Where a guest's reply should land.
 *
 * Guest emails go out from the dome's Gmail account, and several of them invite
 * a reply ("Reply to this email with any questions"). Nobody watches that inbox,
 * so replies to the follow-ups sat unread. Every guest-facing email now carries a
 * Reply-To of the events team list (staffNotifyEmail, the same people who get the
 * staff alerts), so hitting Reply reaches a person.
 *
 * Staff alerts themselves keep no Reply-To: they are addressed to the team, and
 * a reply there should go wherever the sender's mail client sends it.
 * Returns undefined when no team list is set, which leaves sending unchanged.
 */
async function guestReplyTo(to: string | string[]): Promise<string[] | undefined> {
  try {
    const setting = await prisma.setting.findUnique({ where: { id: 1 } })
    const team = splitRecipients(setting?.staffNotifyEmail)
    if (team.length === 0) return undefined
    const recipients = Array.isArray(to) ? to : splitRecipients(to)
    const teamLower = team.map((e) => e.toLowerCase())
    const toGuest = recipients.some((r) => !teamLower.includes(r.toLowerCase()))
    return toGuest ? team : undefined
  } catch (e) {
    // A settings lookup must never stop a guest email from going out.
    console.error('[email] could not read the team list for Reply-To', e)
    return undefined
  }
}

/**
 * Split a stored recipient list ("alex@…, billy@…") into individual addresses.
 *
 * staffNotifyEmail is a single text field, so multiple recipients live in it as a
 * comma- (or semicolon-) separated list. Deliberately does NOT drop entries that
 * look invalid: the settings validator needs to see them so it can name the bad
 * one back to whoever typed it, rather than silently sending to fewer people
 * than they think.
 */
export function splitRecipients(value: string | null | undefined): string[] {
  if (!value) return []
  const out: string[] = []
  for (const part of value.split(/[,;]+/)) {
    const trimmed = part.trim()
    // Case-insensitive dedupe — addresses are not case-sensitive in practice,
    // and sending the same alert twice is worse than a cosmetic mismatch.
    if (trimmed && !out.some((e) => e.toLowerCase() === trimmed.toLowerCase())) {
      out.push(trimmed)
    }
  }
  return out
}

/**
 * Send an email. Provider precedence:
 *   1. Gmail SMTP  — when GMAIL_USER + GMAIL_APP_PASSWORD are set (no-DNS bridge
 *      while a domain is being verified; sends from the Gmail address).
 *   2. Resend      — when RESEND_API_KEY is set (branded domain sending).
 *   3. Console     — dev fallback so the flow is testable with no config.
 * Removing the Gmail vars instantly reverts to Resend — no code change.
 */
export async function sendEmail(input: EmailInput): Promise<{ ok: boolean; mode: string }> {
  const apiKey = process.env.RESEND_API_KEY
  const gmailUser = process.env.GMAIL_USER
  const gmailPass = process.env.GMAIL_APP_PASSWORD
  const from =
    process.env.EMAIL_FROM ||
    (gmailUser ? `Whitetail Ridge Golf Dome <${gmailUser}>` : 'Whitetail Ridge Golf Dome <events@example.com>')
  const replyTo = await guestReplyTo(input.to)

  // --- Gmail SMTP bridge ---
  if (gmailUser && gmailPass) {
    // Gmail only sends "from" the authenticated account — honor a display name
    // but force the address to the Gmail account so it isn't silently rewritten.
    const nameMatch = /^(.*?)\s*<.*>$/.exec(from)
    const gmailFrom = nameMatch ? `${nameMatch[1].trim()} <${gmailUser}>` : gmailUser
    try {
      const transporter = nodemailer.createTransport({
        service: 'gmail',
        auth: { user: gmailUser, pass: gmailPass.replace(/\s+/g, '') }, // app passwords are shown with spaces
      })
      await transporter.sendMail({
        from: gmailFrom,
        to: input.to,
        replyTo,
        subject: input.subject,
        text: input.text,
        html: input.html,
        icalEvent: input.icsContent
          ? { filename: 'whitetail-ridge-event.ics', content: input.icsContent }
          : undefined,
      })
      return { ok: true, mode: 'gmail' }
    } catch (e) {
      console.error(`[email] Gmail SMTP send FAILED to=${input.to} subject="${input.subject}":`, e)
      return { ok: false, mode: 'gmail' }
    }
  }

  if (!apiKey) {
    console.log('\n========== [DEV EMAIL] ==========')
    console.log('From:', from)
    console.log('To:', input.to)
    if (replyTo) console.log('Reply-To:', replyTo.join(', '))
    console.log('Subject:', input.subject)
    console.log('---- text ----')
    console.log(input.text)
    if (input.icsContent) console.log('---- (calendar .ics attached) ----')
    console.log('=================================\n')
    return { ok: true, mode: 'console' }
  }

  const attachments = input.icsContent
    ? [
        {
          filename: 'whitetail-ridge-event.ics',
          content: Buffer.from(input.icsContent).toString('base64'),
        },
      ]
    : undefined

  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from,
      to: input.to,
      reply_to: replyTo,
      subject: input.subject,
      html: input.html,
      text: input.text,
      attachments,
    }),
  })
  if (!res.ok) {
    const body = await res.text().catch(() => '(no body)')
    console.error(`[email] Resend send FAILED (${res.status}) to=${input.to} subject="${input.subject}": ${body}`)
  }
  return { ok: res.ok, mode: 'resend' }
}

type ConfirmationData = {
  reference: string
  customerName: string
  dateStr: string
  startMinutes: number
  endMinutes: number
  partySize: number
  fnbGuests?: number
  packageName: string
  total: number
  depositAmount: number
  balanceDue: number
}

/** "20 golfers + 7 food & drink guests" — or just "20 guests" when none extra. */
function guestSummary(partySize: number, fnbGuests?: number): string {
  const fnb = fnbGuests ?? 0
  if (fnb <= 0) return `${partySize} guests`
  return `${partySize} golfer${partySize === 1 ? '' : 's'} + ${fnb} food & drink guest${fnb === 1 ? '' : 's'}`
}

/**
 * Build an RFC5545 calendar invite for the event.
 *
 * The UID is derived from the booking reference on purpose: a later invite for the
 * same booking (after a reschedule) then REPLACES the entry in the guest's
 * calendar instead of sitting next to the old one. For a client to accept that
 * replacement it needs two things this used to omit — DTSTAMP, which the spec
 * requires and whose absence gets the whole invite rejected by strict clients, and
 * a SEQUENCE higher than the one it already has. `revisedAt` supplies the latter:
 * pass the time of the change and the sequence rises monotonically.
 *
 * Honest limits: there is no METHOD:REQUEST here (that needs well-formed ORGANIZER
 * and ATTENDEE lines, and a malformed REQUEST is worse than none), so some clients
 * treat this as a new file to import rather than an update. The new date is always
 * stated in the email text, which is the channel that always works.
 */
export function buildIcs(data: ConfirmationData, revisedAt?: Date): string {
  const [y, m, d] = data.dateStr.split('-').map(Number)
  const pad = (n: number) => n.toString().padStart(2, '0')
  const toStamp = (mins: number) =>
    `${y}${pad(m)}${pad(d)}T${pad(Math.floor(mins / 60))}${pad(mins % 60)}00`
  const utcStamp = (at: Date) => `${at.toISOString().replace(/[-:]/g, '').slice(0, 15)}Z`
  const now = revisedAt ?? new Date()
  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Whitetail Ridge Golf Dome//Booking//EN',
    'BEGIN:VEVENT',
    `UID:${data.reference}@whitetailridgedome.com`,
    `DTSTAMP:${utcStamp(now)}`,
    // Seconds since epoch: always increases, so each revision supersedes the last.
    `SEQUENCE:${revisedAt ? Math.floor(revisedAt.getTime() / 1000) : 0}`,
    `SUMMARY:Your event at Whitetail Ridge Golf Dome (${data.reference})`,
    `DTSTART:${toStamp(data.startMinutes)}`,
    `DTEND:${toStamp(data.endMinutes)}`,
    'LOCATION:Whitetail Ridge Golf Dome, Oswego, IL',
    `DESCRIPTION:${data.packageName} for ${data.partySize} guests. Balance due: ${formatCents(data.balanceDue)}.`,
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n')
}

export function buildConfirmationEmail(data: ConfirmationData & { manageUrl?: string; inviteUrl?: string }) {
  const timeRange = `${minutesToLabel(data.startMinutes)} – ${minutesToLabel(data.endMinutes)}`
  const extras = data.manageUrl
    ? `

Make it even better:
• Add food, drinks & extras: ${data.manageUrl}
• Invite your guests with one link: ${data.inviteUrl}`
    : ''
  const text = `You're booked! 🎉

Reference: ${data.reference}
Guest: ${data.customerName}
Date: ${data.dateStr}
Time: ${timeRange}
Guests: ${guestSummary(data.partySize, data.fnbGuests)}
Package: ${data.packageName}

Total: ${formatCents(data.total)}
Deposit paid: ${formatCents(data.depositAmount)}
Balance due: ${formatCents(data.balanceDue)}${extras}

We can't wait to host you at Whitetail Ridge Golf Dome in Oswego, IL!
Questions? Just reply to this email.`

  const html = `<div style="font-family:system-ui,Arial,sans-serif;max-width:560px;margin:auto">
  <h1 style="color:#0e1740">You're booked! 🎉</h1>
  <p>Hi ${data.customerName}, your event at <strong>Whitetail Ridge Golf Dome</strong> is confirmed.</p>
  <table style="width:100%;border-collapse:collapse">
    <tr><td style="padding:6px 0;color:#666">Reference</td><td style="text-align:right"><strong>${data.reference}</strong></td></tr>
    <tr><td style="padding:6px 0;color:#666">Date</td><td style="text-align:right">${data.dateStr}</td></tr>
    <tr><td style="padding:6px 0;color:#666">Time</td><td style="text-align:right">${timeRange}</td></tr>
    <tr><td style="padding:6px 0;color:#666">Guests</td><td style="text-align:right">${guestSummary(data.partySize, data.fnbGuests)}</td></tr>
    <tr><td style="padding:6px 0;color:#666">Package</td><td style="text-align:right">${data.packageName}</td></tr>
  </table>
  <hr/>
  <table style="width:100%;border-collapse:collapse">
    <tr><td style="padding:6px 0">Total</td><td style="text-align:right">${formatCents(data.total)}</td></tr>
    <tr><td style="padding:6px 0;color:#0e1740">Deposit paid</td><td style="text-align:right;color:#0e1740"><strong>${formatCents(data.depositAmount)}</strong></td></tr>
    <tr><td style="padding:6px 0">Balance due (at event)</td><td style="text-align:right">${formatCents(data.balanceDue)}</td></tr>
  </table>
  ${
    data.manageUrl
      ? `<div style="margin-top:20px;padding:16px;background:#f5fbdd;border-radius:12px">
    <strong style="color:#0e1740">Make it even better 🎈</strong>
    <ul style="margin:8px 0 0">
      <li><a href="${data.manageUrl}">Add food, drinks &amp; extras →</a></li>
      <li><a href="${data.inviteUrl}">Invite your guests with one link →</a></li>
    </ul>
  </div>`
      : ''
  }
  <p style="margin-top:24px">We can't wait to host you! 🏌️ Questions? Just reply to this email.</p>
</div>`

  return { subject: `You're booked! ${data.reference} — Whitetail Ridge Golf Dome`, html, text }
}

/** Instant auto-response to a new inquiry (speed-to-lead). */
export function buildLeadAutoResponse(data: { name: string; eventType: string }) {
  const subject = `We got your event request! — Whitetail Ridge Golf Dome`
  const text = `Hi ${data.name},

Thanks for your interest in hosting your ${data.eventType.toLowerCase()} event at
Whitetail Ridge Golf Dome! 🏌️

We've received your request and a member of our events team will reach out shortly
with a custom proposal. We typically respond within one business day.

In the meantime, reply to this email with any questions.

— The Whitetail Ridge Golf Dome events team
Oswego, IL`

  const html = `<div style="font-family:system-ui,Arial,sans-serif;max-width:560px;margin:auto">
  <h1 style="color:#0e1740">We got your request! 🎉</h1>
  <p>Hi ${data.name}, thanks for your interest in hosting your
  <strong>${data.eventType.toLowerCase()}</strong> event at Whitetail Ridge Golf Dome.</p>
  <p>A member of our events team will reach out shortly with a custom proposal — we
  typically respond within one business day.</p>
  <p>Questions in the meantime? Just reply to this email.</p>
  <p style="color:#666">— The Whitetail Ridge Golf Dome events team · Oswego, IL</p>
</div>`
  return { subject, html, text }
}

/** Pre-event reminder: T-7 sells extras + balance; T-1 is logistics. */
export function buildReminderEmail(
  data: ConfirmationData & { manageUrl: string; balanceUrl: string; inviteUrl: string },
  kind: 'week' | 'day',
) {
  const timeRange = `${minutesToLabel(data.startMinutes)} – ${minutesToLabel(data.endMinutes)}`
  if (kind === 'week') {
    const subject = `One week to party! 🎉 (${data.reference})`
    const text = `Hi ${data.customerName},

Your event at Whitetail Ridge Golf Dome is one week out — ${data.dateStr}, ${timeRange}.

Make it even better before you arrive:
• Add food, drinks & extras: ${data.manageUrl}
• Invite your guests with one link: ${data.inviteUrl}
${data.balanceDue > 0 ? `• Skip the line — pay your ${formatCents(data.balanceDue)} balance ahead: ${data.balanceUrl}\n` : ''}
See you soon! 🏌️
— Whitetail Ridge Golf Dome, Oswego, IL`
    const html = `<div style="font-family:system-ui,Arial,sans-serif;max-width:560px;margin:auto">
  <h1 style="color:#0e1740">One week to party! 🎉</h1>
  <p>Hi ${data.customerName}, your event is <strong>${data.dateStr}, ${timeRange}</strong>.</p>
  <p>Make it even better before you arrive:</p>
  <ul>
    <li><a href="${data.manageUrl}">Add food, drinks &amp; extras →</a></li>
    <li><a href="${data.inviteUrl}">Invite your guests with one link →</a></li>
    ${data.balanceDue > 0 ? `<li><a href="${data.balanceUrl}">Skip the line — pay your ${formatCents(data.balanceDue)} balance ahead →</a></li>` : ''}
  </ul>
  <p style="color:#666">Reference ${data.reference} · Whitetail Ridge Golf Dome, Oswego, IL</p>
</div>`
    return { subject, html, text }
  }
  const subject = `Tomorrow's the day! 🏌️ (${data.reference})`
  const text = `Hi ${data.customerName},

Quick reminder — your event at Whitetail Ridge Golf Dome is tomorrow:
${data.dateStr}, ${timeRange} · ${data.partySize} guests · ${data.packageName}

${data.balanceDue > 0 ? `Balance due: ${formatCents(data.balanceDue)} — pay ahead and skip the line: ${data.balanceUrl}\n\n` : ''}We can't wait to see you!
— Whitetail Ridge Golf Dome · 3360 Station Dr, Oswego, IL`
  const html = `<div style="font-family:system-ui,Arial,sans-serif;max-width:560px;margin:auto">
  <h1 style="color:#0e1740">Tomorrow's the day! 🏌️</h1>
  <p>Hi ${data.customerName}, your event is <strong>tomorrow — ${data.dateStr}, ${timeRange}</strong>
  (${data.partySize} guests, ${data.packageName}).</p>
  ${data.balanceDue > 0 ? `<p><a href="${data.balanceUrl}" style="background:#c8ff2e;color:#0e1740;padding:12px 24px;border-radius:999px;text-decoration:none;font-weight:bold">Pay your ${formatCents(data.balanceDue)} balance ahead →</a></p>` : ''}
  <p style="color:#666">3360 Station Dr, Oswego, IL · Reference ${data.reference}</p>
</div>`
  return { subject, html, text }
}

/**
 * "We've moved your event" — sent when staff reschedule a booking.
 *
 * Leads with the new date and states the old one, because a guest who did not
 * request the move needs to see immediately that we know what we changed. Ships
 * with a fresh .ics: the invite they already accepted now points at the wrong
 * day, and a calendar entry nobody corrects is how people miss their own party.
 */
export function buildRescheduledEmail(
  data: ConfirmationData & { previousDateStr: string; manageUrl: string; balanceUrl: string },
) {
  const timeRange = `${minutesToLabel(data.startMinutes)} – ${minutesToLabel(data.endMinutes)}`
  const subject = `Your event has moved to ${data.dateStr} (${data.reference})`
  const balanceLine =
    data.balanceDue > 0
      ? `\nYour remaining balance is unchanged at ${formatCents(data.balanceDue)}: ${data.balanceUrl}\n`
      : ''
  const text = `Hi ${data.customerName},

Your event at Whitetail Ridge Golf Dome has been rescheduled.

NEW date: ${data.dateStr}, ${timeRange}
(was ${data.previousDateStr})

Guests: ${guestSummary(data.partySize, data.fnbGuests)}
Package: ${data.packageName}
Reference: ${data.reference}

Everything you've already paid carries over — nothing to re-book and nothing
extra to pay because of the move.${balanceLine}
Your updated calendar invite is attached, and you can review the details here:
${data.manageUrl}

If this new time doesn't work, just reply to this email or call 331-999-3545
and we'll sort it out.

— Whitetail Ridge Golf Dome, Oswego, IL`

  const html = `<div style="font-family:system-ui,Arial,sans-serif;max-width:560px;margin:auto">
  <h1 style="color:#0e1740">Your event has moved 📅</h1>
  <p>Hi ${data.customerName}, your event at <strong>Whitetail Ridge Golf Dome</strong> has been rescheduled.</p>
  <div style="margin:20px 0;padding:16px;background:#f5fbdd;border-radius:12px">
    <div style="font-size:12px;color:#666">NEW DATE &amp; TIME</div>
    <div style="font-size:20px;font-weight:bold;color:#0e1740">${data.dateStr}</div>
    <div style="color:#0e1740">${timeRange}</div>
    <div style="margin-top:8px;font-size:13px;color:#666">was ${data.previousDateStr}</div>
  </div>
  <table style="width:100%;border-collapse:collapse">
    <tr><td style="padding:6px 0;color:#666">Guests</td><td style="text-align:right">${guestSummary(data.partySize, data.fnbGuests)}</td></tr>
    <tr><td style="padding:6px 0;color:#666">Package</td><td style="text-align:right">${data.packageName}</td></tr>
    <tr><td style="padding:6px 0;color:#666">Reference</td><td style="text-align:right"><strong>${data.reference}</strong></td></tr>
  </table>
  <p>Everything you've already paid carries over — nothing to re-book, and nothing extra
  to pay because of the move.</p>
  ${data.balanceDue > 0 ? `<p>Your remaining balance is unchanged at <strong>${formatCents(data.balanceDue)}</strong>. <a href="${data.balanceUrl}">Pay it ahead →</a></p>` : ''}
  <p>Your updated calendar invite is attached. <a href="${data.manageUrl}">Review your details →</a></p>
  <p style="color:#666;font-size:13px">If this new time doesn't work, reply to this email or
  call 331-999-3545 and we'll sort it out.</p>
</div>`
  return { subject, html, text }
}

/** Receipt for a paid event balance. */
export function buildBalanceReceiptEmail(data: ConfirmationData) {
  const subject = `Balance paid — you're all set! (${data.reference})`
  const text = `Hi ${data.customerName},

We've received your ${formatCents(data.balanceDue)} balance for ${data.dateStr}. You're fully
paid — just show up and have a great time! 🎉

Reference: ${data.reference}
— Whitetail Ridge Golf Dome, Oswego, IL`
  const html = `<div style="font-family:system-ui,Arial,sans-serif;max-width:560px;margin:auto">
  <h1 style="color:#0e1740">You're all set! 🎉</h1>
  <p>Hi ${data.customerName}, we've received your <strong>${formatCents(data.balanceDue)}</strong>
  balance for <strong>${data.dateStr}</strong>. Fully paid — just show up and have a great time.</p>
  <p style="color:#666">Reference ${data.reference} · Whitetail Ridge Golf Dome</p>
</div>`
  return { subject, html, text }
}

/**
 * Escape text before it goes into an HTML email body.
 *
 * Staff alerts carry customer-authored free text (a lead's message, their name,
 * the phone number they typed). None of it was escaped, so an ampersand in a
 * company name rendered as mojibake and a stray `<` swallowed the rest of the
 * line — and a public endpoint could put arbitrary markup into the inbox of
 * whoever reads these. Every interpolation below goes through here.
 */
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/** Internal staff notification with a link into the admin. */
export function buildStaffNotification(data: {
  title: string
  lines: string[]
  adminPath: string
  urgent?: boolean
  actionUrl?: string
  actionLabel?: string
  /**
   * Free text the customer wrote, in their own words. Kept out of `lines`
   * deliberately: a bullet list is for scannable facts, and a paragraph
   * crammed into an <li> is the part people skip. This renders as a quoted
   * block with newlines preserved.
   */
  note?: { label: string; body: string } | null
  /**
   * Tap-to-act links. These alerts are read on a phone, and speed-to-lead is
   * the whole point — replying should not require opening the admin first.
   */
  contact?: { email?: string | null; phone?: string | null } | null
}) {
  const appUrl = process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000'
  const url = `${appUrl}${data.adminPath}`
  const subject = `${data.urgent ? '🔴 ACTION NEEDED: ' : ''}${data.title}`
  const note = data.note?.body?.trim() ? data.note : null
  const email = data.contact?.email?.trim() || null
  const phoneRaw = data.contact?.phone?.trim() || null
  // The phone field is free text ("630-870-2136 x4", "(630) 870-2136"), and a
  // tap-to-call button that dials the WRONG number is worse than no button.
  // So: stop at the first letter (an extension marker), keep dial characters,
  // and only link when what's left is a dialable length. Anything we can't be
  // sure of stays plain text — it is still printed in the Contact line above.
  const phoneDial = (() => {
    if (!phoneRaw) return null
    const dial = phoneRaw.split(/[a-z#]/i)[0].replace(/[^\d+]/g, '')
    const digits = dial.replace(/\D/g, '')
    return digits.length >= 10 && digits.length <= 15 ? dial : null
  })()

  const text = `${data.title}

${data.lines.join('\n')}
${note ? `\n${note.label}:\n${note.body}\n` : ''}${
    email || phoneRaw ? `\nReply: ${[email, phoneRaw].filter(Boolean).join(' · ')}\n` : ''
  }${data.actionUrl ? `\n${data.actionLabel ?? 'One-tap action'}: ${data.actionUrl}\n` : ''}
Open in admin: ${url}`

  const noteHtml = note
    ? `<p style="margin:16px 0 4px;font-size:12px;font-weight:bold;text-transform:uppercase;letter-spacing:.04em;color:#6b7280">${escapeHtml(
        note.label,
      )}</p>
  <blockquote style="margin:0;padding:12px 16px;border-left:3px solid #0e1740;background:#f6f7f9;border-radius:0 8px 8px 0;white-space:pre-wrap;color:#111">${escapeHtml(
    note.body.trim(),
  )}</blockquote>`
    : ''

  const contactHtml =
    email || phoneDial
      ? `<p style="margin:16px 0 0">${[
          email
            ? `<a href="mailto:${escapeHtml(email)}" style="background:#0e1740;color:#fff;padding:10px 20px;border-radius:999px;text-decoration:none;font-weight:bold;display:inline-block;margin:0 8px 8px 0">Reply by email ✉</a>`
            : '',
          phoneDial
            ? `<a href="tel:${escapeHtml(phoneDial)}" style="background:#16a34a;color:#fff;padding:10px 20px;border-radius:999px;text-decoration:none;font-weight:bold;display:inline-block;margin:0 8px 8px 0">Call ${escapeHtml(
                phoneRaw ?? '',
              )} ☎</a>`
            : '',
        ].join('')}</p>`
      : ''

  const html = `<div style="font-family:system-ui,Arial,sans-serif;max-width:560px;margin:auto">
  <h2 style="color:${data.urgent ? '#b91c1c' : '#0e1740'}">${escapeHtml(subject)}</h2>
  <ul>${data.lines.map((l) => `<li>${escapeHtml(l)}</li>`).join('')}</ul>
  ${noteHtml}
  ${contactHtml}
  ${data.actionUrl ? `<p><a href="${escapeHtml(data.actionUrl)}" style="background:#16a34a;color:#fff;padding:12px 24px;border-radius:999px;text-decoration:none;font-weight:bold">${escapeHtml(data.actionLabel ?? 'One-tap action')} ✓</a></p>` : ''}
  <p><a href="${escapeHtml(url)}" style="background:#0e1740;color:#fff;padding:10px 20px;border-radius:999px;text-decoration:none;font-weight:bold">Open in admin →</a></p>
</div>`
  return { subject, html, text }
}

/** Deposit captured, but bays need a quick staff confirmation (shared inventory). */
export function buildDepositReceivedEmail(data: ConfirmationData) {
  const subject = `Deposit received — confirming your date (${data.reference})`
  const text = `Hi ${data.customerName},

We've received your ${formatCents(data.depositAmount)} deposit for ${data.dateStr} — thank you!

We're just double-checking bay availability and will send your final confirmation
shortly (usually within a couple of hours during business hours).

Reference: ${data.reference}
— Whitetail Ridge Golf Dome, Oswego, IL`
  const html = `<div style="font-family:system-ui,Arial,sans-serif;max-width:560px;margin:auto">
  <h1 style="color:#0e1740">Deposit received — almost there!</h1>
  <p>Hi ${data.customerName}, we've received your <strong>${formatCents(data.depositAmount)}</strong>
  deposit for <strong>${data.dateStr}</strong>. We're confirming bay availability and will send
  your final confirmation shortly.</p>
  <p style="color:#666">Reference: <strong>${data.reference}</strong><br/>— Whitetail Ridge Golf Dome</p>
</div>`
  return { subject, html, text }
}

/** "Saturday, December 5" — a party date short enough for a subject line. */
function shortDate(dateStr: string): string {
  const [y, m, d] = dateStr.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-US', {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    timeZone: 'UTC',
  })
}

/**
 * Nudge a customer who started but didn't finish a booking (3-touch sequence).
 *
 * When they already chose a date and time (`slot`), the email is about THAT
 * party: the day, the time, the guest count, the total and what is due today.
 * Families who left before choosing a time get the general version.
 */
export function buildRecoveryEmail(data: {
  name?: string | null
  resumeUrl: string
  unsubscribeUrl?: string
  stage?: 1 | 2 | 3
  promo?: { code: string; percentOff: number; amountOff: number } | null
  slot?: { dateStr: string; startMinutes: number; guests: number; total: number; dueToday: number } | null
}) {
  const stage = data.stage ?? 1
  const hi = data.name ? `Hi ${data.name},` : 'Hi there,'
  const promoLine = data.promo
    ? `Use code ${data.promo.code} for ${
        data.promo.percentOff > 0 ? `${data.promo.percentOff}% off` : `${formatCents(data.promo.amountOff)} off`
      } — just enter it at checkout.`
    : ''
  const unsubText = data.unsubscribeUrl ? `\n\nDon't want these reminders? Unsubscribe: ${data.unsubscribeUrl}` : ''
  const unsubHtml = data.unsubscribeUrl
    ? `<p style="color:#999;font-size:12px">Don't want these reminders? <a href="${data.unsubscribeUrl}" style="color:#999">Unsubscribe</a>.</p>`
    : ''

  if (data.slot) {
    const day = shortDate(data.slot.dateStr)
    const time = minutesToLabel(data.slot.startMinutes)
    const guests = `${data.slot.guests} ${data.slot.guests === 1 ? 'guest' : 'guests'}`
    const subjects: Record<number, string> = {
      1: `Your ${day} party at the Dome is still open`,
      2: `${day} at ${time} is still open, for now`,
      3: data.promo ? `A little something for your ${day} party` : `Last reminder about your ${day} party`,
    }
    const leads: Record<number, string> = {
      1: `You picked <strong>${day} at ${time}</strong> for ${guests}, and that time is still open. Everything you chose is saved, so it only takes a minute to finish.`,
      2: `Quick heads-up: <strong>${day} at ${time}</strong> is still open for your party of ${data.slot.guests}. Good party times go fast, and we can only lock yours in once the deposit is paid.`,
      3: data.promo
        ? `<strong>${day} at ${time}</strong> is still open, and here's a little help: <strong>${promoLine}</strong>`
        : `This is our last reminder: <strong>${day} at ${time}</strong> is still open for your party, but we can't promise it for long.`,
    }
    const subject = subjects[stage]
    const facts = `Party total: ${formatCents(data.slot.total)}\nDue today to lock it in: ${formatCents(data.slot.dueToday)}`
    const text = `${hi}

${leads[stage].replace(/<[^>]+>/g, '')}

${facts}

Finish booking your party:
${data.resumeUrl}

Questions? Just reply to this email and our events team will help.
— Whitetail Ridge Golf Dome, Oswego, IL${unsubText}`
    const html = `<div style="font-family:system-ui,Arial,sans-serif;max-width:560px;margin:auto">
  <h1 style="color:#0e1740">${subject}</h1>
  <p>${hi} ${leads[stage]}</p>
  <table style="margin:16px 0;border-collapse:collapse">
    <tr><td style="padding:4px 16px 4px 0;color:#666">Party total</td><td style="padding:4px 0"><strong>${formatCents(data.slot.total)}</strong></td></tr>
    <tr><td style="padding:4px 16px 4px 0;color:#666">Due today to lock it in</td><td style="padding:4px 0"><strong>${formatCents(data.slot.dueToday)}</strong></td></tr>
  </table>
  <p style="text-align:center;margin:28px 0">
    <a href="${data.resumeUrl}" style="background:#c8ff2e;color:#0e1740;padding:14px 28px;border-radius:999px;text-decoration:none;font-weight:bold">Finish booking my party →</a>
  </p>
  <p>Questions? Just reply to this email and our events team will help.</p>
  <p style="color:#666">— Whitetail Ridge Golf Dome, Oswego, IL</p>
  ${unsubHtml}
</div>`
    return { subject, html, text }
  }

  const subjects: Record<number, string> = {
    1: 'Still thinking it over? Your Dome party is waiting 🎉',
    2: 'Your date is still open (for now) ⛳',
    3: data.promo ? `A little something to seal the deal 🎁` : 'Last call for your party 🎈',
  }
  const leads: Record<number, string> = {
    1: 'You were <em>this close</em> to booking your event at Whitetail Ridge Golf Dome — and your details are saved.',
    2: 'Your event details are still saved — but weekends fill up fast, and we can only hold the good slots for so long.',
    3: data.promo
      ? `We saved your details one last time — and here's a nudge: <strong>${promoLine}</strong>`
      : 'This is our last reminder — your saved details expire soon.',
  }

  const subject = subjects[stage]
  const text = `${hi}

${leads[stage].replace(/<[^>]+>/g, '')}

Pick up right where you left off:
${data.resumeUrl}
${promoLine && stage === 3 ? `\n${promoLine}\n` : ''}
Lock your date in with just a 10% deposit.
— Whitetail Ridge Golf Dome, Oswego, IL${unsubText}`

  const html = `<div style="font-family:system-ui,Arial,sans-serif;max-width:560px;margin:auto">
  <h1 style="color:#0e1740">${subject.replace(/ [^ ]*$/, '')}</h1>
  <p>${hi} ${leads[stage]}</p>
  <p style="text-align:center;margin:28px 0">
    <a href="${data.resumeUrl}" style="background:#c8ff2e;color:#0e1740;padding:14px 28px;border-radius:999px;text-decoration:none;font-weight:bold">Finish your booking →</a>
  </p>
  <p>Lock your date in with just a 10% deposit.</p>
  <p style="color:#666">— Whitetail Ridge Golf Dome, Oswego, IL</p>
  ${unsubHtml}
</div>`
  return { subject, html, text }
}

/** Gentle 24h follow-up for inquiry leads that haven't been closed yet. */
export function buildLeadFollowUpEmail(data: { name: string; inquireUrl: string }) {
  const subject = `Still planning your event? We're ready when you are 🏌️`
  const text = `Hi ${data.name},

Just checking in on your event inquiry at Whitetail Ridge Golf Dome — we'd love to
host you. Reply to this email with any questions, or if your plans changed, tell us
what would make it work (date, budget, group size) and we'll build around it.

— The Whitetail Ridge Golf Dome events team, Oswego, IL`
  const html = `<div style="font-family:system-ui,Arial,sans-serif;max-width:560px;margin:auto">
  <h1 style="color:#0e1740">Still planning your event?</h1>
  <p>Hi ${data.name}, just checking in on your inquiry — we'd love to host you.</p>
  <p>Reply with any questions, or tell us what would make it work (date, budget, group
  size) and we'll build around it.</p>
  <p style="color:#666">— The Whitetail Ridge Golf Dome events team · Oswego, IL</p>
</div>`
  return { subject, html, text }
}

/**
 * The follow-up closer's three emails (src/lib/closer.ts). Stage 1 asks one easy
 * question, with a button for "someone already reached out" so a guest Billy has
 * already called never gets chased. Stages 2 and 3 carry the price and the link.
 */
export function buildCloserEmail(
  stage: 1 | 2 | 3,
  data: {
    name: string
    party: string // "birthday party", "group outing"…
    dateLabel: string | null // "Saturday, Nov 23", or null when no date was given
    bookUrl: string
    yesUrl: string
    allSetUrl: string
    price: { total: number; from: boolean; guests: number; packageName: string; depositPercent: number } | null
  },
) {
  const first = data.name.trim().split(/\s+/)[0] || 'there'
  const forDate = data.dateLabel ? ` for ${data.dateLabel}` : ''
  const sign = 'Whitetail Ridge Golf Dome, Oswego, IL'
  const p = data.price
  const priceLine = p
    ? `A ${data.party} for ${p.guests} guests${data.dateLabel ? ` on ${data.dateLabel}` : ''} ${p.from ? 'starts at' : 'comes to'} ${formatCents(p.total)} with our ${p.packageName} package.`
    : `You can see the exact price for your group on our booking page.`
  const deposit = p ? `a ${p.depositPercent}% deposit` : 'a small deposit'
  const button = (href: string, label: string, primary = true) =>
    `<a href="${href}" style="display:inline-block;margin:6px;background:${primary ? '#c8ff2e' : '#e9edfb'};color:#0e1740;padding:12px 24px;border-radius:999px;text-decoration:none;font-weight:bold">${label}</a>`
  const stopLine = `Already talked with someone from our team, or plans changed? <a href="${data.allSetUrl}">Let us know</a> and we'll stop following up.`
  const stopText = `Already talked with someone from our team, or plans changed? Tap here and we'll stop following up: ${data.allSetUrl}`

  let subject: string
  let text: string
  let body: string
  if (stage === 1) {
    subject = `Still planning your ${data.party}?`
    text = `Hi ${first},

It's Whitetail Ridge Golf Dome about your ${data.party} inquiry${forDate}. Are you still planning it?

Yes, still planning: ${data.yesUrl}
Someone from the dome already reached out: ${data.allSetUrl}

Or just reply to this email.

${sign}`
    body = `<p>Hi ${escapeHtml(first)},</p>
  <p>It's Whitetail Ridge Golf Dome about your ${escapeHtml(data.party)} inquiry${escapeHtml(forDate)}. Are you still planning it?</p>
  <p style="text-align:center;margin:24px 0">${button(data.yesUrl, 'Yes, still planning')}${button(data.allSetUrl, 'Someone already reached out', false)}</p>
  <p>Or just reply to this email.</p>`
  } else if (stage === 2) {
    subject = `Your ${data.party} price at Whitetail Ridge Golf Dome`
    text = `Hi ${first},

${priceLine} ${p ? 'You can lock it in' : 'Pick your time and lock it in'} with ${deposit} here: ${data.bookUrl}

${stopText}

${sign}`
    body = `<p>Hi ${escapeHtml(first)},</p>
  <p>${escapeHtml(priceLine)} ${p ? 'You can lock it in' : 'Pick your time and lock it in'} with ${deposit}.</p>
  <p style="text-align:center;margin:24px 0">${button(data.bookUrl, 'Book your party')}</p>
  <p style="color:#666">${stopLine}</p>`
  } else {
    // No availability check behind this one, so it never claims the date is free.
    subject = `There's still time to book your ${data.party}`
    text = `Hi ${first},

There's still time to book your ${data.party}${forDate} at the dome. If you'd like it, here's the link: ${data.bookUrl}

This is our last check-in, so no worries if plans changed.

${sign}`
    body = `<p>Hi ${escapeHtml(first)},</p>
  <p>There's still time to book your ${escapeHtml(data.party)}${escapeHtml(forDate)} at the dome. If you'd like it, here's the link.</p>
  <p style="text-align:center;margin:24px 0">${button(data.bookUrl, 'Book your party')}</p>
  <p style="color:#666">This is our last check-in, so no worries if plans changed.</p>`
  }
  const html = `<div style="font-family:system-ui,Arial,sans-serif;max-width:560px;margin:auto">
  ${body}
  <p style="color:#666">${sign}</p>
</div>`
  return { subject, html, text }
}

/** Deliver a gift card code to its recipient (and a receipt to the purchaser). */
export function buildGiftCardEmails(data: {
  code: string
  amount: number
  recipientName?: string | null
  purchaserName?: string | null
  message?: string | null
  redeemUrl: string
}) {
  const recipient = {
    subject: `🎁 You've got a Whitetail Ridge Golf Dome gift card!`,
    text: `${data.recipientName ? `Hi ${data.recipientName},` : 'Hi there,'}

${data.purchaserName ? `${data.purchaserName} sent you` : 'You received'} a ${formatCents(data.amount)} gift card to Whitetail Ridge Golf Dome!
${data.message ? `\n"${data.message}"\n` : ''}
Your code: ${data.code}

Redeem it toward any event booking here: ${data.redeemUrl}

See you at the Dome! 🏌️`,
    html: `<div style="font-family:system-ui,Arial,sans-serif;max-width:560px;margin:auto;text-align:center">
      <h1 style="color:#0e1740">🎁 You've got a gift!</h1>
      <p>${data.purchaserName ? `<strong>${data.purchaserName}</strong> sent you` : 'You received'} a
      <strong>${formatCents(data.amount)}</strong> gift card to Whitetail Ridge Golf Dome.</p>
      ${data.message ? `<p style="font-style:italic">"${data.message}"</p>` : ''}
      <div style="margin:24px 0;padding:16px;border:2px dashed #0e1740;border-radius:12px">
        <div style="color:#666;font-size:12px">YOUR CODE</div>
        <div style="font-size:24px;font-weight:bold;letter-spacing:2px">${data.code}</div>
      </div>
      <a href="${data.redeemUrl}" style="background:#c8ff2e;color:#0e1740;padding:14px 28px;border-radius:999px;text-decoration:none;font-weight:bold">Book your event →</a>
    </div>`,
  }
  const purchaser = {
    subject: `Your Whitetail Ridge Golf Dome gift card receipt`,
    text: `Thanks for your purchase! A ${formatCents(data.amount)} gift card (code ${data.code}) has been sent${data.recipientName ? ` to ${data.recipientName}` : ''}. — Whitetail Ridge Golf Dome`,
    html: `<div style="font-family:system-ui,Arial,sans-serif;max-width:560px;margin:auto">
      <h2 style="color:#0e1740">Thanks for your purchase!</h2>
      <p>A <strong>${formatCents(data.amount)}</strong> gift card (code <strong>${data.code}</strong>) has been sent${data.recipientName ? ` to ${data.recipientName}` : ''}.</p>
      <p style="color:#666">— Whitetail Ridge Golf Dome, Oswego, IL</p>
    </div>`,
  }
  return { recipient, purchaser }
}

/** Email a customer their custom quote + a one-click deposit link. */
export function buildQuoteEmail(data: {
  name: string
  reference: string
  total: number
  depositAmount: number
  payUrl: string
  message?: string | null
}) {
  const subject = `Your event quote ${data.reference} — Whitetail Ridge Golf Dome`
  const text = `Hi ${data.name},

Your custom event quote is ready!

Reference: ${data.reference}
Total: ${formatCents(data.total)}
Deposit to lock your date: ${formatCents(data.depositAmount)}
${data.message ? `\n${data.message}\n` : ''}
Reserve your date by paying the deposit here:
${data.payUrl}

We can't wait to host you!
— Whitetail Ridge Golf Dome, Oswego, IL`

  const html = `<div style="font-family:system-ui,Arial,sans-serif;max-width:560px;margin:auto">
  <h1 style="color:#0e1740">Your event quote is ready 🎉</h1>
  <p>Hi ${data.name}, here's your custom quote for Whitetail Ridge Golf Dome.</p>
  ${data.message ? `<p>${data.message}</p>` : ''}
  <table style="width:100%;border-collapse:collapse">
    <tr><td style="padding:6px 0;color:#666">Reference</td><td style="text-align:right"><strong>${data.reference}</strong></td></tr>
    <tr><td style="padding:6px 0;color:#666">Total</td><td style="text-align:right">${formatCents(data.total)}</td></tr>
    <tr><td style="padding:6px 0;color:#0e1740">Deposit to reserve</td><td style="text-align:right;color:#0e1740"><strong>${formatCents(data.depositAmount)}</strong></td></tr>
  </table>
  <p style="text-align:center;margin:28px 0">
    <a href="${data.payUrl}" style="background:#c8ff2e;color:#0e1740;padding:14px 28px;border-radius:999px;text-decoration:none;font-weight:bold">Reserve your date →</a>
  </p>
  <p style="color:#666">— Whitetail Ridge Golf Dome, Oswego, IL</p>
</div>`
  return { subject, html, text }
}


/** T-3 balance nudge: settle up before the event, skip the line. */
export function buildBalanceDueEmail(data: {
  customerName: string
  reference: string
  dateStr: string
  balanceDue: number
  balanceUrl: string
}) {
  const subject = `Skip the line — settle your balance before the big day (${data.reference})`
  const text = `Hi ${data.customerName},

Your event on ${data.dateStr} is almost here! Your remaining balance is ${formatCents(data.balanceDue)}.

Pay it now and walk straight in on party day — no checkout, no waiting:
${data.balanceUrl}

(You can also settle up at the venue.)

— Whitetail Ridge Golf Dome, Oswego, IL`
  const html = `<div style="font-family:system-ui,Arial,sans-serif;max-width:560px;margin:auto">
  <h1 style="color:#0e1740">Almost party time! 🎉</h1>
  <p>Hi ${data.customerName}, your event on <strong>${data.dateStr}</strong> is almost here.
  Your remaining balance is <strong>${formatCents(data.balanceDue)}</strong>.</p>
  <p>Pay now and walk straight in on party day — no checkout, no waiting:</p>
  <p><a href="${data.balanceUrl}" style="background:#c8ff2e;color:#08102c;padding:12px 24px;border-radius:999px;text-decoration:none;font-weight:bold">Pay my balance →</a></p>
  <p style="color:#666;font-size:13px">Prefer to settle at the venue? That works too. Ref: ${data.reference}</p>
</div>`
  return { subject, html, text }
}

/** Post-event thank-you + review request + rebook nudge. */
export function buildThankYouEmail(data: {
  customerName: string
  reference: string
  reviewUrl?: string | null
  bookUrl: string
}) {
  const subject = 'Thanks for partying at the Dome! 🏌️'
  const review = data.reviewUrl
    ? `

Had a great time? A quick review means the world to a local business:
${data.reviewUrl}`
    : ''
  const text = `Hi ${data.customerName},

Thank you for celebrating at Whitetail Ridge Golf Dome — we hope your crew had a blast!${review}

Planning the next one? Birthdays come around every year — book your next event anytime:
${data.bookUrl}

— The Whitetail Ridge team`
  const html = `<div style="font-family:system-ui,Arial,sans-serif;max-width:560px;margin:auto">
  <h1 style="color:#0e1740">Thanks for partying with us! 🎉</h1>
  <p>Hi ${data.customerName}, thank you for celebrating at Whitetail Ridge Golf Dome — we hope your crew had a blast.</p>
  ${data.reviewUrl ? `<p>Had a great time? A quick review means the world to a local business:</p>
  <p><a href="${data.reviewUrl}" style="background:#0e1740;color:#fff;padding:12px 24px;border-radius:999px;text-decoration:none;font-weight:bold">Leave a review ⭐</a></p>` : ''}
  <p>Planning the next one? Birthdays come around every year:</p>
  <p><a href="${data.bookUrl}" style="background:#c8ff2e;color:#08102c;padding:12px 24px;border-radius:999px;text-decoration:none;font-weight:bold">Book your next event →</a></p>
  <p style="color:#666;font-size:13px">Ref: ${data.reference}</p>
</div>`
  return { subject, html, text }
}
