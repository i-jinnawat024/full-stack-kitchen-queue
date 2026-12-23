import { beforeEach, describe, expect, it } from 'vitest'
import type { Actor } from '../src/domain'
import { MIN_ORDERS, readyWindow, type Finished } from '../src/ready-time'
import type { Store } from '../src/store'
import { report } from '../scripts/ready-time'
import { api, at, dish, inShop, line, MINUTE, newOrder, newShop } from './helpers'

const SHOP: Actor = { kind: 'shop' }
const min = (from: number, to: number) => ({ from: at(12, from), by: at(12, to) })
/** n orders that came alone, 30 minutes apart, each taking `minutes`. */
const alone = (n: number, minutes: number): Finished[] =>
  Array.from({ length: n }, (_, i) => ({ joined: at(6, i * 30), ready: at(6, i * 30 + minutes), ahead: 0 }))
/** n orders placed together and finished one by one, `gap` minutes apart, the first after `first`. */
const rush = (n: number, first: number, gap: number): Finished[] =>
  Array.from({ length: n }, (_, i) => ({ joined: at(10), ready: at(10, first + i * gap), ahead: i }))

describe('the estimate', () => {
  it('says nothing until enough orders are finished', () => {
    expect(readyWindow([], at(12), 0)).toBeNull()
    expect(readyWindow(alone(MIN_ORDERS - 1, 10), at(12), 0)).toBeNull()
    expect(readyWindow(alone(MIN_ORDERS, 10), at(12), 0)).not.toBeNull()
  })
  it('is a window on five-minute marks, with more room on the late side', () => {
    expect(readyWindow(alone(10, 10), at(12), 0)).toEqual(min(5, 15)) // 8.5 to 13
    expect(readyWindow(alone(10, 20), at(12), 0)).toEqual(min(15, 30)) // 17 to 26
    expect(readyWindow(alone(10, 20), at(12, 2), 0)).toEqual(min(15, 30)) // 19 to 28
  })
  it('is never empty and never starts before now', () => {
    for (const m of [0, 1, 5]) {
      const w = readyWindow(alone(10, m), at(12), 0)!
      expect(w.from).toBeGreaterThanOrEqual(at(12))
      expect(w.by - w.from).toBeGreaterThanOrEqual(5 * MINUTE)
    }
    expect(readyWindow(alone(10, 0), at(12, 3), 0)!.from).toBe(at(12, 5)) // not 12:00
  })
  it('adds the pace of the kitchen for each order in front', () => {
    // Cooking takes 8 minutes, and one order leaves every 4: two in front make 16.
    expect(readyWindow(rush(12, 8, 4), at(12), 2)).toEqual(min(10, 25)) // 13.6 to 20.8
    // Time spent waiting in line is not counted as cooking.
    expect(readyWindow(rush(12, 8, 4), at(12), 0)).toEqual(min(5, 15)) // 6.8 to 10.4
  })
  it('expects one order at a time when no queue has been seen yet', () => {
    expect(readyWindow(alone(10, 10), at(12), 2)).toEqual(min(25, 40)) // 25.5 to 39
  })
  it('is not moved by one forgotten order', () => {
    const list = alone(11, 10)
    list[3] = { ...list[3], ready: list[3].joined + 170 * MINUTE }
    expect(readyWindow(list, at(12), 0)).toEqual(min(5, 15))
  })
  it('leaves out orders finished on another shop day', () => {
    const overnight = { joined: at(12), ready: at(12) + 20 * 60 * MINUTE, ahead: 0 }
    expect(readyWindow([...alone(9, 10), overnight], at(12), 0)).toBeNull()
  })
  it('does not depend on the order of the list', () => {
    const list = rush(12, 8, 4)
    expect(readyWindow([...list].reverse(), at(12), 2)).toEqual(readyWindow(list, at(12), 2))
  })
})

