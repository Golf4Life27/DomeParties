import dns from 'node:dns/promises'
import net from 'node:net'

// Reads a venue's public website so its setup can be drafted for it. Only
// public http(s) pages, a handful of them, small and quick, and nothing on a
// private or internal address: this runs on our server, so it must never be
// pointed at anything but the open web.

const MAX_BYTES = 1_500_000
/** Nov 14: 6 pages in home page order missed party prices one click deeper on 3 of 6 venues. Now the
 *  best-scored links go first, party pages' own links are followed, and up to 8 pages are read. */
const MAX_PAGES = 8
/** Pages fetched side by side, so the extra pages add little time. */
const BATCH = 3
/** Nov 11 (1 of 3) read two whole PDFs by copying them in. Nov 13: ranking and reading one PDF by its
 *  web address got every price right on 3 of 3, but one setup took 62 seconds (line 60), and no new
 *  PDF-only venue could be found to finish the 5. Off: owners upload their PDF at setup instead. */
const READ_PDFS = false
const MAX_PDFS = 1
/** The model reads a linked PDF itself, up to 32 MB; stay under that. */
const MAX_PDF_BYTES = 30 * 1024 * 1024
/** A PDF worth reading names parties, groups or prices in its file name or link text. */
const PDF_KEYWORDS = /part(y|ies)|birthday|event|group|corporate|package|pric|rate|menu|food|field ?trip|camp|outing/i
/** Nov 19: bowling and banquet pages held the prices on 2 of 10 venues and weren't followed. */
const KEYWORDS = /part(y|ies)|birthday|event|group|corporate|package|pric|rate|cost|hour|menu|food|book|reserv|faq|league|lane|bay|simulator|team|bowl|banquet|hall|rental|room|admission/i
/** A page whose name says it lists prices. */
const PRICE_PAGE = /pric|\brates?\b|cost|admission/i

export class SiteError extends Error {}

export const READER_USER_AGENT = 'VenueSetupReader/1.0 (+drafts a booking chat setup from a public website)'

function privateAddress(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number)
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224
  }
  const v = ip.toLowerCase()
  if (v.startsWith('::ffff:')) return privateAddress(v.slice(7))
  return v === '::1' || v === '::' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe80')
}

export function normaliseUrl(input: string): URL {
  const raw = /^https?:\/\//i.test(input.trim()) ? input.trim() : `https://${input.trim()}`
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new SiteError("That doesn't look like a website address.")
  }
  if (!['http:', 'https:'].includes(url.protocol)) throw new SiteError('Only http and https websites can be read.')
  if (url.username || url.password) throw new SiteError('Website addresses with a login in them are not read.')
  if (url.port && !['80', '443'].includes(url.port)) throw new SiteError('Only standard website ports are read.')
  if (!url.hostname.includes('.') || net.isIP(url.hostname)) throw new SiteError('Use the venue’s website name, not a number address.')
  url.hash = ''
  return url
}

async function assertPublic(url: URL) {
  const addrs = await dns.lookup(url.hostname, { all: true }).catch(() => [])
  if (addrs.length === 0) throw new SiteError(`Couldn't find ${url.hostname}.`)
  if (addrs.some((a) => privateAddress(a.address))) throw new SiteError('That address is not a public website.')
}

const bare = (h: string) => h.toLowerCase().replace(/^www\./, '')
/** Same website: example.com, www.example.com and book.example.com all count. */
export function sameSite(a: string, b: string): boolean {
  const x = bare(a)
  const y = bare(b)
  return x === y || x.endsWith(`.${y}`) || y.endsWith(`.${x}`)
}

/** The first page a guest-facing address leads to. Strict about where it ends
 *  up: a venue address that now redirects to a different website (an expired
 *  domain, a closed venue) is refused rather than drafted from someone else's
 *  site, and a security wall is named as one so the owner can paste instead. */
async function fetchFirstPage(start: URL): Promise<{ url: URL; html: string } | null> {
  return fetchPage(start, true)
}

