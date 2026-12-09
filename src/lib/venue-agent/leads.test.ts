import { test } from 'node:test'
import assert from 'node:assert/strict'
import { applyEvent, firstSends, foundLead, funnel, intake, mergeLeads, parseDoNotContact, parseOutreachEmails, planDay, type Lead } from './leads'

const MD = `# Outreach emails

## 1. Alpha Golf (Waukee, IA)

To: info@alpha.com
Demo: https://partydesk.ai/for-venues/demo/alpha-golf
Test cell: 1 (price A, chat wording)
Leads with: Starter

Subject: hi

## 2. Bravo Lanes (Madison, WI)

To: no email on their site. Send through the contact form at https://bravo.com/ (paste the email body).
Demo: https://partydesk.ai/for-venues/demo/bravo-lanes?offer=pilot
Test cell: 3 (price B, chat wording)
Leads with: Pro

## 3. Charlie Bowl (Tacoma, WA)

No email. Skipped for the first round: phone only.

---

## 4. Delta Fun (Boalsburg, PA)

To: info@delta.com (HOLD: first email goes out March 2, 2027, when spring bookings open; decisions.md rule 12)
Demo: https://partydesk.ai/for-venues/demo/delta-fun
Test cell: reserve (held until March 2)

## 5. Echo Lounge (Amherst, OH)

HELD Nov 20 (off the send list): prices only from third-party listings.

To: echo@gmail.com
Demo: https://partydesk.ai/for-venues/demo/echo-lounge
Test cell: 2 (price A, service wording)

## 6. Foxtrot Golf (Norwich, UK)

To: info@foxtrot.co.uk
Demo: https://partydesk.ai/for-venues/demo/foxtrot-golf
Send: 10am London time, Tuesday to Thursday (4am Central)
Price: pounds, current offer only (no pilot outside the US)
Leads with: Pro
`

test('the emails file becomes one lead per venue, with its way in, cell, offer and hold', () => {
  const l = parseOutreachEmails(MD)
  assert.equal(l.length, 6)
  assert.deepEqual(
    l.map((x) => [x.slug, x.stage, x.channel, x.to, x.cell]),
    [
      ['alpha-golf', 'ready', 'email', 'info@alpha.com', '1'],
      ['bravo-lanes', 'ready', 'form', null, '3'],
      ['charlie-bowl', 'skipped', 'none', null, null],
      ['delta-fun', 'held', 'email', 'info@delta.com', 'reserve'],
      ['echo-lounge', 'held', 'email', 'echo@gmail.com', '2'],
      ['foxtrot-golf', 'ready', 'email', 'info@foxtrot.co.uk', 'overseas'],
    ],
  )
  assert.equal(l[3].holdUntil, '2027-03-02')
  assert.equal(l[1].offer.offer, 'pilot')
  assert.equal(l[1].offer.lead, 'pro')
  assert.equal(l[5].offer.currency, 'GBP')
  assert.equal(l[0].offer.demoUrl, 'https://partydesk.ai/for-venues/demo/alpha-golf')
})

function readyLeads(n: number, cell: Lead['cell'] = '1'): Lead[] {
  const base = parseOutreachEmails(MD)[0]
  return Array.from({ length: n }, (_, i) => ({ ...base, slug: `v${i}`, to: `v${i}@x.com`, order: i, cell }))
}

test('nothing is sent until the first send is approved: every send is listed as held', () => {
  const a = planDay(readyLeads(12), '2026-12-10', { sendsApproved: false, doNotContact: new Set() })
  assert.equal(a.length, 10)
  assert.ok(a.every((x) => x.kind === 'refresh-and-send-first' && x.heldBy === 'first send to strangers waits on a hard stop'))
})

