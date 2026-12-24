import { runDurableObjectAlarm, evictDurableObject } from 'cloudflare:test'
import { createHmac } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SESSION_TTL, signSession } from '../src/auth'
import { loadConfig } from '../src/config'
import type { Order } from '../src/store'
import { api, at, cookiesOf, dish, env, errorCode, inShop, MINUTE, newShop, shopStub, type Req } from './helpers'

beforeEach(newShop)
afterEach(() => {
  vi.restoreAllMocks()
  for (const k of ['DEV_AUTH', 'LINE_CHANNEL_SECRET', 'LINE_CHANNEL_ACCESS_TOKEN', 'LINE_LOGIN_CHANNEL_ID', 'SHOP_ALERT_LINE_USER_IDS'] as const) delete env[k]
  env.DEV_AUTH = 'true'
  env.PROMPTPAY_ID = '0812345678'
  delete env.SHOP_PIN
})

const iso = (ms: number) => new Date(ms).toISOString()
const order = (user: string, key: string, id: number, qty = 1, over: object = {}) =>
  api('/api/orders', {
    method: 'POST', user, headers: { 'Idempotency-Key': key },
    body: { items: [{ menu_item_id: id, qty, options: [] }], note: '', payment_method: 'cash', ...over },
  })
const login = async (pin = '1234', r: Req = {}) => api('/api/shop/login', { method: 'POST', body: { pin }, ...r })
const shopCookie = async () => cookiesOf(await login())
const ownerCookie = async () => cookiesOf(await login('123456'))
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3])
const tally = async (all: Promise<Response>[]) => {
  const out: Record<string, number> = {}
  for (const res of await Promise.all(all)) {
    const k = res.ok ? String(res.status) : await errorCode(res)
    out[k] = (out[k] ?? 0) + 1
  }
  return out
}

describe('many requests at once', () => {
  it('50 customers, 10 plates: exactly 10 orders', async () => {
    const id = await inShop((s) => dish(s, { daily_limit: 10 }))
    expect(await tally(Array.from({ length: 50 }, (_, i) => order(`U${i}`, `key-${i}-xx`, id)))).toEqual({ 201: 10, sold_out: 40 })
    await inShop((s) => expect(s.menuForShop()[0]).toMatchObject({ sold_today: 10, remaining: 0 }))
  })
  it('20 identical requests: one order', async () => {
    const id = await inShop((s) => dish(s, { daily_limit: 100 }))
    const all = await Promise.all(Array.from({ length: 20 }, () => order('U1', 'same-key', id, 2)))
    expect(all.filter((r) => r.status === 201)).toHaveLength(1)
    expect(new Set(await Promise.all(all.map(async (r) => ((await r.json()) as Order).id))).size).toBe(1)
    await inShop((s) => expect(s.menuForShop()[0].sold_today).toBe(2))
  })
  it('30 cancels: everything given back', async () => {
    const [a, b] = await inShop((s) => [dish(s, { daily_limit: 1000 }), dish(s, { daily_limit: 1000 })])
    const ids = await Promise.all(Array.from({ length: 30 }, async (_, i) => {
      const items = [a, b].map((id) => ({ menu_item_id: id, qty: 1 }))
      return ((await (await order(`U${i}`, `key-${i}-xx`, a, 1, { items })).json()) as Order).id
    }))
    // Every cancel is sent twice; the second of each pair must change nothing.
    const cancels = ids.flatMap((id, i) => [1, 2].map(() => api(`/api/orders/${id}/cancel`, { method: 'POST', user: `U${i}` })))
    expect(await tally(cancels)).toEqual({ 200: 30, invalid_transition: 30 })
    await inShop((s) => expect(s.menuForShop().map((m) => m.sold_today)).toEqual([0, 0]))
  })
})

