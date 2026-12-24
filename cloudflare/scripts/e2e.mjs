// Runs a whole shop day against the real Worker on this machine: order, pay, cook, pick up, back up, restore.
// It starts its own empty shop and deletes it afterwards. Nothing is sent to the live shop or to LINE.
//   npm run e2e
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { report } from './ready-time.ts'

const here = fileURLToPath(new URL('..', import.meta.url))
const tmp = mkdtempSync(join(tmpdir(), 'order-e2e-'))
const port = await new Promise((done) => {
  const s = createServer().listen(0, '127.0.0.1', () => {
    const { port } = s.address()
    s.close(() => done(port))
  })
})
const base = `http://localhost:${port}`
// Instead of .dev.vars, which may hold the developer's own PINs or LINE keys.
writeFileSync(join(tmp, 'vars'), 'DEV_AUTH=true\nPROMPTPAY_ID=0812345678\n')
mkdirSync(join(tmp, 'web'))
writeFileSync(join(tmp, 'web/index.html'), '<!doctype html><title>e2e page</title>')

let log = ''
const worker = spawn(process.execPath, [
  join(here, 'node_modules/wrangler/bin/wrangler.js'), 'dev', '--port', String(port), '--persist-to', join(tmp, 'state'), '--assets', join(tmp, 'web'),
  '--env-file', join(tmp, 'vars'), '--show-interactive-dev-session=false',
], { cwd: here, env: { ...process.env, CI: '1', WRANGLER_SEND_METRICS: 'false' } })
for (const out of [worker.stdout, worker.stderr]) out.on('data', (d) => (log += d))
const stopped = new Promise((done) => worker.once('exit', done))

