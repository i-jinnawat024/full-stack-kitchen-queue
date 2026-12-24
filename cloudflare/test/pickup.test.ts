import { beforeEach, describe, expect, it } from 'vitest'
import { pickupUntil, type Settings } from '../src/domain'
import type { Order } from '../src/store'
import { reset } from 'cloudflare:test'
import { api, at, codeOf, dish, inShop, line, MINUTE, newOrder, newShop } from './helpers'

beforeEach(newShop) // 11:00, open 10:00-20:00, the kitchen needs 20 minutes
const SHOP = { kind: 'shop' as const }

describe('the latest pickup time', () => {
  const last = (over: Partial<Settings>, now: number) =>
    pickupUntil({ accepting_orders: true, open_minute: 600, close_minute: 1200, pickup_on: true, pickup_lead: 20, ...over }, now)
  it.each<[string, Partial<Settings>, number, number | null]>([
    ['is closing time', {}, at(11), at(20)],
    ['is a quarter of an hour', { close_minute: 1190 }, at(11, 7), at(19, 45)],
    ['can be reached', {}, at(19, 40), at(20)],
    ['is none when the kitchen needs longer than that', {}, at(19, 41), null],
    ['is none outside opening hours', {}, at(9), null],
    ['is none when the shop switched it off', { pickup_on: false }, at(11), null],
    ['is after midnight for a night shop', { open_minute: 1020, close_minute: 120 }, at(23, 5), at(26)],
    ['and after midnight still that night', { open_minute: 1020, close_minute: 120 }, at(24, 30), at(26)],
    ['is 12 hours away for a shop that never closes', { open_minute: 0, close_minute: 0 }, at(11, 5), at(23)],
  ])('%s', (_, over, now, want) => expect(last(over, now)).toBe(want))
})

it('cannot be chosen until the shop switches it on', async () => {
  await reset()
  await inShop((s, shop) => {
    shop.clock = () => at(11)
    expect(s.shopStatus()).toMatchObject({ pickup_on: false, pickup_lead: 20, pickup_until: null })
    const order = newOrder('UA', 'key-1', [line(dish(s), 1)], { pickupAt: at(13) })
    expect(codeOf(() => s.createOrder(order))).toBe('pickup_unavailable')
    s.updateSettings({ pickup_on: true })
    expect(codeOf(() => s.createOrder(order))).toBe('ok')
  })
})

describe('an order for later', () => {
  it('takes only times the shop offers', () =>
    inShop((s, shop) => {
      const id = dish(s)
      let n = 0
      const want = (pickupAt: number) => codeOf(() => s.createOrder(newOrder('UA', `key-${++n}`, [line(id, 1)], { pickupAt })))
      expect([want(at(11, 30)), want(at(20))]).toEqual(['ok', 'ok'])
      for (const bad of [at(10, 45), at(11), at(12, 7), at(20, 15), at(35)]) expect(want(bad)).toBe('pickup_unavailable')
      shop.clock = () => at(11, 14) // chosen at 11:10, sent a little later
      expect(want(at(11, 30))).toBe('ok')
      shop.clock = () => at(11, 16)
      expect(want(at(11, 30))).toBe('pickup_unavailable')
      s.updateSettings({ pickup_on: false })
      expect(want(at(12))).toBe('pickup_unavailable')
    }))
  it('a retry gets its order back even when the time has passed', () =>
    inShop((s, shop) => {
      const input = newOrder('UA', 'key-1', [line(dish(s), 1)], { pickupAt: at(11, 30) })
      const { order } = s.createOrder(input)
      shop.clock = () => at(12)
      expect(s.createOrder(input)).toMatchObject({ created: false, order: { id: order.id } })
    }))
  it('is not in the queue until the kitchen has to start', () =>
    inShop((s, shop) => {
      const id = dish(s)
      const later = s.createOrder(newOrder('UA', 'key-1', [line(id, 1)], { pickupAt: at(13) })).order
      s.transition(later.id, 'PREPARING', SHOP)
      shop.clock = () => at(11, 1)
      s.createOrder(newOrder('UB', 'key-2', [line(id, 1)]))
      expect([s.shopStatus().queue, s.ordersOf('UB')[0].ahead]).toEqual([1, 0])
      shop.clock = () => at(12, 40)
      expect([s.shopStatus().queue, s.ordersOf('UB')[0].ahead]).toEqual([2, 1])
    }))
  it('says the agreed time in the LINE message', () =>
    inShop((s, _, state) => {
      const { id } = s.createOrder(newOrder('UA', 'key-1', [line(dish(s), 1)], { pickupAt: at(13) })).order
      for (const to of ['PREPARING', 'READY'] as const) s.transition(id, to, SHOP)
      expect(state.storage.sql.exec('SELECT message FROM notifications').one().message).toContain('มารับที่ร้านได้เลย (นัดรับ 13:00 น.)')
    }))
  it('goes over HTTP, both ways', async () => {
    const id = await inShop((s) => dish(s))
    const pickup_at = new Date(at(12, 30)).toISOString()
    const res = await api('/api/orders', {
      method: 'POST', user: 'UA', headers: { 'Idempotency-Key': 'key-1-xx' }, body: { items: [{ menu_item_id: id, qty: 1 }], pickup_at },
    })
    expect(res.status).toBe(201)
    expect(((await res.json()) as Order).pickup_at).toBe(pickup_at)
  })
  it('the kitchen sets how long it needs', () =>
    inShop((s) => {
      expect(s.updateSettings({ pickup_lead: 60 }).pickup_lead).toBe(60)
      for (const pickup_lead of [0, 181]) expect(codeOf(() => s.updateSettings({ pickup_lead }))).toBe('invalid')
      const order = newOrder('UA', 'key-1', [line(dish(s), 1)], { pickupAt: at(11) + 45 * MINUTE })
      expect(codeOf(() => s.createOrder(order))).toBe('pickup_unavailable')
    }))
})
