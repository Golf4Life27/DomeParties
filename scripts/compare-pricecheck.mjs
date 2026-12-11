// Compares two saved ?pricecheck=all results (old build, new build) venue by venue:
// the pages read, in order, and the price result. Usage: node scripts/compare-pricecheck.mjs old.json new.json
import { readFileSync } from 'node:fs'

const load = (f) => new Map(JSON.parse(readFileSync(f, 'utf8')).results.map((r) => [r.slug, r]))
const [a, b] = process.argv.slice(2).map(load)
const same = []
const changed = []
for (const [slug, x] of a) {
  const y = b.get(slug)
  if (!y) { changed.push({ slug, what: ['missing in new'] }); continue }
  const what = []
  if ((x.error ?? '') !== (y.error ?? '')) what.push(`error: ${x.error ?? 'none'} -> ${y.error ?? 'none'}`)
  if (x.read && y.read && x.read.join(' ') !== y.read.join(' ')) what.push(`pages: [${x.read.join(' ')}] -> [${y.read.join(' ')}]`)
  else if (x.pages !== y.pages) what.push(`page count: ${x.pages} -> ${y.pages}`)
  if (x.priced !== y.priced || x.prices !== y.prices) what.push(`priced: ${x.priced}/${x.prices} -> ${y.priced}/${y.prices}`)
  if ((x.notPriced ?? []).join('|') !== (y.notPriced ?? []).join('|')) what.push(`not priced: ${(x.notPriced ?? []).join('; ') || 'none'} -> ${(y.notPriced ?? []).join('; ') || 'none'}`)
  if (what.length) changed.push({ slug, what })
  else same.push(slug)
}
console.log(`${a.size} venues; ${same.length} same; ${changed.length} changed`)
for (const c of changed) console.log(`- ${c.slug}\n    ${c.what.join('\n    ')}`)
