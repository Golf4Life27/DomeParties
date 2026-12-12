// TEMPORARY (Dec 9 2026): one-off helper to set up the Resend sending domain.
// Never merge. Uses the server's own RESEND_API_KEY; the key is never returned.
import { NextResponse } from 'next/server'
import { promises as dns } from 'node:dns'

export const dynamic = 'force-dynamic'
const KEY = 'b2a90262a6d761f8a89faeea'
const DOMAIN = 'whitetailridgegolfdome.com'

async function rs(path: string, init?: RequestInit) {
  const r = await fetch('https://api.resend.com' + path, {
    ...init,
    headers: {
      Authorization: 'Bearer ' + (process.env.RESEND_API_KEY ?? ''),
      'Content-Type': 'application/json',
    },
  })
  let body: unknown = null
  try { body = await r.json() } catch {}
  return { status: r.status, body }
}

async function safe<T>(f: () => Promise<T>) {
  try { return await f() } catch (e) { return String(e) }
}

export async function GET(req: Request) {
  const u = new URL(req.url)
  if (u.searchParams.get('k') !== KEY) return new NextResponse('not found', { status: 404 })
  const action = u.searchParams.get('action') ?? 'look'
  const out: Record<string, unknown> = { hasKey: Boolean(process.env.RESEND_API_KEY), emailFrom: process.env.EMAIL_FROM ?? null }
  out.ns = await safe(() => dns.resolveNs(DOMAIN))
  out.mx = await safe(() => dns.resolveMx(DOMAIN))
  out.sendMx = await safe(() => dns.resolveMx('send.' + DOMAIN))
  out.sendTxt = await safe(() => dns.resolveTxt('send.' + DOMAIN))
  out.dkim = await safe(() => dns.resolveTxt('resend._domainkey.' + DOMAIN))
  out.dmarc = await safe(() => dns.resolveTxt('_dmarc.' + DOMAIN))
  const list = await rs('/domains')
  out.listStatus = list.status
  const data = (list.body as { data?: Array<{ id: string; name: string; status: string }> } | null)?.data ?? []
  out.domains = data.map((d) => ({ id: d.id, name: d.name, status: d.status }))
  let found = data.find((d) => d.name === DOMAIN)
  if (!found && action === 'create') {
    const c = await rs('/domains', { method: 'POST', body: JSON.stringify({ name: DOMAIN }) })
    out.create = { status: c.status, body: c.body }
    const id = (c.body as { id?: string } | null)?.id
    if (id) found = { id, name: DOMAIN, status: 'created' }
  }
  if (found && action === 'verify') {
    const v = await rs('/domains/' + found.id + '/verify', { method: 'POST' })
    out.verify = { status: v.status, body: v.body }
  }
  if (found) {
    const d = await rs('/domains/' + found.id)
    out.domain = d.body
  }
  return NextResponse.json(out)
}
