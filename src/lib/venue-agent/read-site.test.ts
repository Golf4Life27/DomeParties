import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cfDecode, htmlToText, linksIn, normaliseUrl, SiteError, tooThinToDraft, bookingHostsIn, pdfLinksIn, rankedPdfLinksIn, linkScore, otherLanguage, pageKey, calendarArchive, otherBranch, oneEventPage, postListing, placeWords, unanchoredCopy, locationName, offTopicPage } from './read-site'

test('website addresses: plain names work, anything not a public site is refused', () => {
  assert.equal(normaliseUrl('example.com').toString(), 'https://example.com/')
  assert.equal(normaliseUrl('http://example.com/parties#top').toString(), 'http://example.com/parties')
  for (const bad of ['ftp://example.com', 'http://127.0.0.1', 'http://10.0.0.5/admin', 'localhost', 'http://user:pw@example.com', 'http://example.com:8080', 'not a url at all']) {
    assert.throws(() => normaliseUrl(bad), SiteError, bad)
  }
})

test('pages become plain text, without scripts or styles', () => {
  const t = htmlToText('<style>p{}</style><h1>Parties</h1><p>Kids &amp; adults</p><script>alert(1)</script><p>From $20</p>')
  assert.equal(t, 'Parties\nKids & adults\nFrom $20')
})

test('links are kept with their text, resolved against the page', () => {
  const links = linksIn('<a href="/birthday-parties">Birthday <b>Parties</b></a><a href="https://book.example.net/x">Book</a>', new URL('https://venue.example.com/'))
  assert.deepEqual(
    links.map((l) => [l.url.toString(), l.text]),
    [
      ['https://venue.example.com/birthday-parties', 'Birthday Parties'],
      ['https://book.example.net/x', 'Book'],
    ],
  )
})

test('reads email addresses that Cloudflare hides on the page', () => {
  const email = 'events@example.com'
  const key = 0x5a
  const hex = key.toString(16) + [...email].map((c) => (c.charCodeAt(0) ^ key).toString(16).padStart(2, '0')).join('')
  assert.equal(cfDecode(hex), email)
  const html = `<p>Email <a href="/cdn-cgi/l/email-protection" class="__cf_email__" data-cfemail="${hex}">[email&#160;protected]</a> today</p>`
  assert.match(htmlToText(html), /Email events@example\.com today/)
  assert.equal(cfDecode('zz'), null)
})

test('a site that only draws its pages in the browser is too thin to draft from', () => {
  const shell = htmlToText('<html><head><title>Smash - Home</title><script>window.__STATE__={}</script></head><body><div id="app"></div></body></html>')
  assert.equal(tooThinToDraft([{ text: shell }]), true)
  const real = 'Birthday parties: 90 minutes in a private room, pizza and soda, $199.99 for up to 10 guests. Extra guests $15 each. Open Monday to Friday 12pm to 8pm, weekends 10am to 8pm. A $50 deposit holds your date and comes off the balance on the day. Book three to four weeks ahead. Grip socks are included for every jumper and are theirs to keep.'
  assert.equal(tooThinToDraft([{ text: real }]), false)
})

test('a booking tool embedded or linked from another site is noted, so a no-price draft asks the owner to paste', () => {
  const base = new URL('https://funpark.example/birthdays/')
  const html = `
    <iframe src="https://fsp-widgets.web.app/embed/party"></iframe>
    <iframe src="/our-own-map"></iframe>
    <noscript><iframe src="https://www.googletagmanager.com/ns.html?id=GTM-X"></iframe></noscript>
    <iframe src="https://www.youtube.com/embed/abc"></iframe>
    <a href="https://funpark.bookingzone.com/rc/plans">Book a party</a>
    <a href="https://www.facebook.com/funpark">Facebook</a>`
  assert.deepEqual(bookingHostsIn(html, base).sort(), ['fsp-widgets.web.app', 'funpark.bookingzone.com'])
  assert.deepEqual(bookingHostsIn('<a href="/parties">Parties</a>', base), [])
})

