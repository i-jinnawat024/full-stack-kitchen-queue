import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Actor } from '../src/domain'
import { MIN_ORDERS, readyWindow, type Finished } from '../src/ready-time'
import type { Store } from '../src/store'
import { percent, report } from '../scripts/ready-time'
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
    expect(readyWindow(alone(10, 0), at(12, 3), 0)).toEqual(min(5, 10)) // not from 12:00, and not 12:05 to 12:05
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
  it('needs three gaps before it trusts the pace', () => {
    // Ten lone orders of 10 minutes, then a rush where one leaves every 2 minutes.
    const early = alone(10, 10).map((f) => ({ ...f, joined: f.joined - 60 * MINUTE, ready: f.ready - 60 * MINUTE }))
    const after = (gaps: number) => readyWindow([...early, ...rush(gaps + 1, 10, 2).map((f) => ({ ...f, joined: f.joined + 60 * MINUTE, ready: f.ready + 60 * MINUTE }))], at(12), 5)
    expect(after(2)).toEqual(min(50, 80)) // pace 10: 60 minutes
    expect(after(3)).toEqual(min(15, 30)) // pace 2: 20 minutes
  })
  it('takes the middle of an even number of orders', () => {
    expect(readyWindow([...alone(5, 10), ...alone(5, 30)], at(12), 0)).toEqual(min(15, 30)) // 20 minutes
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
      expect(row(o.id)).toMatchObject({ queue_ahead: 1, ready_from: at(14, 35), ready_by: at(14, 50) })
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
  it('counts transfers in the order the money was confirmed', () =>
    inKitchen((s, set, row) => {
      const id = dish(s)
      const paid = ['PA', 'PB', 'PC'].map((u, i) => {
        set(at(11, i))
        return place(s, u, id, 'promptpay')
      })
      set(at(11, 5))
      s.transition(place(s, 'UA', id).id, 'PREPARING', SHOP) // one being cooked is in front too
      for (const o of [...paid].reverse()) s.transition(o.id, 'PREPARING', SHOP)
      expect(paid.map((o) => row(o.id).queue_ahead)).toEqual([3, 2, 1])
    }))
  it('gives an expired order that comes back a window from that moment', () =>
    inKitchen((s, set, row) => {
      const id = dish(s)
      history(s, set, id)
      const o = place(s, 'UA', id, 'promptpay')
      set(at(15))
      s.transition(o.id, 'EXPIRED', { kind: 'system' })
      set(at(15, 30))
      s.transition(o.id, 'PREPARING', SHOP)
      expect(row(o.id)).toMatchObject({ queue_ahead: 0, ready_from: at(15, 35), ready_by: at(15, 45) })
    }))
  it('does not count a forgotten order, but does count one from before five in the morning', () =>
    inKitchen((s, set, row) => {
      const id = dish(s)
      s.updateSettings({ open_minute: 0, close_minute: 0 })
      place(s, 'UA', id)
      const night = at(11) + 17 * 60 * MINUTE + 50 * MINUTE // 04:50
      set(night)
      place(s, 'UB', id)
      set(night + 20 * MINUTE) // a new shop day
      expect(row(place(s, 'UC', id).id)).toMatchObject({ queue_ahead: 1 })
    }))
  it('takes an order as forgotten after six hours in the kitchen, however long ago it was placed', () =>
    inKitchen((s, set, row) => {
      const id = dish(s)
      s.updateSettings({ open_minute: 0, close_minute: 0 })
      const late = place(s, 'UP', id, 'promptpay')
      s.claimPaid(late.id, 'UP')
      set(at(18)) // seven hours later the shop finds the money
      s.transition(late.id, 'PREPARING', SHOP)
      const ahead = (user: string, ms: number) => {
        set(ms)
        const o = place(s, user, id)
        const n = row(o.id).queue_ahead
        s.transition(o.id, 'CANCELLED', SHOP)
        return n
      }
      expect(ahead('UA', at(18, 1))).toBe(1)
      expect(ahead('UB', at(23, 59))).toBe(1)
      expect(ahead('UC', at(24, 1))).toBe(0)
    }))
  it('learns from a transfer confirmed long after it was sent', () =>
    inKitchen((s, set, row) => {
      const id = dish(s)
      const all = Array.from({ length: 10 }, (_, i) => place(s, `P${i}`, id, 'promptpay'))
      for (const [i, o] of all.entries()) s.claimPaid(o.id, `P${i}`)
      for (const [i, o] of all.entries()) {
        set(at(17, 30 + i * 12))
        s.transition(o.id, 'PREPARING', SHOP)
        set(at(17, 40 + i * 12))
        s.transition(o.id, 'READY', SHOP)
      }
      set(at(19, 45))
      expect(row(place(s, 'UA', id).id)).toMatchObject({ ready_from: at(19, 50), ready_by: at(20) })
    }))
  it('keeps the first window when "done" is taken back', () =>
    inKitchen((s, set, row) => {
      const id = dish(s)
      history(s, set, id)
      const o = place(s, 'UA', id)
      const { ready_from, ready_by } = row(o.id)
      s.transition(o.id, 'PREPARING', SHOP)
      s.transition(o.id, 'READY', SHOP)
      set(at(14, 40))
      s.transition(o.id, 'PREPARING', SHOP)
      expect(row(o.id)).toMatchObject({ ready_from, ready_by, queue_ahead: 0 })
    }))
  it('learns nothing from orders older than this feature', () =>
    inShop((s, shop, state) => {
      const id = dish(s)
      history(s, (ms) => void (shop.clock = () => ms), id)
      state.storage.sql.exec('UPDATE orders SET queue_ahead = NULL')
      const o = place(s, 'UA', id)
      expect(state.storage.sql.exec('SELECT ready_by FROM orders WHERE id = ?', o.id).one()).toEqual({ ready_by: null })
    }))
  it('learns nothing from forgotten orders, however many', () =>
    inKitchen((s, set, row) => {
      const id = dish(s)
      history(s, set, id)
      const left = Array.from({ length: 25 }, (_, i) => place(s, `L${i}`, id))
      set(at(11) + 24 * 60 * MINUTE)
      for (const o of left) {
        s.transition(o.id, 'PREPARING', SHOP)
        s.transition(o.id, 'READY', SHOP)
      }
      const w = row(place(s, 'UA', id).id)
      expect(w).toMatchObject({ queue_ahead: 0, ready_from: at(11, 5) + 24 * 60 * MINUTE, ready_by: at(11, 15) + 24 * 60 * MINUTE })
    }))
  it('never stops an order when the estimate fails', () =>
    inShop((s) => {
      const log = vi.spyOn(console, 'error').mockImplementation(() => {})
      const id = dish(s)
      const paid = place(s, 'UP', id, 'promptpay')
      const real = s as unknown as { rows: (sql: string, ...a: unknown[]) => unknown[] }
      const rows = real.rows.bind(s)
      real.rows = (sql, ...a) => {
        if (sql.includes('AS joined')) throw new Error('broken')
        return rows(sql, ...a)
      }
      expect(place(s, 'UA', id)).toMatchObject({ order_no: '002', status: 'CONFIRMED' })
      expect(s.transition(paid.id, 'PREPARING', SHOP)).toMatchObject({ status: 'PREPARING', paid_at: at(11) })
      expect(log).toHaveBeenCalledTimes(2)
      log.mockRestore()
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
      for (let i = 20; i < 31; i++) cook(i, 10) // 11 of the latest 20: they decide
      for (let i = 31; i < 40; i++) cook(i, 2)
      set(at(18))
      expect(row(place(s, 'UA', id).id)).toMatchObject({ ready_from: at(18, 5), ready_by: at(18, 15) })
    }))
  it('is added to a shop that already has orders', () =>
    inShop((s, _, state) => {
      const sql = state.storage.sql
      const o = place(s, 'UA', dish(s))
      sql.exec('DROP INDEX orders_ready; DROP INDEX orders_ring; DROP TABLE start_rings; DROP TABLE push_devices')
      for (const c of ['queue_ahead', 'ready_from', 'ready_by', 'ready_at', 'pickup_at', 'ring_at', 'rings']) sql.exec(`ALTER TABLE orders DROP COLUMN ${c}`)
      for (const { name } of sql.exec<{ name: string }>(`PRAGMA table_info(shop_settings)`).toArray()) {
        if (/^(pickup|promptpay|shop_pin|owner_pin|session|push)/.test(name)) sql.exec(`ALTER TABLE shop_settings DROP COLUMN ${name}`)
      }
      sql.exec('DELETE FROM schema_version WHERE version >= 6')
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
  const NONE = { measured: 0, inTime: 0, early: 0, forgotten: 0, cancelledLate: 0, worstLate: 0, width: 0 }
  const order = (ready_at: number | null, over: object = {}) => ({
    order: { status: 'PICKED_UP', payment_method: 'cash', created_at: at(12), updated_at: at(12), paid_at: null, queue_ahead: 0, ready_from: at(12, 5), ready_by: at(12, 15), ready_at, ...over },
  })
  const file = (orders: object[], taken = at(20)) =>
    [{ kind: 'backup', at: taken }, { kind: 'orders', orders }, { kind: 'end' }].map((l) => JSON.stringify(l)).join('\n')
  it('counts orders finished in time, early and late, by length of the queue', () => {
    const r = report(file([
      order(at(12, 15)), // the last moment is in time
      order(at(12, 2)),
      order(at(12, 22), { queue_ahead: 1 }),
      order(at(12, 30), { queue_ahead: 2, ready_by: at(12, 25) }),
      order(at(12, 9), { ready_from: null, ready_by: null }), // no estimate
      order(null, { status: 'CANCELLED', updated_at: at(12, 15) }), // changed their mind in time
    ]))
    expect(r.short).toEqual({ measured: 3, inTime: 2, early: 1, forgotten: 0, cancelledLate: 0, worstLate: 7, width: 10 })
    expect(r.long).toEqual({ measured: 1, inTime: 0, early: 0, forgotten: 0, cancelledLate: 0, worstLate: 5, width: 20 })
    expect(r.all).toEqual({ measured: 4, inTime: 2, early: 1, forgotten: 0, cancelledLate: 0, worstLate: 7, width: 13 })
  })
  it('counts an order nobody marked done as missed, once its time is over', () => {
    const open = order(null, { status: 'PREPARING' })
    expect(report(file([open], at(12, 10))).all).toEqual(NONE)
    expect(report(file([open], at(12, 16))).all).toMatchObject({ measured: 1, inTime: 0, forgotten: 1 })
    expect(report(file([order(at(12) + 20 * 60 * MINUTE)])).all).toMatchObject({ measured: 1, inTime: 0, forgotten: 1, worstLate: 0 })
  })
  it('counts an order cancelled after its time as missed', () => {
    const r = report(file([order(at(12, 9)), order(null, { status: 'CANCELLED', updated_at: at(12, 16) })]))
    expect(r.all).toMatchObject({ measured: 2, inTime: 1, forgotten: 0, cancelledLate: 1, worstLate: 0 })
  })
  it('tells how many orders had no estimate, and why', () => {
    const none = { ready_from: null, ready_by: null }
    const r = report(file([
      order(at(9), { ...none, queue_ahead: null, created_at: at(8) }), // before the feature
      order(at(12, 9), none), // still learning
      order(at(12, 9), { ...none, queue_ahead: null, created_at: at(13) }),
      order(at(12, 9), { ...none, queue_ahead: null, created_at: at(13), payment_method: 'promptpay', paid_at: at(13) }),
      order(null, { ...none, queue_ahead: null, created_at: at(13), payment_method: 'promptpay', status: 'EXPIRED' }), // never reached the kitchen
    ]))
    expect(r).toMatchObject({ learning: 1, failed: 2, all: NONE })
  })
  it('never rounds up to the goal', () => {
    expect([percent(159, 200), percent(4, 5), percent(29, 100)]).toEqual(['79%', '80%', '29%'])
  })
  it('refuses a file that was cut off, and has nothing to say about an empty shop', () => {
    expect(() => report(file([]).split('\n').slice(0, 2).join('\n'))).toThrow('not a complete backup')
    expect(report(file([]))).toEqual({ all: NONE, short: NONE, long: NONE, learning: 0, failed: 0 })
  })
})
