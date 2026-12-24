import assert from 'node:assert/strict'
import { test } from 'node:test'
import { pushDevice } from '../src/device.ts'

const tick = () => new Promise((done) => setImmediate(done))

/** A browser and a shop. `log` has everything they were asked, in order. */
function setUp({ address = null, renew = {}, wanted = true } = {}) {
  const w = { log: [], wanted, address: null, key: 'K', hold: null }
  let n = 0
  const make = (endpoint, shopKey) => ({
    endpoint, p256dh: 'p', auth: 'a', shopKey,
    unsubscribe: async () => {
      w.log.push(`unsubscribe ${endpoint}`)
      w.address = null
    },
  })
  if (address) w.address = make(address, 'K')
  const ask = async (what, answer) => {
    w.log.push(what)
    if (w.hold === what) await new Promise((go) => (w.go = go))
    return answer
  }
  w.device = pushDevice(
    { address: async () => w.address, subscribe: async (key) => (w.address = await ask('subscribe', make(`new${++n}`, key))) },
    {
      key: async () => w.key,
      renew: (e) => ask(`renew ${e}`, renew[e] ?? 'known'),
      add: (a, onlyIfRoom) => ask(`add ${a.endpoint}${onlyIfRoom ? ' if there is room' : ''}`),
      remove: (e) => ask(`remove ${e}`),
    },
    () => w.wanted,
  )
  w.join = async (asked = false) => {
    let forgotten = false
    const endpoint = await w.device.join(asked, () => (forgotten = true))
    return [endpoint, forgotten]
  }
  return w
}

test('a new device, switched on by a person', async () => {
  const w = setUp()
  assert.deepEqual(await w.join(true), ['new1', true])
  assert.deepEqual(w.log, ['subscribe', 'add new1'])
})
test('one the shop knows is only renewed', async () => {
  const w = setUp({ address: 'old' })
  assert.deepEqual(await w.join(), ['old', false])
  assert.deepEqual(w.log, ['renew old'])
})
test('one the shop forgot, as after a new PIN, keeps its address', async () => {
  const w = setUp({ address: 'old', renew: { old: 'unknown' } })
  assert.deepEqual(await w.join(), ['old', true])
  assert.deepEqual(w.log, ['renew old', 'add old if there is room'])
})
test('a dead address is dropped for a new one', async () => {
  const w = setUp({ address: 'dead', renew: { dead: 'gone' } })
  assert.deepEqual(await w.join(), ['new1', true])
  assert.deepEqual(w.log, ['renew dead', 'unsubscribe dead', 'subscribe', 'add new1 if there is room'])
})
test('so is the address of a shop that was set up anew', async () => {
  const w = setUp({ address: 'old' })
  w.key = 'K2'
  assert.deepEqual(await w.join(), ['new1', true])
  assert.deepEqual(w.log, ['unsubscribe old', 'subscribe', 'add new1 if there is room'])
})
test('nothing happens when it is not wanted', async () => {
  const w = setUp({ wanted: false })
  assert.deepEqual(await w.join(), [null, false])
  assert.deepEqual(w.log, [])
})

test('a renewal while logging out does not sign it up again', async () => {
  const w = setUp({ address: 'old' })
  w.hold = 'remove old'
  const out = w.device.pause()
  const during = w.join()
  await tick()
  w.go()
  await out
  assert.deepEqual(await during, [null, false])
  assert.deepEqual(await w.join(), [null, false]) // signed off, but the logout has not been answered yet
  assert.deepEqual(w.log, ['remove old', 'unsubscribe old'])
  w.device.resume() // the next login
  assert.deepEqual(await w.join(), ['new1', true])
})
test('logging out during a renewal still signs it off', async () => {
  const w = setUp()
  w.hold = 'subscribe'
  const renewal = w.join()
  await tick()
  const out = w.device.pause()
  await tick()
  w.go()
  await Promise.all([renewal, out])
  assert.deepEqual(w.log, ['subscribe', 'add new1 if there is room', 'remove new1', 'unsubscribe new1'])
  assert.equal(w.address, null)
})
test('switching it off works without the shop, and after a failed try', async () => {
  const w = setUp({ address: 'old' })
  const failing = pushDevice(
    { address: async () => w.address, subscribe: async () => assert.fail() },
    { key: () => Promise.reject(new Error('offline')), renew: async () => 'known', add: async () => {}, remove: () => Promise.reject(new Error('offline')) },
    () => true,
  )
  await assert.rejects(failing.join(true, () => {}), /offline/)
  await failing.leave()
  assert.equal(w.address, null)
})