describe('customers', () => {
  it('see the menu, the queue and only their own orders', async () => {
    const id = await inShop((s) => dish(s))
    expect(await (await api('/api/menu')).json()).toMatchObject({ items: [{ id, name: 'กะเพรา' }] })
    expect(await (await api('/api/status')).json()).toEqual({
      open: true, queue: 0, accepting_orders: true, open_minute: 600, close_minute: 1200,
      payment_methods: ['cash', 'promptpay'], pay_within_secs: 900,
      pickup_on: true, pickup_lead: 20, pickup_until: iso(at(20)),
    })

    const o = (await (await order('UA', 'key-1-xx', id)).json()) as Record<string, unknown>
    expect(o).toMatchObject({ order_no: '001', idempotency_key: 'key-1-xx', created_at: iso(at(11)) })
    expect(Object.keys(o)).not.toContain('line_user_id')
    expect(Object.keys(o)).not.toContain('seen_at')
    expect(Object.keys(o)).not.toContain('ready_notice')
    expect(await (await api('/api/orders/mine', { user: 'UA' })).json()).toMatchObject({ orders: [{ id: o.id, ahead: 0 }] })
    expect((await api(`/api/orders/${o.id}`, { user: 'UA' })).status).toBe(200)
    expect((await api(`/api/orders/${o.id}`, { user: 'UB' })).status).toBe(404)
    expect(await (await api('/api/orders/mine', { user: 'UB' })).json()).toEqual({ orders: [] })
    expect((await api('/api/orders/mine')).status).toBe(401)

    const history = async (user: string) => (await api('/api/orders/history', { user })).json()
    expect(await history('UA')).toEqual({ orders: [], more: false }) // still being made
    await api(`/api/orders/${o.id}/cancel`, { method: 'POST', user: 'UA' })
    expect(await history('UA')).toMatchObject({ orders: [{ id: o.id, status: 'CANCELLED' }], more: false })
    expect(JSON.stringify(await history('UA'))).not.toContain('line_user_id')
    expect(await history('UB')).toEqual({ orders: [], more: false })
    expect((await api('/api/orders/history')).status).toBe(401)
  })
  it('get the PromptPay QR only while it waits for payment', async () => {
    const id = await inShop((s) => dish(s))
    const o = (await (await order('UA', 'key-1-xx', id, 1, { payment_method: 'promptpay' })).json()) as Order & { pay_qr: string }
    expect(o.pay_qr).toContain('540560.00')
    const cookie = await shopCookie()
    const board = await (await api('/api/shop/orders', { cookie })).text()
    expect(board).toContain(o.id)
    expect(board).not.toContain('pay_qr')
    expect(board).not.toContain('key-1-xx')
    await api(`/api/shop/orders/${o.id}`, { method: 'PATCH', cookie, body: { status: 'PREPARING' } })
    expect(await (await api(`/api/orders/${o.id}`, { user: 'UA' })).text()).not.toContain('pay_qr')
  })
  it('cannot choose PromptPay when the shop has none', async () => {
    delete env.PROMPTPAY_ID
    const id = await inShop((s) => dish(s))
    expect(await (await api('/api/status')).json()).toMatchObject({ payment_methods: ['cash'] })
    expect(await errorCode(await order('UA', 'key-1-xx', id, 1, { payment_method: 'promptpay' }))).toBe('invalid')
  })
  it('get a clear error for bad input', async () => {
    const id = await inShop((s) => dish(s))
    expect(await errorCode(await order('UA', 'short', id))).toBe('idempotency_key')
    const bad: object[] = [{ typo: 1 }, { items: 'x' }, { items: [{ menu_item_id: '1' }] }, { items: [{ menu_item_id: id, qty: 1.5 }] }, { pickup_at: 'soon' }, { pickup_at: at(12) }]
    for (const [i, over] of bad.entries()) expect(await errorCode(await order('UA', `key-${i}-xx`, id, 1, over))).toBe('bad_json')
    expect(await errorCode(await order('UA', 'key-7-xx', id, 1, { payment_method: 'bitcoin' }))).toBe('invalid')
    expect(await errorCode(await order('UA', 'key-9-xx', id, 1, { note: 'x'.repeat(70_000) }))).toBe('bad_json')
    const raw = { method: 'POST', user: 'UA', headers: { 'Idempotency-Key': 'key-10-x' } }
    for (const body of ['{', 'null', '[]']) expect(await errorCode(await api('/api/orders', { ...raw, body }))).toBe('bad_json')
  })
  it('are whoever LINE says they are', async () => {
    env.LINE_LOGIN_CHANNEL_ID = '123'
    const line = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_, init) => {
      const form = init?.body as URLSearchParams
      expect(form.get('client_id')).toBe('123')
      return form.get('id_token') === 'genuine'
        ? Response.json({ sub: 'U-real', exp: Date.now() / 1000 + 3600 })
        : Response.json({ error: 'invalid_request' }, { status: 400 })
    })
    const mine = (t: string) => api('/api/orders/mine', { headers: { Authorization: `Bearer ${t}` } })
    expect((await mine('forged')).status).toBe(401)
    expect([(await mine('genuine')).status, (await mine('genuine')).status]).toEqual([200, 200])
    expect(line).toHaveBeenCalledTimes(2) // the second "genuine" was remembered
    const now = Date.now()
    vi.spyOn(Date, 'now').mockReturnValue(now + 6 * MINUTE)
    await mine('genuine')
    expect(line).toHaveBeenCalledTimes(3) // but not for long
    line.mockImplementation(async () => Response.json({ sub: 'U-real', exp: (now + 7 * MINUTE) / 1000 }))
    await mine('ends-soon')
    vi.mocked(Date.now).mockReturnValue(now + 8 * MINUTE)
    line.mockImplementation(async () => Response.json({}, { status: 400 }))
    expect((await mine('ends-soon')).status).toBe(401) // never longer than LINE said
    line.mockRejectedValue(new Error('LINE is down'))
    expect((await mine('someone-else')).status).toBe(503) // not 401: nobody said they are not a customer
  })
  it('are named to the kitchen by LINE, not by the page', async () => {
    env.LINE_LOGIN_CHANNEL_ID = '123'
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      Response.json({ sub: 'U-real', name: 'Nok', exp: Date.now() / 1000 + 3600 }))
    const id = await inShop((s) => dish(s))
    const send = (over: object) => api('/api/orders', {
      method: 'POST', headers: { Authorization: 'Bearer named', 'Idempotency-Key': 'named-order' },
      body: { items: [{ menu_item_id: id, qty: 1, options: [] }], ...over },
    })
    expect(await errorCode(await send({ customer_name: 'Boss' }))).toBe('bad_json')
    expect(await (await send({})).json()).toMatchObject({ customer_name: 'Nok' })
  })
  it('cancel only their own order', async () => {
    const id = await inShop((s) => dish(s))
    const o = (await (await order('UA', 'key-1-xx', id)).json()) as Order
    const cancel = async (user: string) => (await api(`/api/orders/${o.id}/cancel`, { method: 'POST', user })).status
    expect(await cancel('UB')).toBe(404)
    await inShop((s) => expect(s.getOrder(o.id).status).toBe('CONFIRMED'))
    expect([await cancel('UA'), await cancel('UA')]).toEqual([200, 409])
  })
  it('pay the total they were shown, or nothing is ordered', async () => {
    const id = await inShop((s) => dish(s))
    expect(await errorCode(await order('UA', 'key-1-xx', id, 1, { expected_total_satang: 5900 }))).toBe('price_changed')
    expect((await order('UA', 'key-1-xx', id, 1, { expected_total_satang: 6000 })).status).toBe(201)
  })
  it('get their first order back when they resend it changed', async () => {
    const id = await inShop((s) => dish(s))
    const first = (await (await order('UA', 'key-1-xx', id, 1)).json()) as Order
    for (const changed of [await order('UA', 'key-1-xx', id, 3, { note: 'แก้' }), await order('UA', 'key-1-xx', id, 1, { items: [] })]) {
      expect(changed.status).toBe(200)
      expect(await changed.json()).toMatchObject({ id: first.id, note: first.note, items: [{ qty: 1 }] })
    }
    await inShop((s) => expect(s.activeOrders()).toHaveLength(1))
  })
})

