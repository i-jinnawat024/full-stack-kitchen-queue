// A lunch rush against the real server: customers arrive, look at the menu and
// the free pickup times, think for a few seconds, order, then watch their order
// while the kitchen works through the queue.
//
//   make loadtest                                   # 200 customers over 5 minutes
//   CUSTOMERS=500 DURATION=3m make loadtest
//
// What counts as a failure: a 5xx, a timeout, or a slow answer. A 409 "sold out"
// or "slot full" is the system working (the business rule said no), so it is
// counted separately and does not fail the run.
import http from 'k6/http'
import { check, sleep } from 'k6'
import { Counter, Rate } from 'k6/metrics'

const BASE = __ENV.BASE_URL || 'http://localhost:8080'
const PIN = __ENV.SHOP_PIN || '1234'
const CUSTOMERS = Number(__ENV.CUSTOMERS || 200)
const DURATION = __ENV.DURATION || '5m'
const SECONDS = durationSeconds(DURATION)
const PRE_VUS = Math.max(50, Math.ceil(CUSTOMERS / 4))

const created = new Counter('orders_created')
const rejected = new Counter('orders_rejected') // tagged by code: sold_out, slot_full, ...
const unexpected = new Rate('unexpected_errors') // anything that is not 200/201/409 on ordering

