import { planReply, type OwnerOffer, type ReplyKind } from './owner-replies'

// The outreach lead tracker (Dec 9). Every venue moves one way through
//   found -> ready -> emailed -> replied -> demo booked -> signed up
// with three side doors: held (a date or a check it must wait for), skipped
// (no way to reach the owner by email or form) and do-not-contact (said no,
// never written to again). Pure functions only: the daily run reads and writes
// the tracker file, and nothing here sends, spends or signs in.

export type Stage = 'found' | 'ready' | 'held' | 'skipped' | 'emailed' | 'replied' | 'demo-booked' | 'signed-up' | 'closed' | 'do-not-contact'
export const STAGES: Stage[] = ['found', 'ready', 'held', 'skipped', 'emailed', 'replied', 'demo-booked', 'signed-up', 'closed', 'do-not-contact']

export type Cell = '1' | '2' | '3' | '4' | 'reserve' | 'overseas'

export type ReplyDraft = {
  on: string
  kind: ReplyKind
  /** The owner's words, so the person answering sees what was said. */
  said: string
  /** The drafter's starting answer, or null when nothing is ever sent (a stop). */
  draft: { subject: string; text: string } | null
  /** Every draft waits for a person through the first 40 sends (decision 87), and after that whenever the drafter can't answer. */
  waitsForPerson: boolean
  handled: boolean
  why: string
}

export type Lead = {
  slug: string
  name: string
  place: string
  /** How the first email reaches the owner: an address, the venue's own contact form (filled in by a person), or neither. */
  channel: 'email' | 'form' | 'none'
  to: string | null
  cell: Cell | null
  offer: OwnerOffer
  stage: Stage
  /** No email before this day (YYYY-MM-DD). */
  holdUntil?: string
  why?: string
  /** Order in the send list: lower goes first. */
  order: number
  firstSentOn?: string
  followUpsSent: number
  replies: ReplyDraft[]
  history: { on: string; what: string }[]
}

export type LeadEvent =
  | { type: 'sent-first'; on: string }
  | { type: 'sent-follow-up'; on: string }
  | { type: 'reply'; on: string; text: string; subject?: string }
  | { type: 'reply-handled'; on: string }
  | { type: 'demo-booked'; on: string }
  | { type: 'signed-up'; on: string }
  | { type: 'closed'; on: string; why: string }

/** Decision 87: a person handles every owner reply through the first 40 sends. */
export const PERSON_HANDLES_REPLIES_THROUGH = 40
/** Decision 11: the first 10 go on day one, then 5 a day. */
export const FIRST_DAY = 10
export const PER_DAY = 5
/** Decision 11: follow-ups on day 3 and day 8 after the first email. */
export const FOLLOW_UP_DAYS = [3, 8]

const LIVE: Stage[] = ['emailed']
const ENDED: Stage[] = ['replied', 'demo-booked', 'signed-up', 'closed', 'do-not-contact']

export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / 86400000)
}

/** How many first emails have gone out across every lead. */
export function firstSends(leads: Lead[]): number {
  return leads.filter((l) => l.firstSentOn).length
}

function log(l: Lead, on: string, what: string): Lead {
  return { ...l, history: [...l.history, { on, what }] }
}