const person = (headers = {}) => async (method, path, body, extra) => {
  const res = await fetch(base + path, {
    method, headers: { ...headers, ...extra }, body: body === undefined || typeof body === 'string' ? body : JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  })
  const text = await res.text()
  let json
  try {
    json = JSON.parse(text)
  } catch {
    // a page, a backup or nothing
  }
  return { status: res.status, text, json, cookie: res.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ') }
}
const visitor = person()
const customer = (name) => person({ 'X-Dev-User': name })
const login = async (pin) => {
  const r = await visitor('POST', '/api/shop/login', { pin })
  assert.equal(r.status, 204, `login: ${r.status} ${r.text}`)
  return person({ Cookie: r.cookie })
}
const ok = (r) => {
  assert.ok(r.status >= 200 && r.status < 300, `${r.status} ${r.text}`)
  return r.json
}
const refused = (r, status, code) => assert.deepEqual([r.status, r.json?.error?.code], [status, code])
let step = ''
const say = (text) => {
  step = text
  console.log(`- ${text}`)
}

async function day() {
  say('the shop starts')
  while (!(await visitor('GET', '/healthz').then((r) => r.status === 200, () => false))) {
    assert.equal(worker.exitCode, null, 'the Worker stopped')
    await new Promise((r) => setTimeout(r, 300))
  }
  for (const page of ['/', '/shop']) assert.match((await visitor('GET', page)).text, /e2e page/)

  say('PINs: wrong one refused, staff and owner let in')
  assert.equal((await visitor('POST', '/api/shop/login', { pin: '0000' })).status, 401)
  assert.equal((await visitor('GET', '/api/shop/orders')).status, 401)
  const staff = await login('1234')
  const owner = await login('123456')
  assert.equal((await staff('GET', '/api/shop/backup')).status, 403)

  say('the owner opens and fills the menu')
  ok(await owner('PATCH', '/api/shop/settings', { open_minute: 0, close_minute: 0, accepting_orders: true }))
  const dish = async (name, daily_limit) =>
    ok(await owner('POST', '/api/shop/menu', { name, price_satang: 6000, daily_limit, options: ['ไม่เผ็ด'] })).id
  const [rice, rare] = [await dish('กะเพรา', null), await dish('ต้มยำ', 1)]
  let n = 0
  const order = (name, payment_method = 'cash', item = rice, key = `e2e-key-${++n}`) => customer(name)('POST', '/api/orders',
    { items: [{ menu_item_id: item, qty: 1, options: ['ไม่เผ็ด'] }], note: '', payment_method }, { 'Idempotency-Key': key })
  const move = (id, status) => staff('PATCH', `/api/shop/orders/${id}`, { status })
  const board = async () => ok(await staff('GET', '/api/shop/orders')).orders.map((o) => o.id)

  say('cash: order, accept, done, not done after all, done, picked up')
  const cash = ok(await order('nok', 'cash', rice, 'same-key-twice'))
  assert.equal(ok(await order('nok', 'cash', rice, 'same-key-twice')).id, cash.id, 'a double tap makes one order')
  assert.equal(cash.total_satang, 6000)
  assert.deepEqual(await board(), [cash.id])
  assert.equal((await customer('somchai')('GET', `/api/orders/${cash.id}`)).status, 404, 'orders are private')
  for (const to of ['PREPARING', 'READY', 'PREPARING', 'READY', 'PICKED_UP']) assert.equal(ok(await move(cash.id, to)).status, to)
  refused(await move(cash.id, 'READY'), 409, 'invalid_transition')
  assert.deepEqual(await board(), [])

  say('transfer: order, say it is paid, the shop sees the money, done, picked up')
  const paid = ok(await order('ploy', 'promptpay'))
  assert.equal(paid.status, 'PENDING_PAYMENT')
  assert.ok(paid.pay_qr)
  ok(await customer('ploy')('POST', `/api/orders/${paid.id}/paid`))
  refused(await customer('ploy')('POST', `/api/orders/${paid.id}/cancel`), 409, 'claimed')
  assert.ok(ok(await move(paid.id, 'PREPARING')).paid_at)
  for (const to of ['READY', 'PICKED_UP']) ok(await move(paid.id, to))

  say('sold out, cancelled, and closed')
  const last = ok(await order('ann', 'cash', rare))
  refused(await order('bee', 'cash', rare), 409, 'sold_out')
  ok(await customer('ann')('POST', `/api/orders/${last.id}/cancel`))
  ok(await order('bee', 'cash', rare)) // the plate came back
  ok(await staff('PATCH', '/api/shop/settings', { accepting_orders: false }))
  refused(await order('cat'), 409, 'closed')
  ok(await staff('PATCH', '/api/shop/settings', { accepting_orders: true }))

  say('ten more orders at once, then one with an estimated time that nobody is shown')
  const rush = await Promise.all(Array.from({ length: 10 }, (_, i) => order(`rush${i}`).then(ok)))
  assert.equal(new Set(rush.map((o) => o.order_no)).size, 10)
  for (const o of rush) for (const to of ['PREPARING', 'READY']) ok(await move(o.id, to))
  const timed = ok(await order('dao'))
  for (const r of [await customer('dao')('GET', '/api/orders/mine'), await staff('GET', '/api/shop/orders')]) {
    assert.ok(r.text.includes(timed.id))
    assert.doesNotMatch(r.text, /queue_ahead|ready_from|ready_by|ready_at/)
  }
  for (const to of ['PREPARING', 'READY']) ok(await move(timed.id, to))

  say('for later: the customer chooses a pickup time')
  const quarter = 15 * 60_000
  const pickup_at = new Date(Math.ceil((Date.now() + 60 * 60_000) / quarter) * quarter).toISOString()
  const later = (at, key) => customer('fon')('POST', '/api/orders',
    { items: [{ menu_item_id: rice, qty: 1 }], pickup_at: at }, { 'Idempotency-Key': key })
  refused(await later(pickup_at, 'later-off'), 409, 'pickup_unavailable') // until the shop switches it on
  ok(await staff('PATCH', '/api/shop/settings', { pickup_on: true }))
  refused(await later(new Date(Math.floor(Date.now() / quarter) * quarter).toISOString(), 'later-too-soon'), 409, 'pickup_unavailable')
  const booked = ok(await later(pickup_at, 'later-fine'))
  assert.equal(booked.pickup_at, pickup_at)
  for (const to of ['PREPARING', 'READY', 'PICKED_UP']) ok(await move(booked.id, to))

  say('backup, its report, and putting it back')
  const { text: file } = await owner('GET', '/api/shop/backup')
  assert.equal(report(file).all.measured, 1)
  assert.equal(report(file).all.inTime, 1)
  const [first, ...lines] = file.trimEnd().split('\n')
  const { version, at } = JSON.parse(first)
  ok(await owner('POST', '/api/shop/restore', { version, at, replace: true }))
  for (const l of lines) ok(await owner('POST', '/api/shop/restore/line', l))
  const again = (await owner('GET', '/api/shop/backup')).text.trimEnd().split('\n')
  // Restoring marks old orders as told to the owner and to the shop's devices, so that no late message goes out.
  const orders = (list) => list.map((l) => JSON.parse(l)).flatMap((l) => l.orders && l.kind === 'orders' ? l.orders : [])
    .map((o) => ({ ...o, order: { ...o.order, shop_alerted_at: 0, ring_at: null } }))
  assert.equal(orders(lines).length, 16)
  assert.deepEqual(orders(again), orders(lines))
  ok(await order('eve')) // and the shop is open again

  say('the owner changes the PINs and the PromptPay number without a deploy')
  const qr = async () => ok(await order(`qr${n}`, 'promptpay')).pay_qr
  assert.match(await qr(), /0066812345678/)
  refused(await owner('PATCH', '/api/shop/access', { owner_pin: 'wrong', promptpay_id: '0899999999' }), 403, 'wrong_pin')
  ok(await owner('PATCH', '/api/shop/access', { owner_pin: '123456', promptpay_id: '0899999999' }))
  assert.match(await qr(), /0066899999999/)
  ok(await owner('PATCH', '/api/shop/access', { owner_pin: '123456', new_shop_pin: 'staff-pin-2', new_owner_pin: 'owner-pin-2' }))
  assert.equal((await staff('GET', '/api/shop/orders')).status, 401, 'the old PIN is out')
  for (const pin of ['staff-pin-2', 'owner-pin-2']) ok(await (await login(pin))('GET', '/api/shop/orders'))
}

const LIMIT_S = 90 // a good run takes a few seconds
let timer
try {
  await Promise.race([
    day(),
    new Promise((_, stop) => {
      timer = setTimeout(() => stop(new Error(`not done after ${LIMIT_S} seconds`)), LIMIT_S * 1000)
      for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => stop(new Error(`stopped by ${signal}`)))
    }),
  ])
  console.log('\nThe whole day works.')
} catch (e) {
  console.error(`\nFAILED at "${step}": ${e.stack}\n\nWorker log:\n${log.slice(-4000)}`)
  process.exitCode = 1
} finally {
  clearTimeout(timer)
  worker.kill()
  await Promise.race([stopped, new Promise((r) => setTimeout(r, 5000))])
  if (worker.exitCode === null && worker.signalCode === null) worker.kill('SIGKILL')
  rmSync(tmp, { recursive: true, force: true })
}
process.exit()
