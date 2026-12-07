// "How did you hear about us?" — asked on the booking details screen and the
// inquiry form. The answer is kept as the first line of the booking's notes
// (or the inquiry's message) so it needs no database change and staff see it
// wherever they already read notes. readHeard() pulls it back out for admin
// badges and counts; the marker line is never shown in the guest's own box.

export const HEARD_OPTIONS = [
  'Facebook or Instagram',
  'Google search',
  'Friend or family',
  'School, church or team fundraiser',
  'Been here before',
  'Other',
] as const

export type HeardOption = (typeof HEARD_OPTIONS)[number]

/** Options that ask for a short follow-up box, and what it asks. */
export const HEARD_DETAIL_PROMPT: Partial<Record<HeardOption, string>> = {
  'Friend or family': 'Who referred you? (so we can thank them)',
  Other: 'Where did you hear about us?',
}

const PREFIX = 'How did you hear about us: '

export function isHeardOption(v: unknown): v is HeardOption {
  return typeof v === 'string' && (HEARD_OPTIONS as readonly string[]).includes(v)
}

const clean = (s: string) => s.replace(/[\r\n()]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80)

/** Split notes into the heard-about answer and the rest (the guest's own words). */
export function readHeard(text: string | null | undefined): {
  source: HeardOption | null
  detail: string | null
  rest: string
} {
  const lines = (text ?? '').split('\n')
  const i = lines.findIndex((l) => l.startsWith(PREFIX))
  if (i === -1) return { source: null, detail: null, rest: text ?? '' }
  const line = lines[i].slice(PREFIX.length)
  const m = line.match(/^(.*?)(?:\s*\((.*)\))?\s*$/)
  const name = (m?.[1] ?? '').trim()
  const rest = [...lines.slice(0, i), ...lines.slice(i + 1)].join('\n').replace(/^\n+/, '')
  return {
    source: isHeardOption(name) ? name : null,
    detail: m?.[2]?.trim() || null,
    rest,
  }
}

/** Put the answer on the first line, replacing any earlier answer. */
export function withHeard(
  text: string | null | undefined,
  source: HeardOption,
  detail?: string | null,
): string {
  const { rest } = readHeard(text)
  const d = detail ? clean(detail) : ''
  const line = `${PREFIX}${source}${d ? ` (${d})` : ''}`
  return rest.trim() ? `${line}\n${rest}` : line
}

/** "Friend or family: Jane Smith" style label for admin screens. */
export function heardLabel(text: string | null | undefined): string | null {
  const { source, detail } = readHeard(text)
  if (!source) return null
  return detail ? `${source}: ${detail}` : source
}