test('party and price PDFs are picked up, even on the site builder\'s file host; other PDFs are not', () => {
  const html = `
    <a href="/files/2026-Birthday-Party-Packages.pdf">Download</a>
    <a href="https://irp.cdn-website.com/abc/files/uploaded/menu.pdf">Party Menu</a>
    <a href="/files/waiver.pdf">Waiver</a>
    <a href="/files/employment-application.pdf">Apply</a>
    <a href="/parties">Parties</a>`
  const got = pdfLinksIn(html, new URL('https://funpark.example.com/')).map((u) => u.toString())
  assert.deepEqual(got, ['https://funpark.example.com/files/2026-Birthday-Party-Packages.pdf', 'https://irp.cdn-website.com/abc/files/uploaded/menu.pdf'])
})

test('the party packages PDF is ranked ahead of menus and event-space sheets', () => {
  const html = `
    <a href="/wp-content/uploads/Holiday-Menu-2026.pdf">Holiday Menu</a>
    <a href="/wp-content/uploads/Event-Spaces.pdf">Event Spaces</a>
    <a href="/wp-content/uploads/2026/03/Pricing-Packages.pdf">Pricing Packages</a>
    <a href="/wp-content/uploads/Birthday-Waiver.pdf">Birthday waiver</a>`
  const got = rankedPdfLinksIn(html, new URL('https://golf.example.com/')).map((r) => [r.url.pathname.split('/').pop(), r.score])
  assert.deepEqual(got[0], ['Pricing-Packages.pdf', 8])
  assert.deepEqual(got[1][0], 'Event-Spaces.pdf')
  assert.ok((got.find((g) => g[0] === 'Holiday-Menu-2026.pdf')?.[1] as number) < 0)
  assert.ok((got.find((g) => g[0] === 'Birthday-Waiver.pdf')?.[1] as number) < 0)
})

test('link ranking: party, private event and package pages come before hours, leagues and blogs', () => {
  const links = [
    ['Hours', '/hours/'],
    ['Leagues', '/tennis-leagues/'],
    ['Pricing', '/pricing/'],
    ['VIEW PACKAGE', '/premiumpackage'],
    ['Private Events', '/private/'],
    ['Parties & Events', '/parties-events/'],
    ['Team Building', '/teambuilding'],
    ['Our Teams', '/pickleball-team/'],
  ]
  const ranked = [...links].sort((a, b) => linkScore(b[0], b[1]) - linkScore(a[0], a[1])).map((l) => l[1])
  assert.deepEqual(ranked.slice(0, 2).sort(), ['/parties-events/', '/private/'])
  assert.ok(ranked.indexOf('/premiumpackage') < ranked.indexOf('/pricing/'))
  assert.ok(ranked.indexOf('/teambuilding') < ranked.indexOf('/hours/'))
  assert.ok(linkScore('Leagues', '/tennis-leagues/') < 0)
  assert.ok(linkScore('Our Teams', '/pickleball-team/') < 0)
  assert.ok(linkScore('Team Building', '/teambuilding') >= 4)
})


test('bowling, banquet and pricing pages are worth opening (Nov 19: 3 of 10 setups missed them)', () => {
  assert.ok(linkScore('Pricing', '/pricing/') >= 3)
  assert.ok(linkScore('Bowling', '/bowling') >= 3)
  assert.ok(linkScore('Banquet Hall', '/banquet') >= 3)
  assert.ok(linkScore('Pricing', '/pricing/') > linkScore('Hours', '/hours'))
})

test('translated copies of a site are skipped, country paths are not (Nov 20: T-Shotz spent its pages on /pt-pt/ and /nl/)', () => {
  assert.equal(otherLanguage('/pt-pt/parties', '/'), true)
  assert.equal(otherLanguage('/nl/', '/'), true)
  assert.equal(otherLanguage('/us/mo/springfield', '/'), false)
  assert.equal(otherLanguage('/de/feiern', '/de/'), false)
  assert.equal(otherLanguage('/parties', '/'), false)
})

test('links with unquoted addresses are found (minified sites, Castle Fun Center Nov 29)', () => {
  const base = new URL('https://thecastlefuncenter.com/')
  const html = `<li><a\nhref=https://thecastlefuncenter.com/birthday-party-packages/ >Birthday Party Packages</a></li>
    <a href=/parties-groups/>Parties / Groups</a><a class=x href="/faqs/">FAQs</a><a href=#top>Top</a>`
  const got = linksIn(html, base).map((l) => [l.url.pathname, l.text])
  assert.deepEqual(got, [
    ['/birthday-party-packages/', 'Birthday Party Packages'],
    ['/parties-groups/', 'Parties / Groups'],
    ['/faqs/', 'FAQs'],
  ])
  assert.deepEqual(bookingHostsIn('<iframe src=https://book.roller.app/x width=600></iframe>', base), ['book.roller.app'])
})

