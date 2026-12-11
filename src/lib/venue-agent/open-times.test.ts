import { test } from 'node:test'
import assert from 'node:assert/strict'
import { claimsOpenTime } from './run'
import { hasPriceText } from './read-site'

test('a reply that says a time is open is caught; hours and booking talk are not (Nov 27, Gimme\'s)', () => {
  assert.ok(claimsOpenTime('You can pick a live 6 PM time at the booking page.'))
  assert.ok(claimsOpenTime('Good news, 6pm is still available on Saturday.'))
  assert.ok(claimsOpenTime('There are open slots that evening.'))
  assert.ok(claimsOpenTime('Two bays are available at 7.'))
  assert.ok(!claimsOpenTime("We're open 11 AM to 10 PM on Saturday."))
  assert.ok(!claimsOpenTime('You can pick a time on the booking page, and nothing is held until you finish there.'))
  assert.ok(!claimsOpenTime('Want me to have the team confirm a 6 PM start?'))
})

test('a page shows a price only when it writes one', () => {
  assert.ok(hasPriceText('Packages starting at $349 for up to 8 kids'))
  assert.ok(hasPriceText('£25.00 per person'))
  assert.ok(hasPriceText('Ab 29,99 € pro Person'))
  assert.ok(!hasPriceText('Call us to book your party! Open 11AM - 10PM'))
})

test('open-time guard: every written claim is caught and no safe line is flagged (Dec 1: was 7 of 24 caught, 2 of 24 safe flagged)', async () => {
  const { OPEN_TIME_CLAIMS, SAFE_LINES } = await import('./open-times.cases')
  assert.deepEqual(OPEN_TIME_CLAIMS.filter((t) => !claimsOpenTime(t)), [])
  assert.deepEqual(SAFE_LINES.filter((t) => claimsOpenTime(t)), [])
  // A claim inside a longer reply is still caught; a hedge in one sentence doesn't hide a claim in the next.
  assert.ok(claimsOpenTime("Thanks for asking! I can't see the calendar. But Saturday at 6 is wide open."))
})
