// PartyDesk outreach, run once a day by the cloud routine (Dec 9). Reads and writes files only:
// it never sends, spends or signs in. Every send it lists is held until the first send to
// strangers is approved and a sending inbox exists (venue-agent/hard-stops.md).
//
//   npx tsx scripts/outreach-daily.ts build [YYYY-MM-DD]      refresh leads.json and leads.md from the emails file
//   npx tsx scripts/outreach-daily.ts found <candidates.json> [date]   add found venues that fit
//   npx tsx scripts/outreach-daily.ts reply <slug> <reply.txt> [date]   log an owner reply and draft an answer for a person
//   npx tsx scripts/outreach-daily.ts simulate [days]          dry run on a copy: approved sends, made-up replies
//
// OUTREACH_DIR picks the folder (default /mnt/project-files/venue-agent).
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  applyEvent,
  firstSends,
  foundLead,
  funnel,
  intake,
  mergeLeads,
  parseDoNotContact,
  parseOutreachEmails,
  planDay,
  STAGES,
  type Action,
  type Candidate,
  type Lead,
} from '../src/lib/venue-agent/leads'

const DIR = process.env.OUTREACH_DIR ?? '/mnt/project-files/venue-agent'
const file = (n: string) => join(DIR, n)
const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Chicago' })

function load(): Lead[] {
  return existsSync(file('leads.json')) ? (JSON.parse(readFileSync(file('leads.json'), 'utf8')) as Lead[]) : []
}
function dnc(): Set<string> {
  return existsSync(file('do-not-contact.md')) ? parseDoNotContact(readFileSync(file('do-not-contact.md'), 'utf8')) : new Set()
}
// Sends stay held until both are true; the file is written only by a person, on Alex's yes.
function sendsApproved(): boolean {
  return existsSync(file('sends-approved.txt')) && /^approved by alex on \d{4}-\d{2}-\d{2}/im.test(readFileSync(file('sends-approved.txt'), 'utf8'))
}

function describe(a: Action, byslug: Map<string, Lead>): string {
  const l = byslug.get(a.slug)!
  const name = `${l.name} (${l.place})`
  switch (a.kind) {
    case 'answer-reply':
      return `Answer ${name}'s reply of ${a.replyOn} (${a.replyKind}): a draft waits in reply-drafts.md for a person.`
    case 'release-hold':
      return `${name}: its hold date has come. Refresh its demo and move it back to ready.`
    case 'follow-up':
      return `Follow-up ${a.n} to ${name} at ${a.to}${a.heldBy ? `. HELD: ${a.heldBy}` : ''}`
    case 'refresh-and-send-first':
      return `Re-read ${name}'s site, check every demo price (rule 10), then first email ${a.channel === 'form' ? 'through its contact form' : `to ${a.to}`}${a.heldBy ? `. HELD: ${a.heldBy}` : ''}`
  }
}

function write(leads: Lead[], on: string): Action[] {
  writeFileSync(file('leads.json'), JSON.stringify(leads, null, 1) + '\n')
  const f = funnel(leads)
  const plan = planDay(leads, on, { sendsApproved: sendsApproved(), doNotContact: dnc() })
  const byslug = new Map(leads.map((l) => [l.slug, l]))
  const rows = leads.map(
    (l) => `| ${l.name} | ${l.place} | ${l.stage}${l.holdUntil ? ` until ${l.holdUntil}` : ''} | ${l.channel === 'email' ? l.to : l.channel === 'form' ? 'contact form' : 'none'} | ${l.cell ?? ''} | ${l.firstSentOn ?? ''} | ${l.followUpsSent} | ${l.replies.length} |`,
  )
  const md = [
    '# PartyDesk leads',
    '',
    `Built by scripts/outreach-daily.ts on ${on}. Written by the daily run; edit the emails file or log events through the script, not this page.`,
    '',
    `Sends: ${sendsApproved() ? 'approved' : 'NOT approved. Every send below is held (hard-stops.md: sending domain and inbox, first send to strangers).'}`,
    '',
    'Funnel: ' + STAGES.map((s) => `${s} ${f[s]}`).join(', ') + `. First emails sent: ${firstSends(leads)}.`,
    '',
    `## Today's plan (${on})`,
    '',
    ...(plan.length ? plan.map((a) => `- ${describe(a, byslug)}`) : ['- Nothing due.']),
    '',
    '## Every lead',
    '',
    '| Venue | Place | Stage | Reaches them by | Cell | First email | Follow-ups | Replies |',
    '|---|---|---|---|---|---|---|---|',
    ...rows,
    '',
  ].join('\n')
  writeFileSync(file('leads.md'), md)
  return plan
}