describe('the kitchen screen', () => {
  it('needs a session, renewed past half its life', async () => {
    expect((await api('/api/shop/orders')).status).toBe(401)
    const secret = loadConfig(env).sessionKeys.shop
    const now = Math.floor(Date.now() / 1000)
    const ask = (left: number) => api('/api/shop/orders', { cookie: `shop_session=${signSession(secret, 'shop', now + left)}` })
    const fresh = await ask(SESSION_TTL - 60)
    const old = await ask(SESSION_TTL / 2 - 60)
    expect([fresh.status, fresh.headers.has('Set-Cookie')]).toEqual([200, false])
    expect([old.status, old.headers.has('Set-Cookie')]).toEqual([200, true])
    expect((await ask(-60)).status).toBe(401)
  })
  it('logs everyone out when its PIN changes', async () => {
    const old = await shopCookie()
    env.SHOP_PIN = 'new-pin-9'
    expect((await api('/api/shop/orders', { cookie: old })).status).toBe(401)
    const fresh = cookiesOf(await login('new-pin-9'))
    expect((await api('/api/shop/orders', { cookie: fresh })).status).toBe(200)
  })
  it('sets cookies scripts cannot read, Secure on https', async () => {
    const res = await login()
    expect(res.status).toBe(204)
    expect(res.headers.getSetCookie()[0]).toMatch(/^shop_session=.*Path=\/api\/shop; Max-Age=43200; HttpOnly; SameSite=Lax$/)
    expect((await login('1234', { origin: 'https://localhost' })).headers.get('Set-Cookie')).toMatch(/; Secure$/)
  })
  it('slows down PIN guessing without locking out the shop', async () => {
    const from = (ip: string, pin: string) => login(pin, { ip }).then((r) => r.status)
    expect(await Promise.all(Array.from({ length: 8 }, () => from('198.51.100.7', '0000'))))
      .toSatisfy((all: number[]) => all.filter((s) => s === 401).length === 5 && all.filter((s) => s === 429).length === 3)
    expect(await from('198.51.100.7', '1234')).toBe(429)
    expect(await from('203.0.113.9', '1234')).toBe(204)
    // One IPv6 customer switching addresses is still one customer.
    for (let i = 0; i < 5; i++) await from(`2001:db8:1:2::${i + 1}`, '0000')
    expect(await from('2001:db8:1:2::ffff', '1234')).toBe(429)
    expect(await from('2001:db8:1:3::1', '1234')).toBe(204)
  })
  it('knows the owner from staff by the PIN', async () => {
    const role = async (cookie: string) => ((await (await api('/api/shop/settings', { cookie })).json()) as { is_owner: boolean }).is_owner
    expect(await role(await shopCookie())).toBe(false)
    expect(await role(await ownerCookie())).toBe(true)
    // Staff logging in on the owner's screen, and logging out, both take the owner's rights away.
    expect((await login()).headers.getSetCookie()[1]).toMatch(/^owner_session=;.*Max-Age=0/)
    const out = (await api('/api/shop/login', { method: 'DELETE' })).headers.getSetCookie()
    expect(out.map((c) => /^(\w+)=;.*Max-Age=0/.exec(c)?.[1])).toEqual(['shop_session', 'owner_session'])
    for (let i = 0; i < 8; i++) expect((await login('123456')).status).toBe(204) // right PINs cost nothing
  })
  it('keeps the owner logged in as long as the kitchen', async () => {
    const { sessionKeys } = loadConfig(env)
    const exp = Math.floor(Date.now() / 1000) + SESSION_TTL / 2 - 60
    const cookie = (['shop', 'owner'] as const).map((k) => `${k}_session=${signSession(sessionKeys[k], k, exp)}`).join('; ')
    expect(cookiesOf(await api('/api/shop/orders', { cookie }))).toMatch(/^shop_session=.+; owner_session=.+$/)
  })
  it('changes the menu only with the owner PIN', async () => {
    const id = await inShop((s) => dish(s))
    const staff = await shopCookie()
    const input = { name: 'ผัดไทย', price_satang: 6000, options: [], daily_limit: null }
    const calls: [string, string, unknown][] = [
      ['POST', '/api/shop/menu', input], ['PUT', `/api/shop/menu/${id}`, input], ['DELETE', `/api/shop/menu/${id}`, undefined],
      ['POST', `/api/shop/menu/${id}/restore`, undefined], ['PUT', '/api/shop/menu-order', { ids: [id] }],
      ['GET', '/api/shop/sales', undefined], ['PUT', `/api/shop/menu/${id}/photo`, JPEG], ['DELETE', `/api/shop/menu/${id}/photo`, undefined],
    ]
    const stolen = `${staff}; ${staff.replace('shop_session', 'owner_session')}` // their own cookie under the owner's name
    for (const [method, path, body] of calls) {
      expect((await api(path, { method, body })).status).toBe(401)
      expect((await api(path, { method, body, cookie: staff })).status).toBe(403)
      expect((await api(path, { method, body, cookie: stolen })).status).toBe(403)
    }
    const boss = await ownerCookie()
    const done: number[] = []
    for (const [method, path, body] of calls) done.push((await api(path, { method, body, cookie: boss })).status)
    expect(done).toEqual([201, 200, 200, 200, 204, 200, 200, 200])
    expect(await (await api('/api/shop/menu', { cookie: boss })).json()).toMatchObject({ is_owner: true })
    expect((await api(`/api/shop/menu/${id}`, { method: 'PATCH', body: { is_available: false }, cookie: staff })).status).toBe(200)
  })
  it('refuses a sales period that does not exist', async () => {
    const cookie = await ownerCookie()
    for (const q of ['period=year', 'date=2036-02-30', 'date=today', 'date=']) {
      expect([q, (await api(`/api/shop/sales?${q}`, { cookie })).status]).toEqual([q, 400])
    }
  })
  it('gives customers the photo of a dish', async () => {
    const id = await inShop((s) => dish(s))
    const cookie = await ownerCookie()
    const put = async (body: Uint8Array) => api(`/api/shop/menu/${id}/photo`, { method: 'PUT', body, cookie })
    const shown = async () => ((await (await api('/api/menu')).json()) as { items: { photo: string | null }[] }).items[0].photo
    expect(await shown()).toBeNull()
    expect((await put(new TextEncoder().encode('<svg onload=alert(1)>'))).status).toBe(400)
    expect((await put(new Uint8Array(400 * 1024 + 1).fill(0xff))).status).toBe(400)
    expect((await put(JPEG)).status).toBe(200)

    const first = await shown()
    const res = await api(`/api/photos/${first}`)
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(JPEG)
    expect(res.headers.get('Content-Type')).toBe('image/jpeg')
    expect(res.headers.get('Cache-Control')).toBe('public, max-age=31536000, immutable')

    await put(new Uint8Array([...JPEG, 9])) // another photo is another address
    expect(await shown()).not.toBe(first)
    const gone = await api(`/api/photos/${first}`)
    expect([gone.status, gone.headers.get('Cache-Control')]).toEqual([404, 'no-store'])
    await api(`/api/shop/menu/${id}/photo`, { method: 'DELETE', cookie })
    expect(await shown()).toBeNull()
    expect(await inShop((_s, _shop, state) => state.storage.sql.exec('SELECT COUNT(*) AS n FROM menu_photos').one().n)).toBe(0)
  })
  it('is told at once about a new order, even after the object slept', async () => {
    const id = await inShop((s) => dish(s))
    expect((await api('/api/shop/stream', { headers: { Upgrade: 'websocket' } })).status).toBe(401)
    const res = await api('/api/shop/stream', { cookie: await shopCookie(), headers: { Upgrade: 'websocket' } })
    expect(res.status).toBe(101)
    const ws = res.webSocket!
    const got: unknown[] = []
    ws.addEventListener('message', (e) => got.push(e.data))
    ws.accept()
    await evictDurableObject(shopStub())
    await inShop((_, shop) => void (shop.clock = () => at(11)))
    ws.send('ping')
    await order('UA', 'key-1-xx', id)
    await vi.waitFor(() => expect(got.sort()).toEqual(['changed', 'pong']))

    const o = (await inShop((s) => s.activeOrders()))[0]
    got.length = 0
    await api(`/api/orders/${o.id}/cancel`, { method: 'POST', user: 'UA' })
    await vi.waitFor(() => expect(got).toEqual(['changed']))

    await order('UA', 'key-2-xx', id, 1, { payment_method: 'promptpay' })
    await vi.waitFor(() => expect(got).toHaveLength(2))
    got.length = 0
    await inShop((_, shop) => void (shop.clock = () => at(11, 15)))
    await runDurableObjectAlarm(shopStub()) // expires it
    await vi.waitFor(() => expect(got).toEqual(['changed']))
    ws.close()
  })
  it('settles a transfer the customer reported', async () => {
    const id = await inShop((s) => dish(s))
    const o = (await (await order('UA', 'key-1-xx', id, 1, { payment_method: 'promptpay' })).json()) as Order
    const cookie = await shopCookie()
    const claim = (user?: string) => api(`/api/orders/${o.id}/paid`, { method: 'POST', user })
    expect([(await claim()).status, (await claim('UB')).status]).toEqual([401, 404])
    expect(await (await claim('UA')).json()).toMatchObject({ claimed_at: iso(at(11)) })
    const notPaid = (c?: string) => api(`/api/shop/orders/${o.id}/not-paid`, { method: 'POST', cookie: c })
    expect((await notPaid()).status).toBe(401)
    expect(await (await notPaid(cookie)).json()).toMatchObject({ denied_at: iso(at(11)), pay_by: iso(at(11, 15)) })
    expect((await api('/api/shop/orders/expired')).status).toBe(401)
    await inShop((s) => void s.transition(o.id, 'EXPIRED', { kind: 'system' }))
    expect(await (await api('/api/shop/orders/expired', { cookie })).json()).toMatchObject({ orders: [{ id: o.id }] })
  })
  it('works through an order from new to picked up', async () => {
    const id = await inShop((s) => dish(s))
    const o = (await (await order('UA', 'key-1-xx', id)).json()) as Order
    const cookie = await shopCookie()
    const set = async (status: string) => (await api(`/api/shop/orders/${o.id}`, { method: 'PATCH', cookie, body: { status } })).status
    expect(await (await api(`/api/shop/orders/${o.id}/seen`, { method: 'POST', cookie })).json()).toMatchObject({ seen_at: iso(at(11)) })
    expect([await set('READY'), await set('nonsense')]).toEqual([409, 409])
    expect([await set('PREPARING'), await set('READY'), await set('PICKED_UP')]).toEqual([200, 200, 200])
    expect(await (await api('/api/shop/orders', { cookie })).json()).toEqual({ orders: [] })
    expect((await api('/api/shop/settings', { method: 'PATCH', cookie, body: {} })).status).toBe(400)
    expect(await (await api('/api/shop/settings', { method: 'PATCH', cookie, body: { close_minute: 660 } })).json()).toMatchObject({ close_minute: 660, open: false })
  })
})