async function fetchPage(start: URL, strict = false, timeoutMs = 8000): Promise<{ url: URL; html: string } | null> {
  let url = start
  for (let hop = 0; hop < 4; hop++) {
    await assertPublic(url)
    const res = await fetch(url, {
      redirect: 'manual',
      headers: { 'user-agent': READER_USER_AGENT, accept: 'text/html' },
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location')
      if (!loc) return null
      const next = normaliseUrl(new URL(loc, url).toString())
      if (strict && !sameSite(next.hostname, start.hostname)) {
        throw new SiteError(
          `${start.hostname} now leads to a different website (${next.hostname}). If your venue has a new address, use that, or paste your party page instead.`,
        )
      }
      url = next
      continue
    }
    if (strict && [401, 403, 429, 503].includes(res.status)) {
      throw new SiteError(`${start.hostname}'s security settings won't let us read it. Paste your party page or upload a PDF of it instead.`)
    }
    // A page the site was too busy to send (often after three asked at once) is worth one more try.
    if ([403, 429, 503].includes(res.status)) throw new Error(`busy ${res.status}`)
    if (!res.ok || !(res.headers.get('content-type') ?? '').includes('html')) return null
    const reader = res.body?.getReader()
    if (!reader) return null
    const chunks: Uint8Array[] = []
    let size = 0
    while (size < MAX_BYTES) {
      const { done, value } = await reader.read()
      if (done) break
      chunks.push(value)
      size += value.length
    }
    await reader.cancel().catch(() => {})
    return { url, html: new TextDecoder().decode(Buffer.concat(chunks)) }
  }
  return null
}

const decode = (s: string) =>
  s
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))

// Many venue sites sit behind Cloudflare, which hides email addresses on the
// page as a hex string ("[email protected]" in plain text). The encoding is a
// one-byte XOR, so the address can be read back the way the browser does.
export function cfDecode(hex: string): string | null {
  if (!/^[0-9a-f]{4,}$/i.test(hex) || hex.length % 2) return null
  const key = parseInt(hex.slice(0, 2), 16)
  let out = ''
  for (let i = 2; i < hex.length; i += 2) out += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16) ^ key)
  return /^[^\s@<>]+@[^\s@<>]+\.[a-z]{2,}$/i.test(out) ? out : null
}