test('10 on the first day, then 5 a day; cells 1 to 4 before reserves before overseas', () => {
  const leads = [...readyLeads(3, 'overseas').map((l) => ({ ...l, slug: `o${l.slug}`, order: l.order })), ...readyLeads(3, 'reserve').map((l) => ({ ...l, slug: `r${l.slug}` })), ...readyLeads(12)]
  const day1 = planDay(leads, '2026-12-10', { sendsApproved: true, doNotContact: new Set() })
  assert.equal(day1.length, 10)
  assert.ok(day1.every((x) => x.kind === 'refresh-and-send-first' && /^v/.test(x.slug)))
  let after = leads.map((l) => (day1.some((d) => d.slug === l.slug) ? applyEvent(l, { type: 'sent-first', on: '2026-12-10' }, 0) : l))
  const day2 = planDay(after, '2026-12-11', { sendsApproved: true, doNotContact: new Set() })
  assert.deepEqual(day2.map((x) => x.slug), ['v10', 'v11', 'rv0', 'rv1', 'rv2'])
  after = after.map((l) => (day2.some((d) => d.slug === l.slug) ? applyEvent(l, { type: 'sent-first', on: '2026-12-11' }, 10) : l))
  // Dec 12 2026 is a Saturday: overseas venues wait for Tuesday to Thursday.
  assert.equal(planDay(after, '2026-12-12', { sendsApproved: true, doNotContact: new Set() }).filter((x) => x.kind === 'refresh-and-send-first').length, 0)
  const tue = planDay(after, '2026-12-15', { sendsApproved: true, doNotContact: new Set(), sentToday: 2 })
  assert.deepEqual(tue.filter((x) => x.kind === 'refresh-and-send-first').map((x) => x.slug), ['ov0', 'ov1', 'ov2'])
})

test('follow-ups come on day 3 and day 8, and stop the moment a venue replies', () => {
  const [l] = readyLeads(1)
  let s = applyEvent(l, { type: 'sent-first', on: '2026-12-10' }, 0)
  const opts = { sendsApproved: true, doNotContact: new Set<string>() }
  assert.equal(planDay([s], '2026-12-12', opts).length, 0)
  assert.deepEqual(planDay([s], '2026-12-13', opts).map((x) => x.kind), ['follow-up'])
  s = applyEvent(s, { type: 'sent-follow-up', on: '2026-12-13' }, 1)
  assert.equal(planDay([s], '2026-12-17', opts).length, 0)
  assert.deepEqual(planDay([s], '2026-12-18', opts).map((x) => (x.kind === 'follow-up' ? x.n : 0)), [2])
  s = applyEvent(s, { type: 'reply', on: '2026-12-18', text: 'How much is it after the free month?' }, 1)
  assert.equal(s.stage, 'replied')
  const a = planDay([s], '2026-12-18', opts)
  assert.deepEqual(a.map((x) => x.kind), ['answer-reply'])
})

test('a person handles every reply through the first 40 sends; a no goes on do-not-contact with nothing sent', () => {
  const [l] = readyLeads(1)
  const sent = applyEvent(l, { type: 'sent-first', on: '2026-12-10' }, 0)
  const yes = applyEvent(sent, { type: 'reply', on: '2026-12-11', text: "Yes, let's do it. How do we get it on our site?" }, 12)
  assert.equal(yes.replies[0].kind, 'yes')
  assert.equal(yes.replies[0].waitsForPerson, true)
  assert.ok(yes.replies[0].draft)
  const no = applyEvent(sent, { type: 'reply', on: '2026-12-11', text: 'No thanks, please remove us.' }, 12)
  assert.equal(no.stage, 'do-not-contact')
  assert.equal(no.replies[0].draft, null)
  assert.equal(no.replies[0].waitsForPerson, false)
  // Once on do-not-contact, nothing moves it again.
  assert.equal(applyEvent(no, { type: 'demo-booked', on: '2026-12-12' }, 12).stage, 'do-not-contact')
  assert.equal(planDay([no], '2026-12-20', { sendsApproved: true, doNotContact: new Set() }).length, 0)
  const handled = applyEvent(yes, { type: 'reply-handled', on: '2026-12-11' }, 12)
  assert.equal(planDay([handled], '2026-12-11', { sendsApproved: true, doNotContact: new Set() }).length, 0)
  const booked = applyEvent(handled, { type: 'demo-booked', on: '2026-12-12' }, 12)
  assert.equal(applyEvent(booked, { type: 'signed-up', on: '2026-12-14' }, 12).stage, 'signed-up')
})