test('one key per page: www, case, trailing slash and photo or tracking parameters are the same page', () => {
  const k = (s: string) => pageKey(new URL(s))
  assert.equal(k('https://www.triadlanes.com/Events-Parties/Birthday-Parties'), k('https://triadlanes.com/events-parties/birthday-parties/'))
  assert.equal(k('https://shooterspub.squarespace.com/lanes?itemId=on7dy9i1'), k('https://shooterspub.squarespace.com/lanes'))
  assert.equal(k('https://x.com/parties?utm_source=fb'), k('https://x.com/parties'))
  assert.notEqual(k('https://x.com/page?id=parties'), k('https://x.com/page?id=pricing'))
  assert.notEqual(k('https://x.com/parties'), k('https://x.com/pricing'))
})

test('event calendars are not party pages, and dated event and archive pages are never read (Birdie Boyz Nov 29: 4 of 8 reads)', () => {
  const cal = (s: string) => calendarArchive(new URL(s, 'https://www.birdieboyzindoorgolf.com/'))
  assert.ok(cal('/events-calendar/eventdetail/269/-/halloween'))
  assert.ok(cal('/events-calendar/eventdetail/482/-/halloween-scramble'))
  assert.ok(cal('/events-calendar/eventsbyyear/2026/-'))
  assert.ok(cal('/events-calendar/monthcalendar/2026/10/-'))
  assert.ok(cal('/events/2026/10/'))
  assert.ok(cal('/events/?month=2026-10'))
  assert.ok(cal('/calendar/2026-10-31'))
  assert.ok(cal('/events/list/?tribe-bar-date=2026-10-31'))
  // Real party and event pages are still read.
  for (const p of ['/events-calendar', '/private-events', '/events', '/birthday-parties', '/event-packages', '/rates', '/group-events/corporate'])
    assert.equal(cal(p), false, p)
  // The calendar itself may be read when nothing better is left, but its links are not followed.
  assert.ok(linkScore('Events Calendar', '/events-calendar') < 4)
  assert.ok(linkScore('Rates', '/rates') > linkScore('Events Calendar', '/events-calendar'))
  assert.ok(linkScore('Private Events', '/private-events') >= 4)
  assert.ok(linkScore('Events', '/events') >= 4)
})

test('a chain\'s other locations are not read when the owner started at their own (Craft Axe Springfield, Dec 2: 4 of 8 reads)', () => {
  const u = (p: string) => new URL(p, 'https://craftaxethrowing.com/')
  const start = u('/us/mo/springfield')
  const known = [start, u('/us/mo/springfield/parties-and-events'), u('/us/mo/springfield/faq')]
  for (const p of ['/us/nc/graham/parties-and-events', '/us/ne/omaha/parties-and-events', '/us/sc/fort-mill/parties-and-events', '/us/sc/columbia/faq'])
    assert.ok(otherBranch(u(p), start, known), p)
  // Our own location's pages and the chain's own top-level pages are still read.
  for (const p of ['/us/mo/springfield/birthday-club', '/us/mo/springfield/parties-and-events', '/parties-and-events', '/pricing'])
    assert.equal(otherBranch(u(p), start, known), false, p)
  // From the chain's home page no location is closer than another, so none is dropped.
  const home = u('/')
  assert.equal(otherBranch(u('/us/ne/omaha/parties-and-events'), home, [home, u('/us/mo/springfield/parties-and-events')]), false)
  // One venue's sections are not locations (Spare Time Pineville).
  const st = new URL('https://www.sparetimeentertainment.com/pineville/birthday-parties/')
  const stKnown = [st, new URL('https://www.sparetimeentertainment.com/pineville/events/')]
  for (const p of ['/pineville/events/plan-a-custom-event/', '/pineville/birthday-parties/parties/', '/birthday-parties/', '/pineville/eat-play-party-pack/'])
    assert.equal(otherBranch(new URL(p, st), st, stKnown), false, p)
  assert.ok(otherBranch(new URL('/charlotte/birthday-parties/', st), st, stKnown))
})