function unhideEmails(html: string): string {
  return html
    .replace(/<(a|span)\b[^>]*data-cfemail=["']?([0-9a-f]+)["']?[^>]*>[\s\S]*?<\/\1>/gi, (m, _t, hex) => cfDecode(hex) ?? m)
    .replace(/href=["']?[^"'\s>]*\/cdn-cgi\/l\/email-protection#([0-9a-f]+)["']?/gi, (m, hex) => {
      const e = cfDecode(hex)
      return e ? `href="mailto:${e}"` : m
    })
}

export function htmlToText(html: string): string {
  return decode(
    unhideEmails(html)
      .replace(/<(script|style|noscript|svg|iframe)[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<(br|\/p|\/div|\/li|\/h\d|\/tr)\b[^>]*>/gi, '\n')
      .replace(/<[^>]+>/g, ' '),
  )
    .replace(/[ \t\f\r]+/g, ' ')
    .replace(/\n\s*/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

export function linksIn(html: string, base: URL): { url: URL; text: string }[] {
  const out: { url: URL; text: string }[] = []
  // Nov 29: Castle Fun Center's site is minified with unquoted attributes (href=https://…), so no
  // link on its home page matched and the packages page was never found. Both forms count.
  for (const m of html.matchAll(/<a\b[^>]*?\bhref\s*=\s*(?:["']([^"'#]+)["']|([^\s"'<>#`=]+)(?=[\s>]))[^>]*>([\s\S]*?)<\/a>/gi)) {
    try {
      const url = new URL(decode(m[1] ?? m[2]), base)
      url.hash = ''
      out.push({ url, text: htmlToText(m[3]).slice(0, 80) })
    } catch {
      /* not a link we can follow */
    }
  }
  return out
}

/** Fewer than about 300 readable characters across every page read: not enough to draft from. */
export function tooThinToDraft(pages: { text: string }[]): boolean {
  return pages.reduce((n, p) => n + p.text.replace(/\s+/g, ' ').trim().length, 0) < 300
}

export type SitePages = {
  home: URL
  pages: { url: string; text: string }[]
  links: { url: string; text: string }[]
  /** Other sites whose booking tools the pages embed or link to, where prices may live out of the reader's sight. */
  bookingHosts: string[]
  /** Party or price-list PDFs the venue links to from its own pages, read along with the pages. */
  pdfs: { url: string }[]
  /** Pages skipped as one location's copy of a chain page, when no city was known (see unanchoredCopy). */
  locationCopies: number
  /** The locations a chain's page links to, when the reader skipped their pages: the owner picks theirs. */
  locations: { url: string; name: string }[]
}

/** Booking and ticketing tools venues commonly embed or link to for parties and groups. */
const BOOKING_HOST = /(^|\.)(roller\.app|rollerdigital\.com|bookingzone\.com|bookeo\.com|fareharbor\.com|resova\.(us|com|io)|xola\.com|checkfront\.com|peek\.com|clubspeed\.com|centeredgeonline\.com|centeredge\.io|partywirks\.com|bookthatapp\.com|setmore\.com|square\.site|acuityscheduling\.com|zenoti\.com|tixr\.com|eventbrite\.com|web\.app)$/i

/** Iframes nearly every site carries (tracking, maps, video, social) that never hold party prices. */
const NOT_BOOKING = /(^|\.)(googletagmanager\.com|google\.com|doubleclick\.net|youtube\.com|youtube-nocookie\.com|vimeo\.com|facebook\.com|instagram\.com|twitter\.com|x\.com|tiktok\.com|spotify\.com|hotjar\.com|googleapis\.com|recaptcha\.net|gstatic\.com)$/i

/** Hosts of off-site iframes and of links to known booking tools. */
export function bookingHostsIn(html: string, base: URL): string[] {
  const hosts = new Set<string>()
  for (const m of html.matchAll(/<iframe\b[^>]*?\bsrc\s*=\s*(?:["']([^"']+)["']|([^\s"'<>`=]+)(?=[\s>]))/gi)) {
    try {
      const u = new URL(decode(m[1] ?? m[2]), base)
      if (bare(u.hostname) !== bare(base.hostname) && !NOT_BOOKING.test(u.hostname)) hosts.add(u.hostname)
    } catch {
      /* not a usable address */
    }
  }
  for (const l of linksIn(html, base)) if (BOOKING_HOST.test(l.url.hostname)) hosts.add(l.url.hostname)
  return [...hosts].slice(0, 10)
}

/** The party or price-list PDFs a page links to, by file name or link text. A venue often keeps its
 *  packages in a PDF on its site builder's file host, so the host can differ from the site's own. */
export function pdfLinksIn(html: string, base: URL): URL[] {
  return rankedPdfLinksIn(html, base).map((r) => r.url)
}

/** How likely a PDF is to hold party packages and their prices, from its link text and file name.
 *  Packages and prices first; event and group sheets next; menus and food last. */
export function pdfScore(text: string, path: string): number {
  const s = `${text} ${path}`.toLowerCase()
  let n = 0
  if (/part(y|ies)|birthday|bday/.test(s)) n += 5
  if (/package|pkg/.test(s)) n += 4
  if (/pric|rate/.test(s)) n += 4
  if (/group|event|corporate|field ?trip|camp|outing/.test(s)) n += 2
  if (/menu|food|catering|drink|bar\b/.test(s)) n -= 3
  if (/waiver|application|employ|job|career|policy|policies|rule/.test(s)) n -= 10
  return n
}

export function rankedPdfLinksIn(html: string, base: URL): { url: URL; score: number }[] {
  const out: { url: URL; score: number }[] = []
  for (const l of linksIn(html, base)) {
    if (!/\.pdf$/i.test(l.url.pathname)) continue
    const path = decodeURIComponent(l.url.pathname)
    if (!PDF_KEYWORDS.test(l.text) && !PDF_KEYWORDS.test(path)) continue
    const score = pdfScore(l.text, path)
    const had = out.find((u) => u.url.toString() === l.url.toString())
    if (had) had.score = Math.max(had.score, score)
    else out.push({ url: l.url, score })
  }
  return out.sort((a, b) => b.score - a.score)
}

/** Checks a PDF link without copying it: follows redirects (each must stay public), confirms the
 *  file really is a PDF under the size cap, and returns the address the model should read. */
async function checkPdf(start: URL): Promise<{ url: string } | null> {
  let url = start
  for (let hop = 0; hop < 4; hop++) {
    await assertPublic(url)
    const res = await fetch(url, { redirect: 'manual', headers: { 'user-agent': READER_USER_AGENT, accept: 'application/pdf' }, signal: AbortSignal.timeout(8000) })
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location')
      if (!loc) return null
      url = normaliseUrl(new URL(loc, url).toString())
      continue
    }
    if (!res.ok) return null
    const declared = Number(res.headers.get('content-length') ?? 0)
    const reader = res.body?.getReader()
    if (!reader) return null
    const { value } = await reader.read()
    await reader.cancel().catch(() => {})
    if (declared > MAX_PDF_BYTES) return null
    // Only a real PDF, whatever the server calls it.
    if (!value || Buffer.from(value.subarray(0, 5)).toString('latin1') !== '%PDF-') return null
    return { url: url.toString() }
  }
  return null
}

/** A translated copy of the site (/pt-pt/, /nl/, /de/) holds the same prices again and would use up
 *  the page budget, so only the home page's own language is followed. Country paths like /us/ stay. */
/** A translated copy's first path part: any two-letter language code, with an optional region (/hi/, /pt-pt/,
 *  /fr-be/). Dec 4: T-Shotz spent 2 of 8 reads on its Hindi copies (/hi/menu), because the old list named
 *  only 25 languages. Only the first path part counts, and a page sharing the start page's code is kept. */
const LANG = /^\/(aa|ab|ae|af|ak|am|an|ar|as|av|ay|az|ba|be|bg|bh|bi|bm|bn|bo|br|bs|ca|ce|ch|co|cr|cs|cu|cv|cy|da|de|dv|dz|ee|el|en|eo|es|et|eu|fa|ff|fi|fj|fo|fr|fy|ga|gd|gl|gn|gu|gv|ha|he|hi|ho|hr|ht|hu|hy|hz|ia|id|ie|ig|ii|ik|io|is|it|iu|ja|jv|ka|kg|ki|kj|kk|kl|km|kn|ko|kr|ks|ku|kv|kw|ky|la|lb|lg|li|ln|lo|lt|lu|lv|mg|mh|mi|mk|ml|mn|mr|ms|mt|my|na|nb|nd|ne|ng|nl|nn|no|nr|nv|ny|oc|oj|om|or|os|pa|pi|pl|ps|pt|qu|rm|rn|ro|ru|rw|sa|sc|sd|se|sg|si|sk|sl|sm|sn|so|sq|sr|ss|st|su|sv|sw|ta|te|tg|th|ti|tk|tl|tn|to|tr|ts|tt|tw|ty|ug|uk|ur|uz|ve|vi|vo|wa|wo|xh|yi|yo|za|zh|zu)(?:-[a-z]{2,4})?(?:\/|$)/i
export function otherLanguage(path: string, homePath: string): boolean {
  const m = LANG.exec(path)
  if (!m) return false
  const h = LANG.exec(homePath)
  return !h || h[1].toLowerCase() !== m[1].toLowerCase()
}

/** True when a page's text shows a price ("$349", "£25.00", "29.99 €"). */
export function hasPriceText(text: string): boolean {
  return /[$£€]\s?\d|\d(?:[.,]\d{2})?\s?(?:€|(?:EUR|USD|GBP|AUD)\b)/.test(text)
}

/** A link scoring this high is a party page, whose own links are followed. */
const PARTY_PAGE = 4

/** How likely a link is to lead to party prices, from its text and path. Party, private event,
 *  group and package pages first; prices next; hours, FAQ and menus after; leagues, teams,
 *  memberships, jobs and blogs last. */
export function linkScore(text: string, path: string): number {
  const s = `${text} ${path}`.toLowerCase()
  let n = 0
  if (/part(y|ies)|birthday|bday|private|celebrat/.test(s)) n += 6
  if (/package|pkg|event|group|corporate|team ?build|outing|field ?trip/.test(s)) n += 4
  if (/pric|\brates?\b|cost|admission/.test(s)) n += 3
  if (/bowl|banquet|hall|rental/.test(s)) n += 3
  if (/hour|faq|book|reserv|menu|food|lane|bay|simulator|room/.test(s)) n += 1
  // A membership page that also gives the day rates ("Daily Rates & Memberships") is a price page first.
  if (/member/.test(s) && !/pric|\brates?\b|cost|admission/.test(s)) n -= 4
  if (/league|teams?\b(?! ?build)|career|job|employ|blog|news|waiver|privacy|terms|login|account|gift ?card|cart/.test(s)) n -= 4
  // An events calendar lists one-off public events, not party packages: never a party page.
  if (/calendar/.test(s)) n -= 6
  return n
}

/** Pages that never help a party chat and can mislead it: job openings (their hourly pay reads like a
 *  price), staff and team bios, the mission page, facility tours, advertising and sponsorship packages,
 *  and legal pages. Dec 8, across 291 pages read for 49 demo venues: The Golf Dome spent 3 of 8 reads on
 *  its job openings, "Mission & Team" and advertising pages, Golf-In 2 of 6 on its tour and team pages.
 *  Team building and team parties are party pages and are still read. Dec 9: "for your team" on City
 *  Greens' business membership card read as "our team", so "our" must start a word. */
export function offTopicPage(text: string, path: string): boolean {
  const s = `${text} ${path}`.toLowerCase()
  if (/team ?-?build|part(y|ies)|birthday/.test(s)) return false
  return /career|\bjobs?\b|job-?openings?|employment|hiring|join[- ]our[- ]team|\b(meet|our)[- ](the[- ])?team|\bstaff\b|mission|(take|book|schedule)[- ]a[- ]tour|virtual[- ]tour|facility[- ]tour|advertis|sponsor|privacy|terms[- ](of|and|&)|cookie/.test(s)
}

/** Dated calendar pages: one event's own page, a month, week, day or year view, or a dated
 *  archive. Nov 29: Birdie Boyz spent 4 of 8 reads on its Halloween event pages and its 2026 and
 *  October calendars. A one-off event is not a party package, so these are never read. */
export function calendarArchive(u: URL): boolean {
  const s = `${u.pathname}${u.search}`.toLowerCase()
  return (
    /event-?detail|events?-?by-?(year|month|day|week)|(month|week|day|year)-?calendar|\/calendar\/|\/(19|20)\d\d\/\d{1,2}(\/|$)|[?&](month|year|date|day|week|ical|tribe-bar-date)=/.test(s) ||
    /\.ics$/.test(u.pathname) ||
    oneEventPage(u)
  )
}

/** A blog's tag, hashtag, category, author or numbered list page: a list of links to posts, never a party
 *  page. Dec 4: PKLD read /newsandevents/hashtags/pickleballnearme as one of its 7 pages. */
export function postListing(u: URL): boolean {
  const segs = u.pathname.toLowerCase().split('/').filter(Boolean)
  return segs.some((x, i) => i < segs.length - 1 && /^(?:tags?|hashtags?|categor(?:y|ies)|authors?|archives?)$/.test(x)) || /\/page\/\d+\/?$/.test(u.pathname)
}

/** One public event's own page, found by the shape of its address. Dec 3, across 41 demo venues: Royal
 *  Scot spent 4 of 8 reads on single events under /event/ (a billiards tournament, a ball demo) and Hub
 *  City 4 of 8 on dated clinics under /events/<venue>/ ("january-ladies-clinic-fridays-900-1000"). A
 *  one-off event is not a party package. Caught: anything under a singular /event/ folder, and a page two
 *  or more levels under /events/ whose name carries a month, a weekday, a year or a clock time. Party
 *  pages under /events/ (/events/birthday-parties/children/) carry none of these and are still read. */
export function oneEventPage(u: URL): boolean {
  const segs = u.pathname.toLowerCase().split('/').filter(Boolean)
  const at = (name: string) => segs.indexOf(name)
  const e = at('event')
  if (e >= 0 && e < segs.length - 1) return true
  const es = at('events')
  if (es < 0 || segs.length - es < 3) return false
  const last = segs[segs.length - 1]
  return /(?:^|-)(?:jan(?:uary)?|feb(?:ruary)?|march|april|june|july|august|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?|(?:mon|tues|wednes|thurs|fri|satur|sun)days?|20\d\d|\d{3,4})(?:-|$)/.test(last)
}

/** The same page at another location of a chain. Dec 2: started from Craft Axe Throwing's Springfield
 *  page, 4 of 8 reads went to the Graham, Omaha, Columbia and Fort Mill party pages, linked from the
 *  chain's all-locations page, and Springfield's own FAQ was never read, so a Springfield demo was built
 *  partly from other cities' prices. A link is another location's copy when a page we already know has
 *  the same last part and the same depth, and that known page sits closer to where the owner started. */
export function otherBranch(link: URL, start: URL, known: URL[], place: string[] = []): boolean {
  const segs = (u: URL) => u.pathname.toLowerCase().split('/').filter(Boolean)
  const shared = (a: string[], b: string[]) => {
    let i = 0
    while (i < a.length && i < b.length && a[i] === b[i]) i++
    return i
  }
  const l = segs(link)
  if (l.length < 2) return false
  // The owner's own city in the address is never another location.
  if (place.length && atPlace(l, place)) return false
  const s = segs(start)
  const near = shared(l, s)
  return known.some((k) => {
    const ks = segs(k)
    return ks.length === l.length && ks[ks.length - 1] === l[l.length - 1] && ks.join('/') !== l.join('/') && (shared(ks, s) > near || (place.length > 0 && atPlace(ks, place)))
  })
}

/** The same page at several locations of a chain, when nothing says which location is the owner's.
 *  Dec 6: an owner who signs up on their own gives no address, and a chain's best price page
 *  (Craft Axe's /pricing) names no city, so the reader read 3 cities' party pages picked by link
 *  order and the demo could quote a stranger's prices. A chain-wide page reads no better from a
 *  contact page either: the chain's contact page lists every city too. So when no city is known,
 *  a page that has 2 or more copies at the same depth under other folders, none of them closer to
 *  where the owner started, is skipped as one location's copy, and the owner is asked which
 *  location is theirs. */
export function unanchoredCopy(link: URL, start: URL, known: URL[], place: string[] = []): boolean {
  if (place.length) return false
  const segs = (u: URL) => u.pathname.toLowerCase().split('/').filter(Boolean)
  const shared = (a: string[], b: string[]) => {
    let i = 0
    while (i < a.length && i < b.length && a[i] === b[i]) i++
    return i
  }
  const l = segs(link)
  if (l.length < 2) return false
  const s = segs(start)
  const near = shared(l, s)
  const copies = new Set<string>()
  for (const k of known) {
    const ks = segs(k)
    if (ks.length === l.length && ks[ks.length - 1] === l[l.length - 1] && ks.join('/') !== l.join('/') && shared(ks, s) === near) copies.add(ks.join('/'))
  }
  return copies.size >= 2
}

/** The place names in a venue's street address, written the way a web address writes them: the parts
 *  with no numbers, 3 letters or more ("431 S Jefferson Ave, Suite 132A, Springfield, MO 65806" gives
 *  "springfield"). Dec 5: the Craft Axe demo starts on the chain-wide /pricing page, which names no
 *  city, so the Dec 2 rule had nothing to go on and 3 of 8 reads went to Graham, Omaha and Columbia.
 *  With the city on file, Springfield's own pages count as the owner's and the other cities' copies
 *  are skipped. */
export function placeWords(address: string | null | undefined): string[] {
  if (!address) return []
  const out = new Set<string>()
  for (const part of address.split(',').slice(1)) {
    const words = part.trim().split(/\s+/).filter((w) => !/\d/.test(w) && !/^(?:suite|ste|unit|apt|floor|fl|bldg|building|usa|united|states)\.?$/i.test(w))
    const slug = words.join('-').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z-]/g, '').replace(/-+/g, '-').replace(/^-|-$/g, '')
    if (slug.length >= 3) out.add(slug)
  }
  return [...out]
}

function atPlace(segs: string[], place: string[]): boolean {
  return segs.some((x) => place.some((w) => x === w || x.startsWith(`${w}-`) || x.endsWith(`-${w}`) || x.includes(`-${w}-`)))
}

/** One key per page: www and bare host, letter case, a trailing slash and tracking or gallery
 *  parameters don't make a new page. Nov 29: Triad Lanes spent 2 of 8 reads on www copies of
 *  pages already read, and Exeter 4 of 8 on "View fullsize" photo links (?itemId=) of its lanes page. */
export function pageKey(u: URL): string {
  const q = new URLSearchParams(u.search)
  for (const k of [...q.keys()]) if (/^(itemid|utm_\w+|fbclid|gclid|mc_\w+|_ga|ref)$/i.test(k)) q.delete(k)
  const rest = q.toString()
  return `${bare(u.hostname)}${u.pathname.replace(/\/+$/, '').toLowerCase() || '/'}${rest ? `?${rest}` : ''}`
}

export async function readVenueSite(input: string, opts: { maxPages?: number; extraPages?: string[]; address?: string | null } = {}): Promise<SitePages> {
  const maxPages = opts.maxPages ?? MAX_PAGES
  const place = placeWords(opts.address)
  const locationCopies = new Set<string>()
  // The folder each skipped copy sits in is one location's own section (/us/nc/graham for
  // /us/nc/graham/parties-and-events), so that location's home page and other pages are skipped too.
  // Dec 6: with copies skipped, Craft Axe still read the Graham and Omaha home pages.
  const locationRoots = new Set<string>()
  const skipCopy = (u: URL) => {
    locationCopies.add(pageKey(u))
    const segs = u.pathname.toLowerCase().split('/').filter(Boolean)
    const root = `/${segs.slice(0, -1).join('/')}`
    const startPath = (first?.url ?? home).pathname.toLowerCase().replace(/\/+$/, '')
    // Never the section the owner started in.
    if (startPath !== root && !startPath.startsWith(`${root}/`)) locationRoots.add(root)
  }
  const inLocation = (u: URL) => {
    const p = u.pathname.toLowerCase().replace(/\/+$/, '')
    return [...locationRoots].some((r) => p === r || p.startsWith(`${r}/`))
  }
  const home = normaliseUrl(input)
  const tryPage = (u: URL) =>
    fetchFirstPage(u).catch((e: unknown) => {
      if (e instanceof SiteError) throw e
      return null // timed out or the connection dropped
    })
  // An old or mistyped page on a working site (a 404, a timeout) falls back to
  // the site's home page rather than failing the whole setup.
  let first = await tryPage(home)
  if (!first && home.pathname !== '/') first = await tryPage(new URL('/', home))
  if (!first) throw new SiteError(`Couldn't open ${home.hostname}. Check the address, or paste your party page instead.`)
  const pages = [{ url: first.url.toString(), text: htmlToText(first.html).slice(0, 20000) }]
  const allLinks = linksIn(first.html, first.url)
  const bookingHosts = new Set(bookingHostsIn(first.html, first.url))
  const pdfLinks = rankedPdfLinksIn(first.html, first.url)
  const seen = new Set([pageKey(first.url)])
  const queue: { url: URL; score: number; order: number }[] = []
  let order = 0
  // The words each same-site link is shown with, so a skipped location can be offered by its name.
  const linkWords = new Map<string, string>()
  const enqueue = (html: string, base: URL) => {
    const onPage = linksIn(html, base)
    for (const l of onPage) {
      if (bare(l.url.hostname) !== bare(first.url.hostname)) continue
      const at = l.url.pathname.toLowerCase().replace(/\/+$/, '') || '/'
      if (l.text.trim() && !linkWords.has(at)) linkWords.set(at, l.text)
      if (!(KEYWORDS.test(l.text) || KEYWORDS.test(l.url.pathname))) continue
      if (/\.(pdf|jpe?g|png|gif|zip)$/i.test(l.url.pathname)) continue
      if (otherLanguage(l.url.pathname, first.url.pathname)) continue
      if (calendarArchive(l.url) || postListing(l.url)) continue
      if (offTopicPage(l.text, l.url.pathname)) continue
      const knownNow = [first.url, ...queue.map((q) => q.url), ...pages.map((x) => new URL(x.url))]
      if (otherBranch(l.url, first.url, knownNow, place)) continue
      if (unanchoredCopy(l.url, first.url, [...knownNow, ...onPage.map((x) => x.url)], place)) {
        skipCopy(l.url)
        continue
      }
      const key = pageKey(l.url)
      if (seen.has(key)) continue
      const score = linkScore(l.text, l.url.pathname)
      const had = queue.find((q) => pageKey(q.url) === key)
      if (had) had.score = Math.max(had.score, score)
      else queue.push({ url: l.url, score, order: order++ })
    }
  }
  enqueue(first.html, first.url)
  // Pages asked for by name (a price check re-reading a demo's venue) go first.
  for (const e of opts.extraPages ?? []) {
    try {
      const u = normaliseUrl(e)
      if (!sameSite(u.hostname, first.url.hostname) || seen.has(pageKey(u))) continue
      queue.push({ url: u, score: 100, order: order++ })
    } catch {
      /* not an address */
    }
  }
  let pricePageTaken = false
  const failed: { url: URL; score: number; order: number }[] = []
  while (pages.length < maxPages && queue.length) {
    // Best first; ties keep the order the site lists them in.
    queue.sort((a, b) => b.score - a.score || a.order - b.order)
    // A link queued before its own location's copy was found is dropped once that copy is known.
    for (let i = queue.length - 1; i >= 0; i--) {
      const others = [first.url, ...queue.filter((_, j) => j !== i).map((q) => q.url), ...pages.map((x) => new URL(x.url))]
      if (queue[i].score < 100 && otherBranch(queue[i].url, first.url, others, place)) queue.splice(i, 1)
      else if (queue[i].score < 100 && unanchoredCopy(queue[i].url, first.url, others, place)) {
        skipCopy(queue[i].url)
        queue.splice(i, 1)
      }
    }
    for (let i = queue.length - 1; i >= 0; i--) {
      if (queue[i].score < 100 && inLocation(queue[i].url)) {
        locationCopies.add(pageKey(queue[i].url))
        queue.splice(i, 1)
      }
    }
    const batch = queue.splice(0, Math.min(BATCH, maxPages - pages.length))
    // Nov 19: party pages filled all 8 reads and the venue's own pricing page was never opened, on
    // 2 of 10 venues. The best-scored pricing page always gets one of the first reads.
    if (!pricePageTaken) {
      pricePageTaken = true
      const isPrice = (q: { url: URL }) => PRICE_PAGE.test(q.url.pathname)
      if (!batch.some(isPrice)) {
        const i = queue.findIndex(isPrice)
        if (i >= 0) {
          const [p] = queue.splice(i, 1)
          if (batch.length >= BATCH) queue.unshift(batch.pop()!)
          batch.push(p)
        }
      }
    }
    for (const c of batch) seen.add(pageKey(c.url))
    const got = await Promise.all(
      batch.map((c) =>
        fetchPage(c.url).catch(() => {
          failed.push(c)
          return null
        }),
      ),
    )
    got.forEach((page, i) => {
      if (!page || pages.length >= maxPages) return
      const text = htmlToText(page.html).slice(0, 12000)
      // A redirect or a second address for a page already read, or the same page under another name.
      if (pages.some((x) => pageKey(new URL(x.url)) === pageKey(page.url) || x.text === text)) return
      // Dec 9: Golf-In's tour page was still read, reached under another address that leads there.
      // A page that lands on a skipped kind of page is dropped and doesn't use up a read.
      if (batch[i].score < 100 && offTopicPage('', page.url.pathname)) return
      seen.add(pageKey(page.url))
      pages.push({ url: page.url.toString(), text })
      for (const h of bookingHostsIn(page.html, page.url)) bookingHosts.add(h)
      for (const r of rankedPdfLinksIn(page.html, page.url)) if (!pdfLinks.some((x) => x.url.toString() === r.url.toString())) pdfLinks.push(r)
      // A party page often links each package from its own page: follow those too.
      if (batch[i].score >= PARTY_PAGE) enqueue(page.html, page.url)
    })
  }
  // Nov 27: Castle Fun Center's packages page lists "starting at $349", but only its home page was
  // read (twice), so the chat told guests prices aren't online. When no page read shows a price, the
  // best party, package and pricing pages that failed or timed out get one more try, one at a time
  // and with longer to answer, before the setup gives up on prices.
  if (!pages.some((p) => hasPriceText(p.text))) {
    const retry = failed
      .filter((f) => f.score > 0 && !pages.some((p) => pageKey(new URL(p.url)) === pageKey(f.url)))
      .sort((a, b) => b.score - a.score || a.order - b.order)
      .slice(0, 3)
    for (const c of retry) {
      const page = await fetchPage(c.url, false, 15000).catch(() => null)
      if (!page || pages.some((x) => pageKey(new URL(x.url)) === pageKey(page.url))) continue
      if (pages.length >= maxPages) pages.splice(pages.length - 1, 1, { url: page.url.toString(), text: htmlToText(page.html).slice(0, 12000) })
      else pages.push({ url: page.url.toString(), text: htmlToText(page.html).slice(0, 12000) })
      for (const h of bookingHostsIn(page.html, page.url)) bookingHosts.add(h)
      if (hasPriceText(htmlToText(page.html))) break
    }
  }
  // One line per setup so a missed page can be traced in the logs: counts and page paths only.
  console.info(`venue-reader ${first.url.hostname}: read ${pages.length} [${pages.map((p) => new URL(p.url).pathname).join(' ')}], failed ${failed.length} [${failed.map((f) => f.url.pathname).join(' ')}], left ${queue.length}, location copies skipped ${locationCopies.size}, prices seen ${pages.some((p) => hasPriceText(p.text))}`)
  // Best first across every page read; a menu or anything scored below zero is never read.
  pdfLinks.sort((a, b) => b.score - a.score)
  const pdfs: { url: string }[] = []
  for (const { url: u } of READ_PDFS ? pdfLinks.filter((r) => r.score > 0).slice(0, 3) : []) {
    if (pdfs.length >= MAX_PDFS) break
    const pdf = await checkPdf(u).catch(() => null)
    if (pdf) pdfs.push(pdf)
  }
  // Some site builders (Square Online, for one) send an empty shell and draw
  // the page in the browser, so the reader sees little more than the venue's
  // name. A demo drafted from that would only say "contact the venue", so ask
  // the owner to paste the page instead, as for a site that blocks the reader.
  if (pdfs.length === 0 && tooThinToDraft(pages)) {
    throw new SiteError(
      `${home.hostname} draws its pages in the browser, so our reader could see almost nothing on it. Paste your party page or upload a PDF of it instead.`,
    )
  }
  // Booking links often point to another site (a booking system), so keep those too.
  const links = allLinks
    .filter((l) => KEYWORDS.test(l.text) || KEYWORDS.test(l.url.toString()))
    .slice(0, 60)
    .map((l) => ({ url: l.url.toString(), text: l.text }))
  // Only locations the site itself links to by their own page, so every one offered opens.
  const locations = [...locationRoots]
    .filter((r) => linkWords.has(r))
    .map((r) => ({ url: new URL(r, first.url).toString(), name: locationName(linkWords.get(r)!, r) }))
    .slice(0, 30)
  return { home: first.url, pages, links, bookingHosts: [...bookingHosts], pdfs, locationCopies: locationCopies.size, locations }
}

/** A location's name for the owner to pick, from the words its link is shown with ("Springfield, MO
 *  12 lanes · 3 session options $19 /person from" gives "Springfield, MO"), else from its address
 *  (/us/mo/springfield gives "Springfield, MO"). */
export function locationName(text: string, path: string): string {
  const words = text.split(/[\n·|•]/)[0].replace(/\s+\d.*$/, '').replace(/\s+/g, ' ').trim()
  if (words.length >= 2 && words.length <= 40 && /[a-z]{2}/i.test(words)) return words
  const segs = path.split('/').filter(Boolean)
  const title = (s: string) => s.split('-').map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ')
  const last = title(segs.at(-1) ?? '')
  const prev = segs.at(-2) ?? ''
  return /^[a-z]{2}$/i.test(prev) && segs.length >= 3 ? `${last}, ${prev.toUpperCase()}` : last
}
