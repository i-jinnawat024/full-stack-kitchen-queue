import assert from 'node:assert/strict'
import { test } from 'node:test'
import { deviceState, LATER, loginGuard, mustChooseTime, NotNow, orderButton, pushState, SOON } from '../src/rules.ts'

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

test('who relies on notifications is told when none come', () => {
  for (const [device, wanted, known, state, silent] of [
    ['on', true, true, 'on', false], ['on', true, null, 'on', false], // not heard from the shop yet
    ['on', true, false, 'lost', true], // the shop does not know this device
    ['off', true, true, 'lost', true], // the permission is gone
    ['off', false, null, 'off', false],
    ['blocked', true, null, 'blocked', true], ['blocked', false, null, 'blocked', false],
    ['install', true, null, 'install', false],
  ]) assert.deepEqual(pushState(device, wanted, known), { state, silent }, JSON.stringify([device, wanted, known]))
})

test('the order button', () => {
  const ok = { submitting: false, empty: false, mustChoose: false, open: true, unsure: false }
  assert.deepEqual(orderButton(ok), { disabled: false, says: 'order' })
  assert.deepEqual(orderButton({ ...ok, mustChoose: true }), { disabled: true, says: 'choose a time' })
  assert.deepEqual(orderButton({ ...ok, mustChoose: true, unsure: true }), { disabled: true, says: 'choose a time' })
  assert.deepEqual(orderButton({ ...ok, submitting: true }), { disabled: true, says: 'sending' })
  assert.equal(orderButton({ ...ok, empty: true }).disabled, true)
  assert.equal(orderButton({ ...ok, open: false }).disabled, true)
  assert.equal(orderButton({ ...ok, open: false, unsure: true }).disabled, false) // the shop may have it already
})

test('a 401 while the PIN changes is not the end of the login', async () => {
  const guard = loginGuard()
  const unauthorized = () => Promise.reject(Object.assign(new Error('no'), { status: 401 }))
  const later = () => {
    let settle
    return [new Promise((done, failed) => (settle = { done, failed })), settle]
  }
  assert.equal(await guard.ask(async () => 'list'), 'list')
  await assert.rejects(guard.ask(unauthorized), { status: 401 })

  const [slow, slowly] = later() // sent before the change
  const before = guard.ask(() => slow)
  const [answer, answers] = later()
  let after = 0
  const change = guard.change(() => answer, () => after++)
  let sent = false
  await assert.rejects(guard.ask(async () => (sent = true)), NotNow) // the shop says "changed" before it answers
  assert.equal(sent, false)
  assert.equal(after, 0)
  answers.done('new login')
  assert.equal(await change, 'new login')
  assert.equal(after, 1)
  slowly.failed(Object.assign(new Error('no'), { status: 401 }))
  await assert.rejects(before, NotNow)
  await assert.rejects(guard.ask(unauthorized), { status: 401 }) // with the new login: really over

  // without an answer too, and by then questions go out again
  let list
  await assert.rejects(guard.change(() => Promise.reject(new Error('no answer')), () => (list = guard.ask(async () => 'list'))), /no answer/)
  assert.equal(await list, 'list')
})