test('one public event\'s own page is never read (Dec 3: Royal Scot and Hub City, 4 of 8 reads each)', () => {
  const ev = (s: string) => oneEventPage(new URL(s, 'https://venue.example.com/'))
  for (const p of [
    '/event/bowling-ball-demonstrations/',
    '/event/lansing-jack-and-jill-billiards-tournament/',
    '/event/capitalcitymatch/',
    '/events/hub-city-golf-club/january-ladies-clinic-fridays-900-1000-uu',
    '/events/hub-city-golf-club/winter-junior-golf-academy-january-ages-5-7',
    '/events/venue/trivia-night-thursdays',
    '/events/venue/new-years-eve-2026',
  ])
    assert.ok(ev(p), p)
  // Party and event pages, including ones under /events/, are still read.
  for (const p of [
    '/event',
    '/event-spaces/',
    '/events',
    '/events/parties',
    '/events/birthday-parties/',
    '/events/birthday-parties/children/',
    '/events/group-events/',
    '/leagues-events/winter-league/',
    '/locations/baton-rouge/private-events/holiday-parties/',
    '/norwich-golf-news-events/christmas-parties-in-norwich-2026-city-greens-golf',
    '/your-end-of-year-party-starts-here/',
  ])
    assert.equal(ev(p), false, p)
})

test('translated copies in any language are skipped, not just the common ones (T-Shotz, Dec 4: 2 of 8 reads in Hindi)', () => {
  for (const p of ['/hi/menu', '/hi/party-event-venue-kansas-city', '/pt-pt/party-event-venue-kansas-city', '/fr-be/party-event-venue-kansas-city', '/vi/parties', '/th/', '/id/birthday'])
    assert.ok(otherLanguage(p, '/'), p)
  // A copy in the start page's own language is kept, and so is anything that isn't a language part.
  assert.equal(otherLanguage('/hi/menu', '/hi/party-event-venue-kansas-city'), false)
  for (const p of ['/us/mo/springfield', '/menu', '/events', '/Party-Event-Venue-Kansas-City', '/pineville/birthday-parties/', '/go/parties'])
    assert.equal(otherLanguage(p, '/'), false, p)
})

test('a blog\'s tag, category and list pages are never read (PKLD, Dec 4)', () => {
  const pl = (s: string) => postListing(new URL(s, 'https://www.pkldmillstone.com/'))
  for (const p of ['/newsandevents/hashtags/pickleballnearme', '/blog/tag/birthday', '/blog/category/news/', '/author/sam/', '/blog/page/2/', '/archives/2025'])
    assert.ok(pl(p), p)
  for (const p of ['/newsandevents', '/post/dink-the-halls-at-pkld-book-your-holiday-party-today', '/parties', '/tags', '/category', '/rates', '/team-building'])
    assert.equal(pl(p), false, p)
})

test('a chain\'s other cities are skipped by the city on file, even from a chain-wide start page (Craft Axe, Dec 5: 3 of 8 reads)', () => {
  assert.deepEqual(placeWords('431 S Jefferson Ave, Suite 132A, Springfield, MO 65806'), ['springfield'])
  assert.deepEqual(placeWords('100 Main St, Kansas City, MO 64108'), ['kansas-city'])
  assert.deepEqual(placeWords(''), [])
  const place = placeWords('431 S Jefferson Ave, Suite 132A, Springfield, MO 65806')
  const u = (p: string) => new URL(p, 'https://craftaxethrowing.com/')
  const start = u('/pricing')
  const known = [start, u('/parties-and-events'), u('/us/mo/springfield/parties-and-events'), u('/us/nc/graham/parties-and-events')]
  for (const p of ['/us/nc/graham/parties-and-events', '/us/ne/omaha/parties-and-events', '/us/sc/columbia/parties-and-events'])
    assert.ok(otherBranch(u(p), start, known, place), p)
  for (const p of ['/us/mo/springfield/parties-and-events', '/us/mo/springfield/faq', '/parties-and-events', '/birthday-club'])
    assert.equal(otherBranch(u(p), start, known, place), false, p)
  // Without an address nothing changes: no city is closer than another from a chain-wide page.
  assert.equal(otherBranch(u('/us/ne/omaha/parties-and-events'), start, known), false)
  // A one-venue site whose sections don't carry the city reads as before.
  const st = new URL('https://www.sparetimeentertainment.com/pineville/birthday-parties/')
  const stKnown = [st, new URL('https://www.sparetimeentertainment.com/pineville/events/')]
  assert.equal(otherBranch(new URL('https://www.sparetimeentertainment.com/birthday-parties/'), st, stKnown, placeWords('10600 Centrum Pkwy, Pineville, NC 28134')), false)
})