describe('the alarm', () => {
  /** Stands in for LINE; returns the pushes it gets. Strangers blocked the shop or never added it. */
  const sendTo = (answer: (body: { to: string }, n: number) => Response, strangers: string[] = []) => {
    env.LINE_CHANNEL_ACCESS_TOKEN = 'token'
    let n = 0
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      const profileOf = /\/profile\/(.+)$/.exec(String(url))?.[1]
      if (profileOf) return new Response('{}', { status: strangers.includes(profileOf) ? 404 : 200 })
      sent.push(init!)
      return answer(JSON.parse(String(init?.body)), ++n)
    })
    const sent: RequestInit[] = []
    return sent
  }
  const statuses = () => inShop((_, __, state) =>
    state.storage.sql.exec('SELECT status, attempts FROM notifications ORDER BY line_user_id').toArray())
  const setClock = (ms: number) => inShop((_, shop) => void (shop.clock = () => ms))

  it('expires an unpaid order by itself and tells the customer', async () => {
    const id = await inShop((s) => dish(s))
    const o = (await (await order('UA', 'key-1-xx', id, 1, { payment_method: 'promptpay' })).json()) as Order
    expect(await inShop((_, __, state) => state.storage.getAlarm())).toBe(at(11, 15))
    const line = sendTo(() => Response.json({}))
    await setClock(at(11, 15))
    expect(await runDurableObjectAlarm(shopStub())).toBe(true)
    await inShop((s) => expect(s.getOrder(o.id).status).toBe('EXPIRED'))
    expect(line).toHaveLength(1)
    expect(await statuses()).toEqual([{ status: 'SENT', attempts: 1 }])
    expect(await inShop((_, __, state) => state.storage.getAlarm())).toBeNull() // nothing left to do
  })
  it('alerts the owner about an order nobody saw', async () => {
    env.SHOP_ALERT_LINE_USER_IDS = 'U' + 'a'.repeat(32)
    const line = sendTo(() => Response.json({}))
    const id = await inShop((s) => dish(s))
    await order('UA', 'key-1-xx', id)
    expect(await inShop((_, __, state) => state.storage.getAlarm())).toBe(at(11, 3))
    await setClock(at(11, 3))
    await runDurableObjectAlarm(shopStub())
    expect(line).toHaveLength(1)
    expect(String(line[0].body)).toContain('ยังไม่มีใครกดรับ')
  })
  it('moves forward when something more urgent comes up', async () => {
    const id = await inShop((s) => dish(s))
    const alarm = () => inShop((_, __, state) => state.storage.getAlarm())
    await order('UA', 'key-1-xx', id, 1, { payment_method: 'promptpay' })
    expect(await alarm()).toBe(at(11, 15))
    const o = (await (await order('UB', 'key-2-xx', id)).json()) as Order
    const cookie = await shopCookie()
    for (const status of ['PREPARING', 'READY']) await api(`/api/shop/orders/${o.id}`, { method: 'PATCH', cookie, body: { status } })
    expect(await alarm()).toBe(at(11) + 8_000)
  })
  it('does not call a message sent when LINE cannot deliver it', async () => {
    const id = await inShop((s) => dish(s))
    const cookie = await shopCookie()
    for (const user of ['UA', 'UB']) {
      const o = (await (await order(user, 'key-1-xx', id)).json()) as Order
      for (const status of ['PREPARING', 'READY']) await api(`/api/shop/orders/${o.id}`, { method: 'PATCH', cookie, body: { status } })
    }
    const line = sendTo(() => Response.json({}), ['dev:UB']) // LINE says 200 to both
    await setClock(at(11, 1))
    await runDurableObjectAlarm(shopStub())
    expect(line).toHaveLength(2)
    await inShop((s) => expect(s.activeOrders().map((o) => [o.line_user_id, o.ready_notice]).sort()).toEqual([['dev:UA', 'SENT'], ['dev:UB', 'FAILED']]))
  })
  it('sends at most 20 at a time, the rest right after', async () => {
    await inShop((s) => {
      const id = dish(s)
      for (let i = 0; i < 25; i++) {
        const { order: o } = s.createOrder({ userId: `U${i}`, key: 'k', lines: [{ menu_item_id: id, qty: 1, options: [] }], note: '', payment: 'cash', payWithinMs: 0 })
        for (const to of ['PREPARING', 'READY'] as const) s.transition(o.id, to, { kind: 'shop' })
      }
    })
    const line = sendTo(() => Response.json({}))
    await api('/healthz')
    await setClock(at(11, 1))
    await runDurableObjectAlarm(shopStub())
    expect(line).toHaveLength(20) // two requests each; the free plan allows 50 per run
    await runDurableObjectAlarm(shopStub())
    expect(line).toHaveLength(25)
  })
  it('retries what may pass, with the same key, and gives up on the rest', async () => {
    const ready = (user: string) => inShop((s) => {
      const { order: o } = s.createOrder({ userId: user, key: `key-${user}`, lines: [{ menu_item_id: dish(s), qty: 1, options: [] }], note: '', payment: 'cash', payWithinMs: 0 })
      s.transition(o.id, 'PREPARING', { kind: 'shop' })
      s.transition(o.id, 'READY', { kind: 'shop' })
    })
    for (const u of ['U1-ok', 'U2-busy', 'U3-blocked', 'U4-sent-before']) await ready(u)
    const answers: Record<string, number> = { 'U1-ok': 200, 'U2-busy': 429, 'U3-blocked': 400, 'U4-sent-before': 409 }
    const line = sendTo(({ to }) => new Response('{}', { status: answers[to] }))
    await api('/healthz') // any call sets the alarm
    await setClock(at(11, 1))
    await runDurableObjectAlarm(shopStub())
    expect(await statuses()).toEqual([
      { status: 'SENT', attempts: 1 }, { status: 'PENDING', attempts: 1 }, { status: 'FAILED', attempts: 1 }, { status: 'SENT', attempts: 1 },
    ])
    for (let n = 2; n <= 5; n++) {
      await setClock(at(11, n * 10))
      expect(await runDurableObjectAlarm(shopStub())).toBe(true)
    }
    expect((await statuses())[1]).toEqual({ status: 'FAILED', attempts: 5 })
    const keys = line.filter((i) => String(i.body).includes('U2-busy')).map((i) => (i.headers as Record<string, string>)['X-Line-Retry-Key'])
    expect([keys.length, new Set(keys).size]).toEqual([5, 1])
  })
})

