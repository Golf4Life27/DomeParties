// Nov 28: the AI service refused the preview's key, and every owner was told to try
// another page or paste their prices, as if their website were the problem.
// A refusal, rate limit or outage at the AI service is our side, never the owner's.
const OUR_SIDE = new Set([401, 403, 408, 429, 500, 502, 503, 504, 529])

/** True when a thrown error is the AI service failing or refusing us, not the owner's site or text. */
export function isOurSide(e: unknown): boolean {
  const status = (e as { status?: unknown } | null)?.status
  if (typeof status === 'number' && OUR_SIDE.has(status)) return true
  const name = (e as { name?: unknown } | null)?.name
  return typeof name === 'string' && /^(?:Authentication|PermissionDenied|RateLimit|InternalServer|APIConnection(?:Timeout)?)Error$/.test(name)
}

export const OUR_SIDE_MESSAGE = 'Something went wrong on our end, not with your website. Please try again in a few minutes.'
