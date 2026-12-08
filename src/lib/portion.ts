// Alex, Dec 7: the build-your-own "Pick 2 / Pick 4 / Pick 6" choices are
// appetizer portions, not full platters. Without this note families read
// "Pick 6" as six party platters that each feed a crowd. Shown wherever those
// options are listed, and given to the party chat so it answers the same way.
// Prices are unchanged.

export const APP_PORTION_NOTE = 'Each pick is an appetizer portion (feeds 2-3 people), not a full platter.'

/** True for the build-your-own "Pick N Apps" options. */
export function isAppPortionPick(a: { name: string }): boolean {
  return /\bpick\s*\d+\s*app/i.test(a.name)
}

export function portionNote(a: { name: string }): string | null {
  return isAppPortionPick(a) ? APP_PORTION_NOTE : null
}