describe('the LINE webhook', () => {
  const send = (body: string, secret = 'channel-secret') =>
    api('/webhook/line', { method: 'POST', body, headers: { 'X-Line-Signature': createHmac('sha256', secret).update(body).digest('base64') } })
  const event = JSON.stringify({ events: [{ type: 'message', webhookEventId: 'E1', replyToken: 'r', message: { type: 'text', text: 'กะเพรา 2' } }] })

  it('answers each event once, and only if LINE signed it', async () => {
    expect((await send(event)).status).toBe(503) // not set up yet
    env.LINE_CHANNEL_SECRET = 'channel-secret'
    env.LINE_CHANNEL_ACCESS_TOKEN = 'token'
    const line = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({}))
    expect((await send(event, 'wrong')).status).toBe(401)
    expect([(await send(event)).status, (await send(event)).status, (await send('{"events":[]}')).status]).toEqual([200, 200, 200])
    await vi.waitFor(() => expect(line).toHaveBeenCalled())
    await new Promise((r) => setTimeout(r, 50))
    expect(line).toHaveBeenCalledOnce()
    expect(String(line.mock.calls[0][1]?.body)).toContain('ยังไม่ใช่การสั่งอาหาร')
  })
})

describe('a public address', () => {
  it('never accepts dev mode', async () => {
    const res = await api('/api/orders/mine', { user: 'anyone', origin: 'https://order.example.workers.dev' })
    expect(res.status).toBe(503)
    expect(await res.text()).toContain('DEV_AUTH')
  })
  it('stays closed until the settings are complete, and says which', async () => {
    delete env.DEV_AUTH
    const res = await api('/healthz', { origin: 'https://order.example.workers.dev' })
    expect(res.status).toBe(503)
    expect(await res.text()).toContain('SHOP_PIN')
  })
  it('answers unknown paths with 404', async () => {
    for (const p of ['/api/nope', '/api/orders/a/b/c', '/api/shop/orders/%00', '/webhook/x']) expect((await api(p)).status).toBe(404)
    expect((await api('/api/menu', { method: 'DELETE' })).status).toBe(404)
  })
})