export const options = {
  scenarios: {
    customers: {
      // One new customer every CUSTOMERS/SECONDS: the arrival rate stays what we
      // asked for even when the server slows down, which is what a real queue
      // at the door does (unlike a fixed number of users who wait for replies).
      executor: 'constant-arrival-rate',
      rate: CUSTOMERS,
      timeUnit: `${SECONDS}s`,
      duration: DURATION,
      preAllocatedVUs: PRE_VUS,
      maxVUs: Math.max(PRE_VUS * 2, CUSTOMERS * 2),
      exec: 'customer',
    },
    kitchen: {
      executor: 'constant-vus',
      vus: 2, // two people working the kitchen screen
      duration: DURATION,
      exec: 'kitchen',
    },
  },
  thresholds: {
    'http_req_duration{name:create_order}': ['p(95)<500'],
    'http_req_duration{name:menu}': ['p(95)<200'],
    'http_req_duration{name:slots}': ['p(95)<300'],
    'http_req_duration{name:my_orders}': ['p(95)<300'],
    'http_req_duration{name:kitchen_orders}': ['p(95)<500'],
    unexpected_errors: ['rate<0.001'],
  },
  summaryTrendStats: ['avg', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
}

function durationSeconds(d) {
  const m = /^(\d+)(s|m|h)$/.exec(d)
  if (!m) throw new Error(`DURATION must look like 90s, 5m or 1h, got ${d}`)
  return Number(m[1]) * { s: 1, m: 60, h: 3600 }[m[2]]
}

const rand = (n) => Math.floor(Math.random() * n)
const pick = (arr) => arr[rand(arr.length)]
const hex = (n) => Array.from({ length: n }, () => rand(16).toString(16)).join('')

export function setup() {
  const login = http.post(`${BASE}/api/shop/login`, JSON.stringify({ pin: PIN }), { headers: { 'Content-Type': 'application/json' } })
  if (login.status !== 204 && login.status !== 200) throw new Error(`shop login failed (${login.status}): is SHOP_PIN right?`)
  // Capacity is set to the most the shop allows (100 per slot); a real shop would turn customers
  // away at 12 per slot. Rejections still run the whole transaction, so they load the database too.
  const set = http.patch(`${BASE}/api/shop/settings`, JSON.stringify({ accepting_orders: true, slot_capacity: 100 }),
    { headers: { 'Content-Type': 'application/json' } })
  if (set.status !== 200) throw new Error(`could not open the shop (${set.status}) ${set.body}`)
  const slots = http.get(`${BASE}/api/slots`).json('slots')
  if (!slots || slots.length === 0) {
    throw new Error('no pickup slots are open right now. Run during opening hours, or start the server with SHOP_TIMEZONE set to a zone where it is daytime (loadtest/run.sh does this).')
  }
  const menu = http.get(`${BASE}/api/menu`).json('items')
  return { itemIds: menu.map((m) => m.id), limitedIds: menu.filter((m) => m.remaining !== null).map((m) => m.id) }
}

export function customer(data) {
  const hdr = { headers: { 'X-Dev-User': `load-${__VU}-${__ITER}-${hex(4)}`, 'Content-Type': 'application/json' } }

  http.get(`${BASE}/api/menu`, { tags: { name: 'menu' } })
  const slotRes = http.get(`${BASE}/api/slots`, { tags: { name: 'slots' } })
  const open = (slotRes.json('slots') || []).filter((s) => s.available)
  sleep(2 + Math.random() * 4) // choosing what to eat

  if (open.length === 0) return
  // Everyone wants the next two hours or so, which is what makes a few rows hot.
  const slot = pick(open.slice(0, 8))
  const lines = []
  for (let i = 0, n = 1 + rand(3); i < n; i++) {
    // Mix of dishes; the limited ones (a daily stock) are where customers collide.
    const id = Math.random() < 0.35 && data.limitedIds.length ? pick(data.limitedIds) : pick(data.itemIds)
    lines.push({ menu_item_id: id, qty: 1 + rand(2), options: [] })
  }
  const res = http.post(`${BASE}/api/orders`,
    JSON.stringify({ items: lines, note: '', pickup_at: slot.start, payment_method: 'cash' }),
    { headers: { ...hdr.headers, 'Idempotency-Key': `load-${hex(24)}` }, tags: { name: 'create_order' },
      responseCallback: http.expectedStatuses(200, 201, 409) })
  unexpected.add(![200, 201, 409].includes(res.status))
  if (res.status === 201) created.add(1)
  else if (res.status === 409) rejected.add(1, { code: res.json('error.code') })
  check(res, { 'order answered 200/201/409': (r) => [200, 201, 409].includes(r.status) })
  if (res.status !== 201) return

  // Watching the order, like the page does every 5 s.
  for (let i = 0; i < 3; i++) {
    sleep(5)
    const r = http.get(`${BASE}/api/orders/mine`, { ...hdr, tags: { name: 'my_orders' } })
    check(r, { 'my orders 200': (x) => x.status === 200 })
  }
}

export function kitchen() {
  // Each VU is one kitchen screen with its own session cookie.
  const jar = http.cookieJar()
  if (!jar.cookiesForURL(BASE).shop_session) {
    http.post(`${BASE}/api/shop/login`, JSON.stringify({ pin: PIN }), { headers: { 'Content-Type': 'application/json' } })
  }
  const list = http.get(`${BASE}/api/shop/orders`, { tags: { name: 'kitchen_orders' } })
  check(list, { 'kitchen list 200': (r) => r.status === 200 })
  // The kitchen does not finish an order the second it arrives: leave each one
  // alone for 20 s, and move a few at a time.
  const ripe = (list.json('orders') || []).filter((o) => Date.now() - Date.parse(o.created_at) > 20000)
  for (const o of ripe.slice(0, 3)) {
    const next = { CONFIRMED: 'PREPARING', PREPARING: 'READY', READY: 'PICKED_UP' }[o.status]
    if (!next) continue
    const r = http.patch(`${BASE}/api/shop/orders/${o.id}`, JSON.stringify({ status: next }),
      { headers: { 'Content-Type': 'application/json' }, tags: { name: 'kitchen_move' },
        // Two screens can move the same order; the loser gets 409 by design.
        responseCallback: http.expectedStatuses(200, 409) })
    check(r, { 'kitchen move 200/409': (x) => x.status === 200 || x.status === 409 })
  }
  sleep(2)
}