test('with no city known, a chain page\'s copies at each location are skipped, not read in link order (self-serve signup, Dec 6)', () => {
  const u = (p: string) => new URL(p, 'https://craftaxethrowing.com/')
  const start = u('/pricing')
  const known = [start, u('/parties-and-events'), u('/us/mo/springfield/parties-and-events'), u('/us/nc/graham/parties-and-events'), u('/us/ne/omaha/parties-and-events')]
  for (const p of ['/us/mo/springfield/parties-and-events', '/us/nc/graham/parties-and-events', '/us/sc/columbia/parties-and-events'])
    assert.ok(unanchoredCopy(u(p), start, known), p)
  // Chain-wide pages, and a page with only one other copy, are still read.
  for (const p of ['/parties-and-events', '/birthday-club', '/us/mo/springfield/faq'])
    assert.equal(unanchoredCopy(u(p), start, known), false, p)
  // With the city on file the Dec 5 rule decides instead.
  assert.equal(unanchoredCopy(u('/us/mo/springfield/parties-and-events'), start, known, ['springfield']), false)
  // A one-venue site's sections with different names are not copies (Monster Mini Golf Norwood, Surge).
  const m = (p: string) => new URL(p, 'https://monsterminigolf.com/')
  const mk = [m('/events/birthday-parties/children/'), m('/events/birthday-parties/parents/'), m('/events/birthday-parties/adults/'), m('/events/field-trips/')]
  for (const k of mk) assert.equal(unanchoredCopy(k, m('/locations/us/ma/norwood/birthday-parties'), mk), false, k.pathname)
})

test('a chain\'s skipped locations are offered to the owner by name (self-serve signup, Dec 7)', () => {
  // Link words as Craft Axe's all-locations page shows them.
  assert.equal(locationName('Springfield, MO 12 lanes · 3 session options \n$19 /person from', '/us/mo/springfield'), 'Springfield, MO')
  assert.equal(locationName('East Ridge, TN 10 lanes · 3 session options \n$20 /person from', '/us/tn/chattanooga'), 'East Ridge, TN')
  // No usable words: the name comes from the address.
  assert.equal(locationName('', '/us/tn/west-knoxville'), 'West Knoxville, TN')
  assert.equal(locationName('Book now and save on your next visit to our fun center today', '/locations/norwood'), 'Norwood')
  assert.equal(locationName('12', '/fort-mill'), 'Fort Mill')
})

test('job, team, tour, advertising and legal pages are never read; party and price pages still are (Dec 9)', () => {
  // From the Dec 8 page lists.
  for (const [t, p] of [
    ['Join Our Team', '/job-openings/'],
    ['Mission & Team', '/about-us/'],
    ['Corporate Advertising Packages', '/corporate-advertising/'],
    ['', '/meet-our-team'],
    ['', '/lets-take-a-tour'],
    ['Careers', '/careers'],
    ['Privacy Policy', '/privacy-policy'],
    ['Terms of Service', '/terms-of-service'],
    ['Book a Tour', '/book-a-tour'],
    ['Meet the Team', '/our-team'],
  ])
    assert.ok(offTopicPage(t, p), p)
  for (const [t, p] of [
    ['Team Building', '/team-building'],
    ['Parties', '/parties-and-events/'],
    ['Daily Rates & Memberships', '/rates-memberships/'],
    ['Hours / Contact Us', '/hours-contact/'],
    ['FAQ', '/faqs'],
    ['About Us', '/about-us'],
    ['Corporate Events', '/corporate-events'],
    ['Simulator Leagues', '/simulator-leagues/'],
    ['Team Parties', '/team-parties'],
    // Dec 9: City Greens' business membership card.
    ['Business Golf for your team A shared pool of hours', '/become-a-corporate-member'],
  ])
    assert.equal(offTopicPage(t, p), false, p)
  // A rates page that also lists memberships ranks with price pages, above a membership-only page and a league page.
  assert.ok(linkScore('Daily Rates & Memberships', '/rates-memberships/') >= 3)
  assert.ok(linkScore('Daily Rates & Memberships', '/rates-memberships/') > linkScore('Memberships', '/memberships'))
  assert.ok(linkScore('Memberships', '/memberships') < linkScore('Hours', '/hours'))
  assert.ok(linkScore('League Play', '/league-play') < linkScore('Hours', '/hours'))
})