type Clock = (ms: number) => void
const COLUMNS = 'order_no, queue_ahead, ready_from, ready_by, ready_at'
const inKitchen = <T>(fn: (s: Store, set: Clock, row: (id: string) => Record<string, unknown>) => T) =>
  inShop((s, shop, state) => fn(s, (ms) => void (shop.clock = () => ms),
    (id) => state.storage.sql.exec(`SELECT ${COLUMNS} FROM orders WHERE id = ?`, id).one()))
/** Ten orders that each took ten minutes, from 11:00 on; the clock ends at 14:00. */
function history(s: Store, set: Clock, id: number) {
  for (let i = 0; i < 10; i++) {
    set(at(11, i * 15))
    const o = s.createOrder(newOrder(`H${i}`, `h-${i}`, [line(id, 1)])).order
    s.transition(o.id, 'PREPARING', SHOP)
    set(at(11, i * 15 + 10))
    s.transition(o.id, 'READY', SHOP)
  }
  set(at(14))
}

describe('what the shop keeps', () => {
  beforeEach(newShop)
  const place = (s: Store, user: string, id: number, payment: 'cash' | 'promptpay' = 'cash') =>
    s.createOrder(newOrder(user, `${user}-key`, [line(id, 1)], { payment, payWithinMs: 60 * MINUTE })).order

  it('keeps no window while it is still learning, but does keep the queue', () =>
    inKitchen((s, _, row) => {
      const id = dish(s)
      place(s, 'UA', id)
      expect(row(place(s, 'UB', id).id)).toMatchObject({ queue_ahead: 1, ready_from: null, ready_by: null, ready_at: null })
    }))
  it('keeps the window of a cash order from the moment it is placed', () =>
    inKitchen((s, set, row) => {
      const id = dish(s)
      history(s, set, id)
      const a = place(s, 'UA', id)
      expect(row(a.id)).toMatchObject({ queue_ahead: 0, ready_from: at(14, 5), ready_by: at(14, 15) })
      expect(row(place(s, 'UB', id).id)).toMatchObject({ queue_ahead: 1, ready_from: at(14, 15), ready_by: at(14, 30) })
      set(at(14, 9))
      s.transition(a.id, 'PREPARING', SHOP)
      expect(row(a.id)).toMatchObject({ ready_from: at(14, 5), ready_by: at(14, 15) }) // what was said stays
    }))
  it('starts a transfer order when the shop sees the money', () =>
    inKitchen((s, set, row) => {
      const id = dish(s)
      history(s, set, id)
      const o = place(s, 'UA', id, 'promptpay')
      expect(row(o.id)).toMatchObject({ queue_ahead: null, ready_from: null, ready_by: null })
      expect(row(place(s, 'UB', id).id)).toMatchObject({ queue_ahead: 0 }) // unpaid orders are not in the queue
      set(at(14, 20))
      s.transition(o.id, 'PREPARING', SHOP)
      expect(row(o.id)).toMatchObject({ queue_ahead: 0, ready_from: at(14, 25), ready_by: at(14, 35) })
      set(at(14, 30))
      s.transition(o.id, 'READY', SHOP)
      expect(row(o.id)).toMatchObject({ ready_at: at(14, 30) })
    }))
  it('forgets "done" when it was tapped by mistake', () =>
    inKitchen((s, set, row) => {
      const o = place(s, 'UA', dish(s))
      s.transition(o.id, 'PREPARING', SHOP)
      s.transition(o.id, 'READY', SHOP)
      s.transition(o.id, 'PREPARING', SHOP)
      expect(row(o.id).ready_at).toBeNull()
      set(at(11, 12))
      s.transition(o.id, 'READY', SHOP)
      set(at(11, 40))
      s.transition(o.id, 'PICKED_UP', SHOP)
      expect(row(o.id).ready_at).toBe(at(11, 12)) // picking up later changes nothing
    }))
  it('does not count an order left over from yesterday', () =>
    inKitchen((s, set, row) => {
      const id = dish(s)
      place(s, 'UA', id)
      set(at(11) + 24 * 60 * MINUTE)
      expect(row(place(s, 'UB', id).id)).toMatchObject({ queue_ahead: 0 })
    }))
  it('learns from when the money was seen, not from when the order was sent', () =>
    inKitchen((s, set, row) => {
      const id = dish(s)
      for (let i = 0; i < 10; i++) {
        set(at(11, i * 15))
        const o = place(s, `P${i}`, id, 'promptpay')
        set(at(11, i * 15 + 40)) // the customer took their time to pay
        s.transition(o.id, 'PREPARING', SHOP)
        set(at(11, i * 15 + 50))
        s.transition(o.id, 'READY', SHOP)
      }
      set(at(15))
      expect(row(place(s, 'UA', id).id)).toMatchObject({ ready_from: at(15, 5), ready_by: at(15, 15) })
    }))
  it('learns from the latest 20 orders only', () =>
    inKitchen((s, set, row) => {
      const id = dish(s)
      const cook = (i: number, minutes: number) => {
        set(at(10, i * 12))
        const o = place(s, `Q${i}`, id)
        s.transition(o.id, 'PREPARING', SHOP)
        set(at(10, i * 12 + minutes))
        s.transition(o.id, 'READY', SHOP)
      }
      for (let i = 0; i < 20; i++) cook(i, 1)
      for (let i = 20; i < 40; i++) cook(i, 10)
      set(at(18))
      expect(row(place(s, 'UA', id).id)).toMatchObject({ ready_from: at(18, 5), ready_by: at(18, 15) })
    }))
  it('is added to a shop that already has orders', () =>
    inShop((s, _, state) => {
      const sql = state.storage.sql
      const o = place(s, 'UA', dish(s))
      sql.exec('DROP INDEX orders_ready')
      for (const c of ['queue_ahead', 'ready_from', 'ready_by', 'ready_at']) sql.exec(`ALTER TABLE orders DROP COLUMN ${c}`)
      sql.exec('DELETE FROM schema_version WHERE version = 6')
      s.migrate()
      expect(s.getOrder(o.id)).toEqual(o)
      s.transition(o.id, 'PREPARING', SHOP)
      s.transition(o.id, 'READY', SHOP) // an order from before the change: no queue known, so nothing is learned from it
      expect(sql.exec('SELECT queue_ahead, ready_at FROM orders').one()).toEqual({ queue_ahead: null, ready_at: at(11) })
      expect(place(s, 'UB', o.items[0].menu_item_id).order_no).toBe('002')
    }))
  it('shows none of it yet', async () => {
    await inKitchen((s, set, row) => {
      const id = dish(s)
      history(s, set, id)
      expect(row(place(s, 'dev:UA', id).id).ready_by).not.toBeNull()
    })
    const text = await (await api('/api/orders/mine', { user: 'UA' })).text()
    expect(text).toContain('"order_no":"011"')
    expect(text).not.toMatch(/ready_from|ready_by|ready_at|queue_ahead/)
  })
})

describe('the report', () => {
  const order = (ready_from: number | null, ready_by: number | null, ready_at: number | null) => ({ order: { ready_from, ready_by, ready_at } })
  const file = (orders: object[]) => [{ kind: 'backup' }, { kind: 'orders', orders }, { kind: 'end' }].map((l) => JSON.stringify(l)).join('\n')
  it('counts orders finished in time, early and late', () => {
    expect(report(file([
      order(at(12, 5), at(12, 15), at(12, 15)), // the last moment is in time
      order(at(12, 5), at(12, 15), at(12, 2)),
      order(at(12, 5), at(12, 15), at(12, 22)),
      order(at(12, 5), at(12, 15), null), // not finished
      order(null, null, at(12, 9)), // no estimate
    ]))).toEqual({ measured: 3, inTime: 2, early: 1, worstLate: 7 })
  })
  it('has nothing to say about an empty shop', () => {
    expect(report(file([]))).toEqual({ measured: 0, inTime: 0, early: 0, worstLate: 0 })
  })
})
