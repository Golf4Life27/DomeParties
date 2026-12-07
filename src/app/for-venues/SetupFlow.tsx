'use client'

import { useMemo, useState } from 'react'
import { planOffers, type PlanId } from '@/lib/venue-agent/plans'
import VenueChat from '../VenueChat'
import type { VenueProfile } from '@/lib/venue-agent/profile'

// Setup in three short steps: give your website, check what we found, try it.
// The owner never fills in a form beyond two boxes; everything else is read
// from their own site and only needs a yes or a quick fix. If their site won't
// let us read it (or they have none), they paste their party page or price
// list, or upload a PDF of it, and get the same draft.

type Draft = { profile: VenueProfile; unsure: string[]; sources: string[]; manyLocations?: boolean; locations?: { url: string; name: string }[] }
const DAYS: [keyof VenueProfile['hours'], string][] = [
  ['mon', 'Mon'],
  ['tue', 'Tue'],
  ['wed', 'Wed'],
  ['thu', 'Thu'],
  ['fri', 'Fri'],
  ['sat', 'Sat'],
  ['sun', 'Sun'],
]

function money(p: VenueProfile, n: number) {
  return new Intl.NumberFormat(p.locale, { style: 'currency', currency: p.currency }).format(n)
}

function priceLine(p: VenueProfile, pkg: VenueProfile['packages'][number]) {
  const pr = pkg.pricing
  if (!pkg.priceListed) return 'no price on your site yet: type one in, or we’ll offer guests a quote from you'
  const per = pr.type === 'flat' ? 'flat' : pr.type === 'per_person' ? 'per guest' : `per ${p.unit.singular} per hour`
  return `${money(p, pr.amount)} ${per}${pr.peakAmount != null ? ` (${money(p, pr.peakAmount)} peak)` : ''}`
}