function writeDrafts(leads: Lead[]) {
  const waiting = leads.flatMap((l) => l.replies.filter((r) => r.waitsForPerson && !r.handled).map((r) => ({ l, r })))
  const md = [
    '# Reply drafts waiting for a person',
    '',
    'Through the first 40 sends a person answers every owner reply (decision 87). Each draft is a starting point, never sent as it stands. A "no" is never answered: it goes on do-not-contact.md the same day.',
    '',
    ...(waiting.length
      ? waiting.flatMap(({ l, r }) => [
          `## ${l.name} (${l.place}), reply of ${r.on}: ${r.kind}`,
          '',
          'They wrote:',
          '```',
          r.said,
          '```',
          r.draft ? `Draft answer. Subject: ${r.draft.subject}` : 'No draft: this one needs a person to write from scratch.',
          ...(r.draft ? ['```', r.draft.text, '```'] : []),
          `Why: ${r.why}`,
          '',
        ])
      : ['None waiting.', '']),
  ].join('\n')
  writeFileSync(file('reply-drafts.md'), md)
}

const [cmd, a1, a2, a3] = process.argv.slice(2)
if (cmd === 'build') {
  const on = a1 ?? today()
  const fresh = parseOutreachEmails(readFileSync(file('outreach-emails.md'), 'utf8'))
  const leads = mergeLeads(fresh, load())
  const plan = write(leads, on)
  writeDrafts(leads)
  console.log(JSON.stringify({ on, leads: leads.length, funnel: funnel(leads), firstSends: firstSends(leads), plan: plan.length, held: plan.filter((p) => 'heldBy' in p && p.heldBy).length }))
} else if (cmd === 'found') {
  const on = a2 ?? today()
  const leads = load()
  const cands = JSON.parse(readFileSync(a1, 'utf8')) as Candidate[]
  const hosts = new Set<string>()
  for (const l of leads) for (const h of l.history) {
    const m = /(https?:\/\/[^\s,]+)/.exec(h.what)
    if (m) hosts.add(new URL(m[1]).hostname.replace(/^www\./, ''))
  }
  const known = { hosts, names: new Set(leads.map((l) => l.name.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim())), doNotContact: dnc() }
  const out: { name: string; ok: boolean; why: string }[] = []
  for (const c of cands) {
    const v = intake(c, known)
    out.push({ name: c.name, ...v })
    if (v.ok) {
      const l = foundLead(c, on, leads.length)
      leads.push(l)
      known.names.add(c.name.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim())
      known.hosts.add(new URL(c.website).hostname.replace(/^www\./, ''))
    }
  }
  write(leads, on)
  console.log(JSON.stringify(out, null, 1))
} else if (cmd === 'reply') {
  const on = a3 ?? today()
  const leads = load()
  const i = leads.findIndex((l) => l.slug === a1)
  if (i < 0) throw new Error(`no lead ${a1}`)
  leads[i] = applyEvent(leads[i], { type: 'reply', on, text: readFileSync(a2, 'utf8') }, firstSends(leads))
  write(leads, on)
  writeDrafts(leads)
  console.log(JSON.stringify({ slug: a1, stage: leads[i].stage, reply: leads[i].replies.at(-1) }, null, 1))
} else if (cmd === 'simulate') {
  // A dry run on an in-memory copy: what the next N days would do if sends were approved today.
  // Every 6th venue replies 2 days after its first email, alternating a question, a yes and a no.
  const days = Number(a1 ?? 21)
  let leads = load()
  const start = today()
  const said = ['How much is it after the free month?', "Yes, let's try it. How do we put it on our site?", 'No thanks, please take us off your list.']
  const log: string[] = []
  let replies = 0
  for (let d = 0; d < days; d++) {
    const on = new Date(Date.parse(`${start}T12:00:00Z`) + d * 86400000).toISOString().slice(0, 10)
    const plan = planDay(leads, on, { sendsApproved: true, doNotContact: new Set() })
    let firsts = 0
    let follows = 0
    for (const a of plan) {
      const i = leads.findIndex((l) => l.slug === a.slug)
      if (a.kind === 'refresh-and-send-first') {
        leads[i] = applyEvent(leads[i], { type: 'sent-first', on }, firstSends(leads))
        firsts++
      } else if (a.kind === 'follow-up') {
        leads[i] = applyEvent(leads[i], { type: 'sent-follow-up', on }, firstSends(leads))
        follows++
      } else if (a.kind === 'answer-reply') leads[i] = applyEvent(leads[i], { type: 'reply-handled', on }, firstSends(leads))
    }
    leads = leads.map((l) => {
      if (l.stage !== 'emailed' || !l.firstSentOn || l.order % 6 !== 0) return l
      const age = Math.round((Date.parse(`${on}T12:00:00Z`) - Date.parse(`${l.firstSentOn}T12:00:00Z`)) / 86400000)
      if (age !== 2) return l
      replies++
      return applyEvent(l, { type: 'reply', on, text: said[replies % 3] }, firstSends(leads))
    })
    const f = funnel(leads)
    log.push(`${on}: first emails ${firsts}, follow-ups ${follows}, replies answered ${plan.filter((p) => p.kind === 'answer-reply').length}; total sent ${firstSends(leads)}, replied ${f.replied}, do-not-contact ${f['do-not-contact']}, still ready ${f.ready}`)
  }
  console.log(log.join('\n'))
} else {
  console.log('usage: build | found <file> | reply <slug> <file> | simulate [days]')
}