/** One thing happened to a lead. A venue on do-not-contact never moves again; a reply of any kind ends the sequence (decision 76). */
export function applyEvent(lead: Lead, ev: LeadEvent, sentSoFar: number): Lead {
  if (lead.stage === 'do-not-contact') return log(lead, ev.on, `ignored ${ev.type}: venue is on do-not-contact`)
  switch (ev.type) {
    case 'sent-first': {
      if (lead.stage !== 'ready') throw new Error(`${lead.slug}: first email only from ready, not ${lead.stage}`)
      return log({ ...lead, stage: 'emailed', firstSentOn: ev.on }, ev.on, 'first email sent')
    }
    case 'sent-follow-up': {
      if (lead.stage !== 'emailed' || lead.followUpsSent >= FOLLOW_UP_DAYS.length) throw new Error(`${lead.slug}: no follow-up due`)
      return log({ ...lead, followUpsSent: lead.followUpsSent + 1 }, ev.on, `follow-up ${lead.followUpsSent + 1} sent`)
    }
    case 'reply': {
      const plan = planReply(ev.text, lead.offer, ev.subject)
      const draft: ReplyDraft = {
        on: ev.on,
        kind: plan.kind,
        said: ev.text.slice(0, 2000),
        draft: plan.email,
        // A stop sends nothing, so there is nothing for a person to approve; it is still logged.
        waitsForPerson: plan.kind === 'stop' ? false : sentSoFar <= PERSON_HANDLES_REPLIES_THROUGH || plan.needsPerson,
        handled: plan.kind === 'stop',
        why: plan.why,
      }
      const stage: Stage = plan.doNotContact ? 'do-not-contact' : ENDED.includes(lead.stage) ? lead.stage : 'replied'
      return log({ ...lead, stage, replies: [...lead.replies, draft] }, ev.on, plan.doNotContact ? 'replied no: on do-not-contact, sequence ended' : `replied (${plan.kind}): sequence ended, draft waits for a person`)
    }
    case 'reply-handled': {
      const replies = lead.replies.map((r) => ({ ...r, handled: true }))
      return log({ ...lead, replies }, ev.on, 'reply answered by a person')
    }
    case 'demo-booked':
      if (lead.stage === 'signed-up') return lead
      return log({ ...lead, stage: 'demo-booked' }, ev.on, 'demo booked')
    case 'signed-up':
      return log({ ...lead, stage: 'signed-up' }, ev.on, 'signed up')
    case 'closed':
      return log({ ...lead, stage: 'closed', why: ev.why }, ev.on, `closed: ${ev.why}`)
  }
}

export type Action =
  | { kind: 'refresh-and-send-first'; slug: string; channel: 'email' | 'form'; to: string | null; heldBy: string | null }
  | { kind: 'follow-up'; slug: string; n: number; to: string | null; heldBy: string | null }
  | { kind: 'answer-reply'; slug: string; replyOn: string; replyKind: ReplyKind }
  | { kind: 'release-hold'; slug: string }

export type DayOptions = {
  /** True only once Alex has said yes to the first send to strangers. Until then every send is listed but held. */
  sendsApproved: boolean
  /** The slugs and addresses on do-not-contact.md: never written to, whatever the tracker says. */
  doNotContact: Set<string>
  /** First emails already sent today (a run can go twice in a day). */
  sentToday?: number
}

const CELL_ORDER: Record<Cell, number> = { '1': 0, '2': 0, '3': 0, '4': 0, reserve: 1, overseas: 2 }

/** What today's run should do, in order. Nothing here is done: each send is listed with what holds it. */
export function planDay(leads: Lead[], today: string, o: DayOptions): Action[] {
  const out: Action[] = []
  const held = o.sendsApproved ? null : 'first send to strangers waits on a hard stop'
  const blocked = (l: Lead) => o.doNotContact.has(l.slug) || (l.to !== null && o.doNotContact.has(l.to.toLowerCase()))
  // Replies first: a person answers them the same day.
  for (const l of leads)
    for (const r of l.replies) if (r.waitsForPerson && !r.handled) out.push({ kind: 'answer-reply', slug: l.slug, replyOn: r.on, replyKind: r.kind })
  for (const l of leads) if (l.stage === 'held' && l.holdUntil && l.holdUntil <= today) out.push({ kind: 'release-hold', slug: l.slug })
  // Follow-ups on day 3 and day 8, only while the venue hasn't replied.
  for (const l of leads) {
    if (!LIVE.includes(l.stage) || !l.firstSentOn || blocked(l)) continue
    const due = FOLLOW_UP_DAYS[l.followUpsSent]
    if (due !== undefined && daysBetween(l.firstSentOn, today) >= due) out.push({ kind: 'follow-up', slug: l.slug, n: l.followUpsSent + 1, to: l.to, heldBy: held })
  }
  // First emails: 10 on the first day, then 5 a day, cells 1 to 4 first, then reserves, then overseas.
  const cap = (firstSends(leads) === 0 ? FIRST_DAY : PER_DAY) - (o.sentToday ?? 0)
  // Overseas venues get their first email Tuesday to Thursday only, at 10am their time (emails file).
  const midweek = [2, 3, 4].includes(new Date(`${today}T12:00:00Z`).getUTCDay())
  const ready = leads
    .filter((l) => l.stage === 'ready' && l.channel !== 'none' && !blocked(l) && !(l.holdUntil && l.holdUntil > today))
    .filter((l) => l.cell !== 'overseas' || midweek)
    .sort((a, b) => CELL_ORDER[a.cell ?? 'reserve'] - CELL_ORDER[b.cell ?? 'reserve'] || a.order - b.order)
  for (const l of ready.slice(0, Math.max(0, cap)))
    out.push({ kind: 'refresh-and-send-first', slug: l.slug, channel: l.channel as 'email' | 'form', to: l.to, heldBy: l.channel === 'form' ? held ?? 'a contact form is filled in by a person' : held })
  return out
}