test('the do-not-contact list blocks a send even when the tracker says ready', () => {
  const leads = readyLeads(3)
  const dnc = parseDoNotContact('2026-12-11, v0, v0@x.com, no thanks\n- 2026-12-12, v9, V1@X.COM, stop')
  assert.ok(dnc.has('v1@x.com'))
  const a = planDay(leads, '2026-12-13', { sendsApproved: true, doNotContact: dnc })
  assert.deepEqual(a.map((x) => x.slug), ['v2'])
})

test('a held venue is released on its date, and a form venue is always sent by a person', () => {
  const l = parseOutreachEmails(MD)
  const a = planDay(l, '2027-03-02', { sendsApproved: true, doNotContact: new Set() })
  assert.ok(a.some((x) => x.kind === 'release-hold' && x.slug === 'delta-fun'))
  const form = a.find((x) => x.slug === 'bravo-lanes')
  assert.equal(form?.kind === 'refresh-and-send-first' && form.heldBy, 'a contact form is filled in by a person')
  assert.ok(!a.some((x) => x.slug === 'echo-lounge' || x.slug === 'charlie-bowl'))
})

test("a rebuilt tracker keeps each lead's progress", () => {
  const fresh = parseOutreachEmails(MD)
  const saved = fresh.map((l) => (l.slug === 'alpha-golf' ? applyEvent(l, { type: 'sent-first', on: '2026-12-10' }, 0) : l))
  const extra = foundLead({ name: 'Golf Galaxy & Grill', place: 'Ames, IA', type: 'indoor golf', website: 'https://gg.com', pricesOnline: 'yes', chatWidget: false, email: 'hi@gg.com', contactForm: false, score: 5 }, '2026-12-09', 99)
  const merged = mergeLeads(fresh, [...saved, extra])
  assert.equal(merged.find((x) => x.slug === 'alpha-golf')?.stage, 'emailed')
  assert.equal(merged.at(-1)?.slug, 'golf-galaxy-and-grill')
  assert.equal(firstSends(merged), 1)
  assert.equal(funnel(merged).found, 1)
})

test('found venues only join when they fit', () => {
  const known = { hosts: new Set(['alpha.com']), names: new Set(['bravo lanes']), doNotContact: new Set<string>() }
  const base = { name: 'New Axe', place: 'Ames, IA', type: 'axe throwing', website: 'https://newaxe.com', pricesOnline: 'yes' as const, chatWidget: false, email: 'hi@newaxe.com', contactForm: false, score: 5 }
  assert.equal(intake(base, known).ok, true)
  assert.equal(intake({ ...base, website: 'https://www.alpha.com/parties' }, known).why, 'already on the tracker')
  assert.equal(intake({ ...base, name: 'Bravo Lanes' }, known).why, 'already on the tracker')
  assert.equal(intake({ ...base, name: 'Topgolf Austin' }, known).ok, false)
  assert.equal(intake({ ...base, type: 'VR arcade' }, known).ok, false)
  assert.equal(intake({ ...base, pricesOnline: 'pdf' }, known).ok, false)
  assert.equal(intake({ ...base, chatWidget: true }, known).ok, false)
  assert.equal(intake({ ...base, email: null }, known).ok, false)
  assert.equal(intake({ ...base, email: null, contactForm: true }, known).ok, true)
  assert.equal(intake({ ...base, score: 3 }, known).ok, false)
})
