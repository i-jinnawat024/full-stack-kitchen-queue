import { beforeEach, describe, expect, it } from 'vitest'
import type { Store } from '../src/store'
import { loadConfig } from '../src/config'
import { api, at, codeOf, cookiesOf, dish, env, errorCode, inShop, line, MINUTE, newOrder, newShop } from './helpers'

beforeEach(newShop)

const SHOP = { kind: 'shop' } as const
const cookie = async (pin = '123456') => cookiesOf(await api('/api/shop/login', { method: 'POST', body: { pin } }))
const place = (s: Store, user: string, key: string, id: number, payment: 'cash' | 'promptpay' = 'cash') =>
  s.createOrder(newOrder(user, key, [line(id, 2, ['ไม่เผ็ด'])], { payment, userName: 'Nok' })).order
const TABLES = ['menu_items', 'menu_photos', 'menu_daily_sales', 'daily_counters', 'orders', 'order_items', 'order_events']
/** Everything a backup must bring back, to compare. */
const everything = () => inShop((_, __, state) =>
  Object.fromEntries(TABLES.map((t) => [t, state.storage.sql.exec(`SELECT * FROM ${t}`).toArray().map((r) =>
    Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v instanceof ArrayBuffer ? [...new Uint8Array(v)] : v])))])))
const messages = () => inShop((_, __, state) => state.storage.sql.exec('SELECT id FROM notifications').toArray().length)

async function fill() {
  await inShop((s) => {
    const id = dish(s, { daily_limit: 9 })
    s.setPhoto(id, new Uint8Array([0xff, 0xd8, 0xff, 0, 7]).buffer)
    s.setDeleted(dish(s, { name: 'เลิกขาย' }), true)
    s.updateSettings({ close_minute: 1260 })
    s.transition(place(s, 'UA', 'a-1', id).id, 'PREPARING', SHOP)
    s.transition(place(s, 'UB', 'b-1', id).id, 'CANCELLED', SHOP)
    const waiting = place(s, 'UC', 'c-1', id, 'promptpay')
    s.claimPaid(waiting.id, 'UC')
  })
}
const take = async (c: string) => (await api('/api/shop/backup', { cookie: c })).text()
const start = (c: string, file: string, replace = false) => {
  const { version, at } = JSON.parse(file.split('\n')[0])
  return api('/api/shop/restore', { method: 'POST', cookie: c, body: { version, at, replace } })
}
const send = async (c: string, lines: string[]) => {
  for (const l of lines) {
    const res = await api('/api/shop/restore/line', { method: 'POST', cookie: c, body: l })
    if (res.status !== 204) return errorCode(res)
  }
  return 'ok'
}
const linesOf = (file: string) => file.trimEnd().split('\n').slice(1)