/** How many leads sit at each stage. */
export function funnel(leads: Lead[]): Record<Stage, number> {
  const n = Object.fromEntries(STAGES.map((s) => [s, 0])) as Record<Stage, number>
  for (const l of leads) n[l.stage]++
  return n
}

// ---- Reading the drafted emails into leads ----

const MONTHS: Record<string, string> = { january: '01', february: '02', march: '03', april: '04', may: '05', june: '06', july: '07', august: '08', september: '09', october: '10', november: '11', december: '12' }

/** One lead per venue section of outreach-emails.md ("## 12. Name (Place)"). */
export function parseOutreachEmails(md: string): Lead[] {
  const blocks = md.split(/\n(?=## \d+\. )/).slice(1)
  return blocks.map((b, i) => {
    const head = /^## (\d+)\. (.+?)(?: \(([^)]+)\))?\s*$/m.exec(b)!
    const line = (k: string) => new RegExp(`^${k}: (.*)$`, 'm').exec(b)?.[1].trim() ?? null
    const toLine = line('To')
    const demo = line('Demo')
    const slug = demo ? /\/demo\/([\w-]+)/.exec(demo)?.[1] ?? '' : ''
    const email = toLine ? /^[\w.+-]+@[\w-]+(?:\.[\w-]+)+/.exec(toLine)?.[0] ?? null : null
    const form = !!toLine && /contact form|send through/i.test(toLine) && !email
    const cellLine = line('Test cell')
    const overseas = !!line('Send') && /london|dublin|sydney|melbourne|local time/i.test(line('Send') ?? '')
    const cell: Cell | null = cellLine ? ((/^(1|2|3|4)\b/.exec(cellLine)?.[1] as Cell) ?? (/^reserve/i.test(cellLine) ? 'reserve' : null)) : overseas ? 'overseas' : null
    const leadsWith = /pro/i.test(line('Leads with') ?? '') ? 'pro' : 'starter'
    const currency: OwnerOffer['currency'] = /£|pounds/.test(b) ? 'GBP' : /€|euro/i.test(b) ? 'EUR' : /A\$|australian/i.test(b) ? 'AUD' : 'USD'
    const offer: OwnerOffer = {
      venueName: head[2].trim(),
      demoUrl: demo ? demo.split(/\s/)[0] : '',
      offer: cell === '3' || cell === '4' ? 'pilot' : 'free-month',
      lead: leadsWith,
      currency,
    }
    let stage: Stage = 'ready'
    let why: string | undefined
    let holdUntil: string | undefined
    const hold = /HOLD[^.]*?(\w+) (\d{1,2}), (\d{4})/.exec(toLine ?? '')
    if (!slug || (!email && !form)) {
      stage = 'skipped'
      why = b.split('\n').slice(1).find((x) => x.trim())?.trim().slice(0, 200)
    } else if (/^HELD /m.test(b)) {
      stage = 'held'
      why = /^HELD .*$/m.exec(b)![0].slice(0, 200)
    } else if (hold && MONTHS[hold[1].toLowerCase()]) {
      stage = 'held'
      holdUntil = `${hold[3]}-${MONTHS[hold[1].toLowerCase()]}-${hold[2].padStart(2, '0')}`
      why = 'held until spring bookings open (decision 12)'
    }
    return {
      slug: slug || head[2].toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''),
      name: head[2].trim(),
      place: head[3] ?? '',
      channel: email ? 'email' : form ? 'form' : 'none',
      to: email,
      cell,
      offer,
      stage,
      holdUntil,
      why,
      order: i,
      followUpsSent: 0,
      replies: [],
      history: [],
    }
  })
}

/** Keep each lead's progress from the last tracker file; take names, addresses and cells fresh from the emails file. */
export function mergeLeads(fresh: Lead[], saved: Lead[]): Lead[] {
  const bySlug = new Map(saved.map((l) => [l.slug, l]))
  const out = fresh.map((f) => {
    const s = bySlug.get(f.slug)
    if (!s) return f
    bySlug.delete(f.slug)
    // A lead that has moved past ready keeps its own stage; a held or skipped one follows the emails file.
    const moved = !['ready', 'held', 'skipped', 'found'].includes(s.stage)
    return { ...f, stage: moved ? s.stage : f.stage, firstSentOn: s.firstSentOn, followUpsSent: s.followUpsSent, replies: s.replies, history: s.history, why: moved ? s.why : f.why }
  })
  // Leads found by the daily search but not yet drafted keep their place at the end.
  return [...out, ...[...bySlug.values()].map((l, i) => ({ ...l, order: out.length + i }))]
}

/** Slugs and addresses from do-not-contact.md rows ("date, slug, address, what they said"). */
export function parseDoNotContact(md: string): Set<string> {
  const out = new Set<string>()
  for (const line of md.split('\n')) {
    const m = /^[-*]?\s*\d{4}-\d{2}-\d{2},\s*([\w-]+),\s*([^,\s]+@[^,\s]+)/.exec(line.trim())
    if (m) {
      out.add(m[1].toLowerCase())
      out.add(m[2].toLowerCase())
    }
  }
  return out
}

// ---- Venues the daily search finds ----

export type Candidate = {
  name: string
  place: string
  type: string
  website: string
  pricesOnline: 'yes' | 'no' | 'pdf'
  chatWidget: boolean
  /** The address as printed on the venue's own site, or null for a form or phone only. */
  email: string | null
  contactForm: boolean
  score: number
}

/** Venue types we write to (memory, Nov 5 to 14), and the ones closed for good. */
const TYPES_ON = /golf|simulator|dome|bowl|rage|trampoline|mini ?golf|putt|escape|axe|kart|laser|pickleball|fun cent|family ent/i
const TYPES_OFF = /\bvr\b|virtual reality/i
/** Decision 9 and the Nov 5 list: never written to. */
const NEVER = /mistwood|clubhouse 540|fairview|links (?:&|and) tees|triple shift|topgolf|main event|dave (?:&|and) buster|bowlero|urban air|sky ?zone|round ?1|drive shack/i

function host(u: string): string {
  try {
    return new URL(u).hostname.replace(/^www\./, '').toLowerCase()
  } catch {
    return u.toLowerCase()
  }
}

/** Does a found venue go on the tracker? Checked before any demo is built for it. */
export function intake(c: Candidate, known: { hosts: Set<string>; names: Set<string>; doNotContact: Set<string> }): { ok: boolean; why: string } {
  const key = c.name.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
  if (NEVER.test(c.name)) return { ok: false, why: 'on the never list (chain or excluded venue)' }
  if (known.hosts.has(host(c.website)) || known.names.has(key)) return { ok: false, why: 'already on the tracker' }
  if (known.doNotContact.has(key) || (c.email && known.doNotContact.has(c.email.toLowerCase()))) return { ok: false, why: 'on do-not-contact' }
  if (TYPES_OFF.test(c.type) || !TYPES_ON.test(c.type)) return { ok: false, why: `type not on the list: ${c.type}` }
  if (c.pricesOnline === 'pdf') return { ok: false, why: 'prices only in a PDF (closed type)' }
  if (c.chatWidget) return { ok: false, why: 'already has a chat on its site' }
  if (!c.email && !c.contactForm) return { ok: false, why: 'no email or form: phone only, and there are no sales calls' }
  if (c.score < 4) return { ok: false, why: `fit score ${c.score} is under 4` }
  return { ok: true, why: c.pricesOnline === 'yes' ? 'fits: prices online, parties booked by a person' : 'fits: quote-only venue, parties booked by a person' }
}

/** A found venue as a lead, waiting for its demo and email to be built. */
export function foundLead(c: Candidate, on: string, order: number): Lead {
  const slug = c.name.toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
  return {
    slug,
    name: c.name,
    place: c.place,
    channel: c.email ? 'email' : 'form',
    to: c.email,
    cell: null,
    offer: { venueName: c.name, demoUrl: '', offer: 'free-month', lead: 'starter', currency: 'USD' },
    stage: 'found',
    order,
    followUpsSent: 0,
    replies: [],
    history: [{ on, what: `found: ${c.type}, fit ${c.score}, ${c.website}` }],
  }
}
