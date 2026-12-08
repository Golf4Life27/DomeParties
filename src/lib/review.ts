// The day-after thank-you asks every family for an honest Google review.
// Google's rules: no offer, discount or reward for a review, and no screening
// out unhappy guests first ("review gating"). So it goes to every family that
// held a booking, with the same neutral wording, and nothing in return.
//
// The link is the Dome's own Google listing (3360 Station Dr, Oswego), in
// Google's standard write-a-review form for that listing's place id.
export const DOME_GOOGLE_REVIEW_URL =
  'https://search.google.com/local/writereview?placeid=ChIJJTemiWDvDogRxJGVNse97ys'

/** Stored in Setting.reviewUrl to turn the review ask off. */
export const REVIEW_OFF = 'off'

/**
 * The link to use, or null when staff turned the review ask off.
 * Blank means the Dome's own Google listing; any other link overrides it.
 */
export function reviewLink(setting: { reviewUrl: string | null }): string | null {
  const v = setting.reviewUrl?.trim()
  if (v === REVIEW_OFF) return null
  return v ? v : DOME_GOOGLE_REVIEW_URL
}