export default function SetupFlow({ origin }: { origin: string }) {
  const [website, setWebsite] = useState('')
  const [email, setEmail] = useState('')
  const [pasteMode, setPasteMode] = useState(false)
  const [pasted, setPasted] = useState('')
  const [pdf, setPdf] = useState<{ name: string; base64: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [draft, setDraft] = useState<Draft | null>(null)
  const [profile, setProfile] = useState<VenueProfile | null>(null)
  const [plan, setPlan] = useState<PlanId>('pro')
  const [name, setName] = useState('')
  const [fixes, setFixes] = useState('')
  const [placePage, setPlacePage] = useState('')
  const [done, setDone] = useState<string | null>(null)
  const extra = useMemo(() => ({ profile }), [profile])

  // site: a chain owner's own location page, picked after a read of a page that covers every location.
  async function read(site?: string) {
    setBusy(true)
    setError(null)
    try {
      if (site != null) setWebsite(site)
      const body = pasteMode && site == null
        ? { website: website || null, email: email || null, text: pasted || null, pdfBase64: pdf?.base64 ?? null }
        : { website: site ?? website, email: email || null }
      const r = await fetch('/api/venue-agent/draft', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      const j = await r.json()
      if (!r.ok) {
        if (j.canPaste && !pasteMode) {
          setPasteMode(true)
          throw new Error('Your website didn’t let us read it. No problem: paste your party page or price list below, or upload a PDF of it, and we’ll do the rest.')
        }
        throw new Error(j.error ?? 'Something went wrong.')
      }
      setDraft(j)
      setProfile(j.profile)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Something went wrong.')
    } finally {
      setBusy(false)
    }
  }

  async function goLive() {
    if (!profile) return
    setBusy(true)
    setError(null)
    try {
      const r = await fetch('/api/venue-agent/signup', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ profile, name, email, plan, fixes }),
      })
      const j = await r.json()
      if (!r.ok) throw new Error(j.error ?? 'Something went wrong.')
      setDone(j.demo ? 'This is a demo copy, so nothing was sent. On the real site, this is where you’re done.' : 'You’re in. We’ll email you within a day once your chat is switched on.')
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Something went wrong.')
    } finally {
      setBusy(false)
    }
  }

  const set = (patch: Partial<VenueProfile>) => profile && setProfile({ ...profile, ...patch })

  if (!draft || !profile) {
    return (
      <form
        className="sf-card"
        onSubmit={(e) => {
          e.preventDefault()
          void read()
        }}
      >
        <h3>Step 1: {pasteMode ? 'your parties and prices' : 'your website'}</h3>
        <p>
          {pasteMode
            ? 'Paste your party page or price list, or upload it as a PDF. We set up your chat from it.'
            : 'That’s all we need. We read your site and set up your chat for you.'}
        </p>
        <label>
          Website{pasteMode ? ' (if you have one)' : ''}
          <input value={website} onChange={(e) => setWebsite(e.target.value)} placeholder="yourvenue.com" required={!pasteMode} />
        </label>
        {pasteMode && (
          <>
            <label>
              Your party page or price list
              <textarea
                value={pasted}
                onChange={(e) => setPasted(e.target.value)}
                rows={10}
                maxLength={40000}
                placeholder="Copy everything from your parties page, price list or menu and paste it here."
              />
            </label>
            <label>
              Or upload a PDF
              <input
                type="file"
                accept="application/pdf"
                onChange={(e) => {
                  const f = e.target.files?.[0]
                  if (!f) return setPdf(null)
                  if (f.size > 3 * 1024 * 1024) {
                    setError('That PDF is too big. Try one under 3 MB.')
                    return setPdf(null)
                  }
                  const fr = new FileReader()
                  fr.onload = () => setPdf({ name: f.name, base64: String(fr.result).split(',')[1] ?? '' })
                  fr.readAsDataURL(f)
                }}
              />
            </label>
            {pdf && <p>Added {pdf.name}</p>}
          </>
        )}
        <label>
          Your email
          <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@yourvenue.com" />
        </label>
        <button type="submit" disabled={busy || (pasteMode ? !pasted.trim() && !pdf : website.trim().length < 4)}>
          {busy ? (pasteMode ? 'Reading what you gave us… about a minute' : 'Reading your website… about a minute') : 'Set up my chat'}
        </button>
        {!pasteMode && (
          <p>
            <button type="button" className="sf-link" onClick={() => setPasteMode(true)}>
              No website, or it won’t load? Paste your prices instead
            </button>
          </p>
        )}
        {error && <p className="sf-error">{error}</p>}
      </form>
    )
  }

  const p = profile
  // The picker above stands in for the draft's line asking a chain's owner for their location's page.
  const shownUnsure = draft.manyLocations ? draft.unsure.filter((u) => !u.startsWith('Your website lists more than one location')) : draft.unsure
  const snippet = `<script src="${origin}/venue-chat.js?venue=${p.slug}" async></script>`

  return (
    <div className="sf-grid">
      <div className="sf-card">
        <h3>Step 2: check what we found</h3>
        <p>Fix anything that’s off. Everything your chat says comes from this.</p>
        {draft.manyLocations && (
          <div className="sf-unsure" data-locations style={{ paddingLeft: 10, marginBottom: 10 }}>
            <strong>Which location is yours?</strong> The page you gave covers {(draft.locations?.length ?? 0) > 1 ? `all ${draft.locations!.length} of your locations` : 'more than one location'}, so we only read the pages every location shares. Pick yours, or give its web page, to read its own prices.
            {(draft.locations?.length ?? 0) > 0 && (
              <span style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 6 }}>
                {draft.locations!.map((pl) => (
                  <button key={pl.url} type="button" disabled={busy} onClick={() => void read(pl.url)}>
                    {pl.name}
                  </button>
                ))}
              </span>
            )}
            <span style={{ display: 'flex', gap: 6, marginTop: 6 }}>
              <input value={placePage} onChange={(e) => setPlacePage(e.target.value)} placeholder="yourvenue.com/your-city" aria-label="Your location’s web page" />
              <button type="button" disabled={busy || placePage.trim().length < 4} onClick={() => void read(placePage.trim())}>
                {busy ? 'Reading… about a minute' : 'Read it'}
              </button>
            </span>
          </div>
        )}
        <label>
          Venue name
          <input value={p.name} onChange={(e) => set({ name: e.target.value })} />
        </label>
        <label>
          How many {p.unit.plural} do you have?
          <input
            className="sf-num"
            type="number"
            min={1}
            step={1}
            value={p.unit.count ?? ''}
            placeholder="Not on your site"
            onChange={(e) => set({ unit: { ...p.unit, count: e.target.value ? Math.max(1, Math.round(Number(e.target.value) || 1)) : null } })}
          />
        </label>
        <label>
          Most guests per {p.unit.singular}
          <input
            className="sf-num"
            type="number"
            min={1}
            step={1}
            value={p.unit.guestsPerUnit}
            onChange={(e) => set({ unit: { ...p.unit, guestsPerUnit: Math.max(1, Math.round(Number(e.target.value) || 1)) } })}
          />
        </label>
        <label>
          Where guests book a party
          <input value={p.booking.partyUrl ?? ''} onChange={(e) => set({ booking: { ...p.booking, partyUrl: e.target.value || null } })} placeholder="No booking page found: we'll send leads to your email" />
        </label>
        <label>
          Leads go to
          <input value={p.handoff.email ?? ''} onChange={(e) => set({ handoff: { ...p.handoff, email: e.target.value || null } })} />
        </label>
        <h4>Hours</h4>
        <ul className="sf-list">
          {DAYS.map(([d, label]) => (
            <li key={d}>
              <span>{label}</span> {!p.hoursListed ? 'not on your site' : (p.hours[d] ?? []).length ? (p.hours[d] ?? []).map((w) => `${w.open}–${w.close}`).join(', ') : 'closed'}
            </li>
          ))}
        </ul>
        <h4>Party packages</h4>
        <ul className="sf-list">
          {p.packages.map((pkg, i) => (
            <li key={pkg.id}>
              <span>{pkg.name}</span> {pkg.durationMinutes / 60} h, {pkg.minGuests}–{pkg.maxGuests} guests,{' '}
              <input
                className="sf-num"
                type="number"
                min={0}
                step="0.01"
                value={pkg.priceListed ? pkg.pricing.amount : ''}
                aria-label={`${pkg.name} price`}
                onChange={(e) => {
                  const packages = [...p.packages]
                  packages[i] = { ...pkg, priceListed: e.target.value !== '', pricing: { ...pkg.pricing, amount: Number(e.target.value) || 0 } }
                  set({ packages })
                }}
              />{' '}
              <small>{priceLine(p, pkg)}</small>
            </li>
          ))}
        </ul>
        {shownUnsure.length > 0 && (
          <>
            <h4>We couldn’t find these on your site</h4>
            <ul className="sf-unsure">
              {shownUnsure.map((u, i) => (
                <li key={i}>{u}</li>
              ))}
            </ul>
          </>
        )}
        <label>
          Anything else we should fix? One sentence is fine.
          <textarea value={fixes} onChange={(e) => setFixes(e.target.value)} rows={2} />
        </label>
      </div>

      <div>
        <div className="sf-card">
          <h3>Step 3: try it as a guest</h3>
          <p>Ask what a guest would ask at 11pm. Nothing is sent to anyone.</p>
          <VenueChat key={JSON.stringify(p).length} venueName={p.name} welcome={`Hi! Planning a party at ${p.name}? Tell me the date and how many people.`} endpoint="/api/venue-agent/demo" extra={extra} />
        </div>
        <div className="sf-card">
          <h3>Step 4: switch it on</h3>
          {done ? (
            <>
              <p>{done}</p>
              <p>Paste this one line on your website, or forward it to whoever runs your site. We can install it for you too.</p>
              <pre className="sf-code">{snippet}</pre>
            </>
          ) : (
            <>
              {profile &&
                planOffers(profile.currency, profile.locale).map((o) => (
                  <label key={o.id}>
                    <input type="radio" name="plan" checked={plan === o.id} onChange={() => setPlan(o.id)} /> <strong>{o.name}: {o.price}.</strong> {o.line}
                  </label>
                ))}
              <label>
                Your name
                <input value={name} onChange={(e) => setName(e.target.value)} />
              </label>
              <label>
                Your email
                <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} />
              </label>
              <button type="button" disabled={busy || !name.trim() || !email.trim()} onClick={() => void goLive()}>
                Start my free month
              </button>
            </>
          )}
          {error && <p className="sf-error">{error}</p>}
        </div>
      </div>
    </div>
  )
}
