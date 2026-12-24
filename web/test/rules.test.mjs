import assert from 'node:assert/strict'
import { test } from 'node:test'
import { deviceState, LATER, loginGuard, mustChooseTime, SOON } from '../src/rules.ts'

const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15'
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15'
const ANDROID = 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 Chrome/140.0.0.0'

test('what to tell a device about notifications', () => {
  const is = (over) => deviceState({ userAgent: MAC, touchPoints: 5, onHomeScreen: true, hasPush: true, permission: 'granted', wanted: true, ...over })
  assert.equal(is({}), 'on')
  assert.equal(is({ wanted: false }), 'off')
  assert.equal(is({ permission: 'default' }), 'off')
  assert.equal(is({ permission: 'denied' }), 'blocked')
  assert.equal(is({ hasPush: false }), 'old')
  // in a tab of an iPad or iPhone it is always the home screen first, whatever the browser claims
  for (const userAgent of [MAC, IPHONE]) for (const hasPush of [true, false]) for (const permission of ['default', 'granted', 'denied']) {
    assert.equal(is({ userAgent, hasPush, permission, onHomeScreen: false }), 'install')
  }
  // a real Mac, or Android, needs no home screen
  assert.equal(is({ touchPoints: 0, onHomeScreen: false }), 'on')
  assert.equal(is({ userAgent: ANDROID, onHomeScreen: false, wanted: false }), 'off')
  assert.equal(is({ userAgent: ANDROID, onHomeScreen: false, hasPush: false }), 'unsupported')
})

test('a time must be chosen before ordering for later', () => {
  const [at, no, yes] = ['2036-12-15T06:00:00.000Z', false, true]
  for (const [pickup, missed, unsure, want] of [
    [SOON, no, no, no], [SOON, no, yes, no],
    [LATER, no, no, yes], [LATER, no, yes, yes], // also after a try without an answer
    [at, no, no, no], [at, yes, no, yes],
    [at, yes, yes, no], // the same order once more: the shop may have it already
  ]) assert.equal(mustChooseTime(pickup, missed, unsure), want, JSON.stringify([pickup, missed, unsure]))
})

test('a 401 while the PIN changes is not the end of the login', async () => {
  const guard = loginGuard()
  const before = guard.ticket()
  assert.equal(guard.isOver(before), true)
  let answer
  const change = guard.change(() => new Promise((done) => (answer = done)))
  assert.equal(guard.changing(), true)
  assert.equal(guard.isOver(before), false) // the shop says "changed" before it answers
  answer('new login')
  assert.equal(await change, 'new login')
  assert.equal(guard.isOver(before), false) // sent before, answered after
  assert.equal(guard.isOver(guard.ticket()), true) // sent with the new login: really over
  await assert.rejects(guard.change(() => Promise.reject(new Error('no answer'))))
  assert.equal(guard.changing(), false)
  assert.equal(guard.isOver(guard.ticket()), true)
})