describe('backup', () => {
  it('is only for the owner', async () => {
    const staff = await cookie('1234')
    for (const [method, path] of [['GET', '/api/shop/backup'], ['POST', '/api/shop/restore'], ['POST', '/api/shop/restore/line']]) {
      expect((await api(path, { method })).status).toBe(401)
      expect((await api(path, { method, cookie: staff })).status).toBe(403)
    }
    expect(await (await api('/api/shop/settings', { cookie: staff })).json()).not.toHaveProperty('backup_at')
  })

  it('can be downloaded with the backup key, which opens nothing else', async () => {
    const key = 'k'.repeat(32)
    const get = (path: string, bearer: string) => api(path, { headers: { Authorization: `Bearer ${bearer}` } })
    expect((await get('/api/shop/backup', key)).status).toBe(401) // no key set
    env.BACKUP_KEY = key
    try {
      expect((await (await get('/api/shop/backup', key)).text()).trimEnd().split('\n').at(-1)).toContain('"kind":"end"')
      expect((await get('/api/shop/backup', `${key}x`)).status).toBe(401)
      for (const path of ['/api/shop/orders', '/api/shop/sales', '/api/shop/settings']) expect((await get(path, key)).status).toBe(401)
      const start = await api('/api/shop/restore', { method: 'POST', headers: { Authorization: `Bearer ${key}` }, body: { version: 1, at: 1 } })
      expect(start.status).toBe(401)
      env.BACKUP_KEY = 'short'
      expect(loadConfig(env).problems.join()).toContain('BACKUP_KEY')
    } finally {
      delete env.BACKUP_KEY
    }
  })

  it('brings everything back into an empty shop', async () => {
    await fill()
    const c = await cookie()
    const file = await take(c)
    expect((await (await api('/api/shop/settings', { cookie: c })).json())).toMatchObject({ backup_at: new Date(at(11)).toISOString() })
    const before = await everything()
    expect(before.orders).toHaveLength(3)

    await newShop()
    expect(await (await start(c, file)).json()).toEqual({ resumed: false })
    expect(await send(c, linesOf(file))).toBe('ok')
    const after = await everything()
    const alerted = (o: object) => ({ ...o, shop_alerted_at: at(11), ring_at: null }) // the only things that differ: no late alerts
    expect(after).toEqual({ ...before, orders: before.orders.map(alerted) })
    await inShop((s) => {
      expect(s.settings()).toEqual({ accepting_orders: true, open_minute: 600, close_minute: 1260, pickup_on: true, pickup_lead: 20 })
      expect(place(s, 'UD', 'd-1', 1).order_no).toBe('004') // the numbers go on
    })
    expect(await messages()).toBe(0)
  })

  it('has every order, however many there are', async () => {
    await inShop((s, _, state) => {
      const id = dish(s)
      const o = place(s, 'UA', 'a-1', id)
      state.storage.sql.exec(`
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 450)
        INSERT INTO orders (id, order_no, sale_date, line_user_id, status, total_satang, note, idempotency_key, payment_method, created_at, updated_at)
        SELECT 'x' || i, i, 'old', 'UA', 'PICKED_UP', 100, '', 'x' || i, 'cash', 1, 1 FROM n`)
      expect(o.order_no).toBe('001')
    })
    const c = await cookie()
    const file = await take(c)
    expect(JSON.parse(linesOf(file).at(-1)!)).toMatchObject({ kind: 'end', orders: 451 })
    const before = await everything()
    await start(c, file, true)
    expect(await send(c, linesOf(file))).toBe('ok')
    expect((await everything()).orders.length).toBe(before.orders.length)
  })

  it('never replaces a shop unless told to, and stays closed until it is done', async () => {
    await fill()
    const c = await cookie()
    const file = await take(c)
    const lines = linesOf(file)
    expect(await send(c, lines)).toBe('invalid') // not started
    await inShop((s) => void place(s, 'UE', 'e-1', 1)) // after the backup
    expect(await errorCode(await start(c, file))).toBe('not_empty')
    expect((await everything()).orders).toHaveLength(4)

    expect((await start(c, file, true)).status).toBe(200)
    expect(await send(c, lines.slice(0, 2))).toBe('ok')
    await inShop((s) => {
      expect(codeOf(() => place(s, 'UE', 'e-2', 1))).toBe('closed')
      expect(codeOf(() => s.updateSettings({ accepting_orders: true }))).toBe('restoring')
    })
    expect(await send(c, lines.slice(-1))).toBe('invalid') // the orders are missing
    expect(await (await start(c, file)).json()).toEqual({ resumed: true }) // the connection broke: run it again
    expect(await send(c, lines)).toBe('ok')
    expect((await everything()).orders).toHaveLength(3)
    await inShop((s) => expect(s.settings().accepting_orders).toBe(true))
  })

  it('expires an old unpaid order without a message', async () => {
    const c = await cookie()
    await inShop((s) => void place(s, 'UA', 'a-1', dish(s), 'promptpay'))
    const file = await take(c)
    await inShop((_, shop) => void (shop.clock = () => at(11) + 60 * MINUTE))
    await start(c, file, true)
    await send(c, linesOf(file))
    expect((await everything()).orders).toMatchObject([{ status: 'EXPIRED', pay_by: null }])
    expect(await messages()).toBe(0)
  })

  it('refuses what is not a backup of this system', async () => {
    const c = await cookie()
    const file = await take(c)
    expect((await start(c, file.replace(/"version":\d+/, '"version":99'))).status).toBe(400)
    await start(c, file)
    for (const bad of ['{', '{"kind":"other"}', '{"kind":"menu","menu_items":[{"id) VALUES (1); --":1}],"menu_daily_sales":[],"daily_counters":[]}']) {
      expect(await send(c, [bad])).toBe('invalid')
    }
  })
})
