import type { Metadata } from 'next'
import Link from 'next/link'
import Image from 'next/image'
import { VENUE } from '@/lib/venue'

// Ad landing page for company / team party traffic outside the December rush
// (January team kickoffs, client nights, "we never did a holiday party" groups).
// Same job as /holiday: corporate groups convert by quote, so the CTA is the
// inquiry form prefilled to CORPORATE plus the phone number. Matching the ad's
// own words here is the point of the page: the click should land on the same
// promise it clicked on.

export const metadata: Metadata = {
  title: 'Team Parties at Whitetail Ridge Golf Dome — Oswego, IL',
  description:
    'Winter team parties under the dome: heated Trackman bays, games anyone can play, food and a full bar, for teams of 10 to 200. Custom quote back in one business day.',
}

export default function TeamLanding() {
  return (
    <main className="flex-1">
      <section className="relative overflow-hidden bg-brand-dark text-white">
        <Image
          src="/images/hero-dome.jpg"
          alt="Company group playing in the hitting bays at Whitetail Ridge Golf Dome"
          fill
          priority
          className="object-cover object-center opacity-45"
          sizes="100vw"
        />
        <div className="absolute inset-0 bg-gradient-to-b from-brand-dark/80 via-brand-dark/60 to-brand-dark" />
        <div className="relative mx-auto max-w-3xl px-6 py-16 text-center sm:py-24">
          <p className="inline-flex items-center gap-2 rounded-full bg-white/10 px-3 py-1 text-sm font-medium text-brand backdrop-blur">
            🏌️ Team parties · Oswego, IL
          </p>
          <h1 className="mt-6 text-4xl font-extrabold leading-tight sm:text-5xl">
            Team parties in Oswego <span className="text-accent">this winter.</span>
          </h1>
          <p className="mx-auto mt-6 max-w-xl text-lg text-white/85">
            We handle the bays, the food and the bar, so your team just shows up and plays.
            Games anyone can play, room for 10 to 200. Tell us your headcount and we&apos;ll
            send a custom quote within one business day.
          </p>
          <div className="mt-8 flex flex-wrap items-center justify-center gap-4">
            <Link
              href="/inquire?eventType=CORPORATE"
              className="rounded-full bg-accent px-8 py-4 text-lg font-bold text-ink shadow-lg transition hover:bg-accent-dark hover:text-ink"
            >
              Get my quote →
            </Link>
            <a
              href={`tel:${VENUE.phoneDigits}`}
              className="text-sm font-medium text-white/90 underline-offset-4 hover:underline"
            >
              or call {VENUE.phone}
            </a>
          </div>
          <p className="mt-4 text-sm text-white/70">
            ✓ Takes a minute · ✓ No commitment · ✓ Quote back in one business day
          </p>
        </div>
      </section>

      <section className="mx-auto max-w-3xl px-6 py-12">
        <div className="grid gap-6 sm:grid-cols-3">
          {[
            ['🏢', 'Built for groups', '30 heated Trackman bays hold up to 120 golfers, plus room for 80 more food-and-drink guests. Take over a section, or the building.'],
            ['🕹️', 'No golfers required', 'Virtual courses, closest-to-the-pin and party games with clubs and unlimited balls included. The non-golfers usually have the most fun.'],
            ['🍸', 'Food & bar handled', 'Buffets, platters, and drink packages from soft drinks to a hosted premium bar, served to your bays by your own server.'],
          ].map(([icon, title, body]) => (
            <div key={title} className="rounded-2xl bg-surface p-6 shadow-sm ring-1 ring-white/10">
              <div className="text-3xl">{icon}</div>
              <h2 className="mt-3 font-bold text-brand">{title}</h2>
              <p className="mt-2 text-sm text-foreground/70">{body}</p>
            </div>
          ))}
        </div>

        <div className="mt-10 rounded-2xl bg-surface p-8 text-center shadow-sm ring-1 ring-white/10">
          <h2 className="text-2xl font-bold text-brand">Kickoffs, client nights, team wins</h2>
          <p className="mx-auto mt-2 max-w-md text-foreground/70">
            Send us a rough headcount and a few dates that work. We&apos;ll build the night
            around your budget and hold the bays for you.
          </p>
          <Link
            href="/inquire?eventType=CORPORATE"
            className="mt-6 inline-block rounded-full bg-accent px-8 py-4 text-lg font-bold text-ink shadow transition hover:bg-accent-dark"
          >
            Start my quote →
          </Link>
          <p className="mt-4 text-sm text-foreground/50">
            Prefer to talk? <a href={`tel:${VENUE.phoneDigits}`} className="font-semibold text-brand hover:underline">{VENUE.phone}</a> · {VENUE.address}
          </p>
        </div>
      </section>
    </main>
  )
}
