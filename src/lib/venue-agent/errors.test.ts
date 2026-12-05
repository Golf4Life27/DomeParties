import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isOurSide } from './errors'

test('AI service refusals and outages are our side', () => {
  assert.equal(isOurSide({ status: 401, name: 'AuthenticationError' }), true)
  assert.equal(isOurSide({ status: 529 }), true)
  assert.equal(isOurSide({ status: 429 }), true)
  assert.equal(isOurSide({ name: 'APIConnectionTimeoutError' }), true)
})

test('other failures are not blamed on us', () => {
  assert.equal(isOurSide(new Error('no prices found')), false)
  assert.equal(isOurSide({ status: 400 }), false)
  assert.equal(isOurSide(null), false)
  assert.equal(isOurSide('boom'), false)
})
