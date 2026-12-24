import { beforeEach, describe, expect, it } from 'vitest'
import { MAX_WAITING, type Actor, type Status } from '../src/domain'
import type { Order, Store } from '../src/store'
import { HISTORY_PAGE } from '../src/store'
import { at, codeOf, dish, inShop, line, MINUTE, newOrder, newShop } from './helpers'

beforeEach(newShop)

const SHOP: Actor = { kind: 'shop' }
const customer = (userId: string): Actor => ({ kind: 'customer', userId })
const place = (s: Store, ...a: Parameters<typeof newOrder>): Order => s.createOrder(newOrder(...a)).order
const sold = (s: Store, id: number) => s.menuForShop().find((m) => m.id === id)!.sold_today
const messages = (state: DurableObjectState, where = '1=1') =>
  state.storage.sql.exec(`SELECT line_user_id, message FROM notifications WHERE ${where}`).toArray()
const orderCount = (state: DurableObjectState) => state.storage.sql.exec('SELECT COUNT(*) AS n FROM orders').one().n

describe('ordering', () => {
  it('takes prices from the database and checks options', () =>
    inShop((s) => {
      const id = dish(s)
      const o = place(s, 'UA', 'a-1', [line(id, 3, ['ไม่เผ็ด'])])
      expect(o).toMatchObject({ total_satang: 18000, order_no: '001', status: 'CONFIRMED', pay_by: null })
      expect(o.items).toEqual([{ menu_item_id: id, name: 'กะเพรา', price_satang: 6000, qty: 3, options: ['ไม่เผ็ด'] }])
      expect(codeOf(() => place(s, 'UA', 'a-2', [line(id, 1, ['ฟรี'])]))).toBe('invalid')
      expect(codeOf(() => place(s, 'UA', 'a-3', [line(999, 1)]))).toBe('invalid')
      expect(place(s, 'UA', 'a-4', [line(id, 1)]).order_no).toBe('002') // refused orders use no number
    }))

  it('keeps the LINE name for the kitchen, as one short clean line', () =>
    inShop((s) => {
      const id = dish(s)
      const named = (key: string, userName?: string) => place(s, `U${key}`, key, [line(id, 1)], { userName }).customer_name
      expect(named('1', ' Nok\n 🍜 ')).toBe('Nok 🍜')
      expect(named('2', '\u202egnp.exe\u200b')).toBe('gnp.exe')
      expect(named('3', '🍜'.repeat(60))).toBe('🍜'.repeat(40))
      expect(named('4')).toBe('')
    }))
  it('keeps nothing of a refused order', () =>
    inShop((s, _, state) => {
      const plenty = dish(s, { daily_limit: 50 })
      const last = dish(s, { name: 'ต้มยำ', daily_limit: 1 })
      // The first dish is already counted when the second turns out to be short.
      expect(codeOf(() => place(s, 'UA', 'a-1', [line(plenty, 5), line(last, 2)]))).toBe('sold_out')
      expect([sold(s, plenty), sold(s, last), orderCount(state)]).toEqual([0, 0, 0])
    }))

  it('counts a dish split over several lines together', () =>
    inShop((s) => {
      const id = dish(s, { daily_limit: 3 })
      expect(codeOf(() => place(s, 'UA', 'a-1', [line(id, 2, ['ไม่เผ็ด']), line(id, 2)]))).toBe('sold_out')
      place(s, 'UA', 'a-2', [line(id, 2, ['ไม่เผ็ด']), line(id, 1)])
      expect(sold(s, id)).toBe(3)
    }))

  it('returns the first order when the same request comes again', () =>
    inShop((s) => {
      const id = dish(s, { daily_limit: 100 })
      const first = s.createOrder(newOrder('U1', 'same-key', [line(id, 2)]))
      s.updateSettings({ accepting_orders: false }) // even if the shop has closed since
      const again = s.createOrder(newOrder('U1', 'same-key', [line(id, 2)]))
      expect([first.created, again.created, again.order.id]).toEqual([true, false, first.order.id])
      expect(sold(s, id)).toBe(2)
      s.updateSettings({ accepting_orders: true })
      expect(s.createOrder(newOrder('U2', 'same-key', [line(id, 1)])).created).toBe(true) // keys are per customer
    }))

  it('starts numbers and daily limits afresh each day', () =>
    inShop((s, shop) => {
      const id = dish(s, { daily_limit: 1 })
      place(s, 'UA', 'a-1', [line(id, 1)])
      shop.clock = () => at(24 + 11)
      const o = place(s, 'UA', 'a-2', [line(id, 1)])
      expect(o.order_no).toBe('001')
    }))

  it('refuses while paused, and takes orders again after', () =>
    inShop((s) => {
      const id = dish(s)
      s.updateSettings({ accepting_orders: false })
      expect(codeOf(() => place(s, 'UA', 'a-1', [line(id, 1)]))).toBe('closed')
      expect(s.shopStatus().open).toBe(false)
      s.updateSettings({ accepting_orders: true })
      place(s, 'UA', 'a-1', [line(id, 1)])
    }))

  it('refuses outside opening hours, which the shop can change', () =>
    inShop((s, shop) => {
      const id = dish(s)
      shop.clock = () => at(21)
      expect(codeOf(() => place(s, 'UA', 'a-1', [line(id, 1)]))).toBe('closed')
      expect(s.updateSettings({ close_minute: 60 })).toMatchObject({ accepting_orders: true, open_minute: 600, close_minute: 60 })
      place(s, 'UA', 'a-1', [line(id, 1)])
      for (const bad of [-1, 1440]) expect(codeOf(() => s.updateSettings({ open_minute: bad }))).toBe('invalid')
    }))
})

describe('status changes', () => {
  it('give dishes and kitchen time back on cancel, exactly once', () =>
    inShop((s) => {
      const id = dish(s, { daily_limit: 1 })
      const o = place(s, 'UA', 'a-1', [line(id, 1)])
      expect(codeOf(() => place(s, 'UB', 'b-1', [line(id, 1)]))).toBe('sold_out')
      s.transition(o.id, 'CANCELLED', customer('UA'))
      expect(codeOf(() => s.transition(o.id, 'CANCELLED', customer('UA')))).toBe('invalid_transition')
      expect(sold(s, id)).toBe(0)
      place(s, 'UB', 'b-2', [line(id, 1)])
    }))
  it('give dishes back to the day they were ordered', () =>
    inShop((s, shop) => {
      const id = dish(s, { daily_limit: 5 })
      const old = place(s, 'UA', 'a-1', [line(id, 2)])
      shop.clock = () => at(24 + 11)
      place(s, 'UB', 'b-1', [line(id, 3)])
      s.transition(old.id, 'CANCELLED', SHOP)
      expect(sold(s, id)).toBe(3) // today's sales are not touched
      shop.clock = () => at(12)
      expect(sold(s, id)).toBe(0)
    }))
  it('are refused for someone else\'s order, as if it did not exist', () =>
    inShop((s) => {
      const o = place(s, 'UA', 'a-1', [line(dish(s), 1)])
      expect(codeOf(() => s.transition(o.id, 'CANCELLED', customer('UB')))).toBe('not_found')
      expect(codeOf(() => s.transition('nope', 'CANCELLED', SHOP))).toBe('not_found')
    }))
  it('skip nothing, and READY queues one message, a moment later', () =>
    inShop((s, shop) => {
      const o = place(s, 'UA', 'a-1', [line(dish(s), 1)])
      expect(codeOf(() => s.transition(o.id, 'READY', SHOP))).toBe('invalid_transition')
      s.transition(o.id, 'PREPARING', SHOP)
      expect(s.transition(o.id, 'READY', SHOP).ready_notice).toBe('PENDING')
      expect(s.takeNotifications(10)).toEqual([])
      shop.clock = () => at(11) + 7_999
      expect(s.takeNotifications(10)).toEqual([])
      shop.clock = () => at(11) + 8_000
      expect(s.takeNotifications(10)).toMatchObject([{ line_user_id: 'UA', attempts: 1 }])
      expect(s.takeNotifications(10)).toEqual([]) // being sent right now
    }))
  it('let the shop take "done" back before the customer is called', () =>
    inShop((s, shop, state) => {
      const o = place(s, 'UA', 'a-1', [line(dish(s), 1)])
      for (const to of ['PREPARING', 'READY', 'PREPARING'] as Status[]) s.transition(o.id, to, SHOP)
      expect(messages(state)).toEqual([])
      s.transition(o.id, 'READY', SHOP)
      expect(messages(state)).toHaveLength(1)
      shop.clock = () => at(11, 1)
      const [n] = s.takeNotifications(10)
      s.notificationFailed(n.id, 'LINE 503', at(11, 2)) // LINE is down: it waits for another try
      s.transition(o.id, 'PREPARING', SHOP)
      expect(messages(state)).toEqual([])
      s.transition(o.id, 'READY', SHOP)
      s.transition(o.id, 'PICKED_UP', SHOP) // collected before the message went out: no need to send it
      shop.clock = () => at(12)
      expect(s.takeNotifications(10)).toEqual([])
    }))
  it('page through what is over, newest first, and only for whose it is', () =>
    inShop((s, shop) => {
      const id = dish(s)
      const ids = Array.from({ length: HISTORY_PAGE + 2 }, (_, i) => {
        shop.clock = () => at(11, Math.floor(i / 2)) // two at the same moment
        const o = place(s, 'U1', `k${i}`, [line(id, 1)])
        s.transition(o.id, 'CANCELLED', SHOP)
        return o.id
      }).reverse()
      place(s, 'U1', 'open', [line(id, 1)])
      const other = place(s, 'U2', 'k', [line(id, 1)]).id
      s.transition(other, 'CANCELLED', SHOP)

      const first = s.historyOf('U1')
      expect([first.orders.map((o) => o.id), first.more]).toEqual([ids.slice(0, HISTORY_PAGE), true])
      const rest = s.historyOf('U1', ids[HISTORY_PAGE - 1])
      expect([rest.orders.map((o) => o.id), rest.more]).toEqual([ids.slice(HISTORY_PAGE), false])
      expect(s.historyOf('U1', other)).toEqual({ orders: [], more: false }) // someone else's order says nothing
    }))
  it('show the queue in order of arrival, and customers their place in it', () =>
    inShop((s, shop) => {
      const id = dish(s)
      const ids = ['U1', 'U2', 'U3'].map((u, i) => {
        shop.clock = () => at(11, i)
        return place(s, u, 'k', [line(id, 1)]).id
      })
      expect(s.activeOrders().map((o) => o.id)).toEqual(ids)
      expect([s.shopStatus().queue, s.ordersOf('U3')[0].ahead]).toEqual([3, 2])
      s.transition(ids[0], 'CANCELLED', SHOP)
      s.transition(ids[1], 'PREPARING', SHOP)
      s.transition(ids[1], 'READY', SHOP)
      expect([s.shopStatus().queue, s.ordersOf('U3')[0].ahead, s.ordersOf('U2')[0].ahead]).toEqual([1, 0, 0])
      expect(s.activeOrders().map((o) => o.id)).toEqual(ids.slice(1))
    }))
})

describe('unseen orders', () => {
  it('stay unseen until the shop acts', () =>
    inShop((s, shop) => {
      const id = dish(s)
      const a = place(s, 'U1', 'k-1', [line(id, 1)])
      expect(a.seen_at).toBeNull()
      expect(s.markSeen(a.id).seen_at).toBe(at(11))
      shop.clock = () => at(11, 1)
      expect(s.markSeen(a.id).seen_at).toBe(at(11)) // a second tap keeps the first time
      expect(s.transition(place(s, 'U1', 'k-2', [line(id, 1)]).id, 'PREPARING', SHOP).seen_at).toBe(at(11, 1))
      expect(s.transition(place(s, 'U1', 'k-3', [line(id, 1)]).id, 'CANCELLED', customer('U1')).seen_at).toBeNull()
      expect(codeOf(() => s.markSeen('nope'))).toBe('not_found')
    }))

  it('are reported to the owners once, after the wait', () =>
    inShop((s, shop, state) => {
      const id = dish(s)
      const missed = [place(s, 'U1', 'k-1', [line(id, 1)]), place(s, 'U1', 'k-2', [line(id, 1)])]
      s.markSeen(place(s, 'U2', 'k-3', [line(id, 1)]).id)
      s.transition(place(s, 'U2', 'k-4', [line(id, 1)]).id, 'CANCELLED', customer('U2'))
      shop.clock = () => at(11, 2)
      const fresh = place(s, 'U3', 'k-5', [line(id, 1)])
      expect(s.alertUnseen(3 * MINUTE, ['O1', 'O2'])).toBe(0)
      expect(s.nextDue(3 * MINUTE, true)).toBe(at(11, 3))
      shop.clock = () => at(11, 3)
      expect([s.alertUnseen(3 * MINUTE, ['O1', 'O2']), s.alertUnseen(3 * MINUTE, ['O1', 'O2'])]).toEqual([2, 0])
      for (const owner of ['O1', 'O2']) {
        const sent = messages(state, `line_user_id = '${owner}'`)
        expect(sent).toHaveLength(1)
        for (const o of missed) expect(sent[0].message).toContain(`#${o.order_no} สั่งเมื่อ 11:00 น.`)
        expect(sent[0].message).not.toContain(`#${fresh.order_no}`)
      }
    }))
})

it('a customer may have ten orders waiting for the shop to accept', () =>
  inShop((s) => {
    const id = dish(s, { daily_limit: 100 })
    const all = Array.from({ length: MAX_WAITING }, (_, i) => place(s, 'UA', `a-${i}`, [line(id, 1)]))
    expect(all).toHaveLength(10)
    expect(codeOf(() => place(s, 'UA', 'a-more', [line(id, 1)]))).toBe('too_many_waiting')
    expect(sold(s, id)).toBe(10)
    expect(s.createOrder(newOrder('UA', 'a-0', [line(id, 1)])).created).toBe(false) // a retry still gets its order back
    place(s, 'UB', 'b-1', [line(id, 1)])
    s.transition(all[0].id, 'PREPARING', SHOP)
    place(s, 'UA', 'a-more', [line(id, 1)])
    expect(s.ordersOf('UA')).toHaveLength(11) // every open one, though the page otherwise shows the latest ten
  }))

describe('PromptPay', () => {
  const pay = { payment: 'promptpay' as const }

  it('waits 15 minutes and holds its dishes', () =>
    inShop((s) => {
      const id = dish(s, { daily_limit: 5 })
      const o = place(s, 'UA', 'a-1', [line(id, 2)], pay)
      expect(o).toMatchObject({ status: 'PENDING_PAYMENT', payment_method: 'promptpay', pay_by: at(11, 15), paid_at: null })
      expect(sold(s, id)).toBe(2)
    }))
  it('is confirmed by the shop only, and then not cancelled by the customer', () =>
    inShop((s, _, state) => {
      const o = place(s, 'UA', 'a-1', [line(dish(s), 1)], pay)
      expect(codeOf(() => s.transition(o.id, 'PREPARING', customer('UA')))).toBe('invalid_transition')
      expect(s.transition(o.id, 'PREPARING', SHOP)).toMatchObject({ status: 'PREPARING', paid_at: at(11), pay_by: null })
      expect(messages(state)).toEqual([]) // the page says it; LINE is kept for "ready"
      expect(codeOf(() => s.transition(o.id, 'CANCELLED', customer('UA')))).toBe('invalid_transition')
      for (const to of ['READY', 'PICKED_UP'] as Status[]) s.transition(o.id, to, SHOP)
      expect(s.getOrder(o.id).paid_at).toBe(at(11))
    }))
  it('expires unpaid and gives everything back', () =>
    inShop((s, shop, state) => {
      const id = dish(s, { daily_limit: 1 })
      const o = place(s, 'UA', 'a-1', [line(id, 1)], pay)
      shop.clock = () => at(11, 14)
      expect(s.staleOrders()).toEqual([])
      expect(codeOf(() => place(s, 'UB', 'b-1', [line(id, 1)]))).toBe('sold_out')
      shop.clock = () => at(11, 15)
      expect(s.staleOrders()).toEqual([o.id])
      expect(s.transition(o.id, 'EXPIRED', { kind: 'system' })).toMatchObject({ status: 'EXPIRED', pay_by: null })
      expect([sold(s, id), s.staleOrders().length]).toEqual([0, 0])
      expect(messages(state)).toHaveLength(1)
      place(s, 'UB', 'b-2', [line(id, 1)])
    }))
  it('waits for the shop, not the clock, once the customer says it is paid', () =>
    inShop((s, shop, state) => {
      const o = place(s, 'UA', 'a-1', [line(dish(s), 1)], pay)
      s.markSeen(o.id)
      expect(codeOf(() => s.claimPaid(o.id, 'UB'))).toBe('not_found')
      shop.clock = () => at(11, 10)
      expect(s.claimPaid(o.id, 'UA')).toMatchObject({ status: 'PENDING_PAYMENT', claimed_at: at(11, 10), pay_by: null, seen_at: null })
      shop.clock = () => at(11, 12)
      expect(s.claimPaid(o.id, 'UA').claimed_at).toBe(at(11, 10)) // a second tap changes nothing
      expect(codeOf(() => s.transition(o.id, 'CANCELLED', customer('UA')))).toBe('claimed')

      expect(s.nextDue(3 * MINUTE, true)).toBe(at(11, 13)) // the owner hears of it, counted from the claim
      expect(s.alertUnseen(3 * MINUTE, ['O1'])).toBe(0)
      shop.clock = () => at(15)
      expect(s.staleOrders()).toEqual([])
      expect(s.alertUnseen(3 * MINUTE, ['O1'])).toBe(1)
      expect(messages(state)).toHaveLength(1)
      expect(s.transition(o.id, 'PREPARING', SHOP)).toMatchObject({ paid_at: at(15), seen_at: at(15) })
      expect(s.claimPaid(o.id, 'UA').status).toBe('PREPARING') // the shop was faster than the tap
    }))
  it('gives the customer the full time again when the shop finds no money', () =>
    inShop((s, shop, state) => {
      const o = place(s, 'UA', 'a-1', [line(dish(s), 1)], pay)
      expect(codeOf(() => s.denyPaid(o.id, 15 * MINUTE))).toBe('invalid_transition') // nothing was claimed
      s.claimPaid(o.id, 'UA')
      shop.clock = () => at(12)
      expect(s.denyPaid(o.id, 15 * MINUTE)).toMatchObject({ status: 'PENDING_PAYMENT', claimed_at: null, denied_at: at(12), pay_by: at(12, 15) })
      expect(messages(state)).toHaveLength(1)
      expect(s.claimPaid(o.id, 'UA')).toMatchObject({ claimed_at: at(12), seen_at: null })
      s.denyPaid(o.id, 15 * MINUTE)
      shop.clock = () => at(12, 15)
      expect(s.staleOrders()).toEqual([o.id])
    }))
  it('can be brought back for a day after it expired', () =>
    inShop((s, shop, state) => {
      const id = dish(s, { daily_limit: 1 })
      const o = place(s, 'UA', 'a-1', [line(id, 1)], pay)
      s.transition(o.id, 'EXPIRED', { kind: 'system' })
      expect(s.expiredOrders().map((x) => x.id)).toEqual([o.id])
      expect(codeOf(() => s.claimPaid(o.id, 'UA'))).toBe('too_late')
      place(s, 'UB', 'b-1', [line(id, 1)]) // somebody took the last one meanwhile
      expect(s.transition(o.id, 'PREPARING', SHOP)).toMatchObject({ status: 'PREPARING', paid_at: at(11) })
      expect([sold(s, id), s.expiredOrders()]).toEqual([2, []])
      expect(messages(state)).toHaveLength(1) // "expired" had not gone out yet, so only the good news does
      expect(s.sales('day').satang).toBe(6000)

      const late = place(s, 'UC', 'c-1', [line(dish(s), 1)], pay)
      s.transition(late.id, 'EXPIRED', { kind: 'system' })
      shop.clock = () => at(35, 1)
      expect(s.expiredOrders()).toEqual([])
      expect(codeOf(() => s.transition(late.id, 'PREPARING', SHOP))).toBe('invalid_transition')
    }))
  it('allows two unpaid orders per customer', () =>
    inShop((s) => {
      const id = dish(s, { daily_limit: 100 })
      const [first] = [1, 2].map((i) => place(s, 'UA', `a-${i}`, [line(id, 1)], pay))
      expect(codeOf(() => place(s, 'UA', 'a-3', [line(id, 1)], pay))).toBe('too_many_unpaid')
      expect(sold(s, id)).toBe(2)
      place(s, 'UB', 'b-1', [line(id, 1)], pay)
      place(s, 'UA', 'a-cash', [line(id, 1)])
      s.transition(first.id, 'CANCELLED', customer('UA'))
      place(s, 'UA', 'a-4', [line(id, 1)], pay)
    }))
})

describe('the owner\'s menu', () => {
  it('can be changed without touching orders or "sold out"', () =>
    inShop((s) => {
      const first = dish(s, { name: 'ข้าวผัด' })
      const id = dish(s, { name: 'ผัดไทย' })
      const o = place(s, 'U1', 'k-1', [line(id, 2)])
      s.setAvailable(id, false) // pressed in the kitchen while the owner has the form open
      const edit = { name: 'ผัดไทยกุ้ง', price_satang: 8000, options: [], daily_limit: 3 }
      expect(s.updateMenuItem(id, edit)).toMatchObject({ is_available: false, sold_today: 2, remaining: 1 })
      expect(s.getOrder(o.id)).toMatchObject({ total_satang: 12000, items: [{ name: 'ผัดไทย' }] })
      expect(s.menuForCustomers().map((m) => m.id)).toEqual([first])
      expect(codeOf(() => place(s, 'U1', 'k-2', [line(id, 1)]))).toBe('sold_out')
      s.setAvailable(id, true)

      // The customer still sees the old price: refuse, and take nothing.
      expect(codeOf(() => place(s, 'U1', 'k-3', [line(id, 1)], { expectedTotal: 6000 }))).toBe('price_changed')
      expect(sold(s, id)).toBe(2)

      s.reorderMenu([id, first])
      expect(s.menuForCustomers().map((m) => m.id)).toEqual([id, first])

      s.setDeleted(id, true)
      expect(s.menuForCustomers().map((m) => m.id)).toEqual([first])
      expect(s.menuForShop().find((m) => m.id === id)?.deleted).toBe(true)
      expect(codeOf(() => place(s, 'U1', 'k-4', [line(id, 1)]))).toBe('sold_out')
      expect(codeOf(() => s.updateMenuItem(id, edit))).toBe('not_found')
      expect(codeOf(() => s.setAvailable(id, true))).toBe('not_found')
      expect(s.setDeleted(id, false)).toMatchObject({ price_satang: 8000 })
      expect(codeOf(() => s.setDeleted(999, true))).toBe('not_found')
    }))
})

describe('sales', () => {
  const finish = (s: Store, id: string) => {
    for (const to of ['PREPARING', 'READY', 'PICKED_UP'] as Status[]) s.transition(id, to, SHOP)
  }
  const pay = { payment: 'promptpay' as const }

  it('count money the shop has, and nothing else', () =>
    inShop((s) => {
      const rice = dish(s)
      const tea = dish(s, { name: 'ชาเย็น', price_satang: 3500 })
      finish(s, place(s, 'U1', 'k', [line(rice, 1), line(tea, 3)]).id) // 165
      s.transition(place(s, 'U2', 'k', [line(rice, 1, ['ไม่เผ็ด'])], pay).id, 'PREPARING', SHOP) // 60, paid, still cooking
      s.transition(place(s, 'U3', 'k', [line(rice, 2)]).id, 'PREPARING', SHOP) // cash, not handed over
      place(s, 'U4', 'k', [line(rice, 1)], pay) // not paid
      const refunded = place(s, 'U5', 'k', [line(rice, 1)], pay).id
      s.transition(refunded, 'PREPARING', SHOP)
      s.transition(refunded, 'CANCELLED', SHOP)

      expect(s.sales('day')).toMatchObject({
        orders: 2, satang: 22500, cash_satang: 16500, promptpay_satang: 6000,
        waiting: { orders: 1, satang: 12000 },
        dishes: [{ name: 'ชาเย็น', qty: 3, satang: 10500 }, { name: 'กะเพรา', qty: 2, satang: 12000 }],
        slots: [{ slot: '11', orders: 2, satang: 22500 }],
      })
    }))
  it('follow the shop\'s day, week and month', () =>
    inShop((s, shop) => {
      s.updateSettings({ open_minute: 0, close_minute: 0 })
      const id = dish(s)
      const sell = (key: string, ms: number) => {
        shop.clock = () => ms
        finish(s, place(s, 'UA', key, [line(id, 1)]).id)
      }
      const DAY = 24 * 60 * MINUTE
      sell('nov', at(12) - 15 * DAY) // 30 November
      sell('sun', at(12) - DAY) // the 14th
      sell('noon', at(12))
      sell('late', at(12) + 13 * 60 * MINUTE) // 1 at night: still the 15th
      // 15 December 2036 is a Monday.
      const day = s.sales('day')
      expect(day).toMatchObject({ today: '2036-12-15', from: '2036-12-15', to: '2036-12-15', orders: 2, previous: { orders: 1 } })
      expect(day.slots.map((x) => x.slot).join()).toBe('12,13,14,15,16,17,18,19,20,21,22,23,0,1')
      const week = s.sales('week')
      expect(week).toMatchObject({ from: '2036-12-15', to: '2036-12-21', orders: 2, previous: { from: '2036-12-08', orders: 1 } })
      expect(week.slots.map((x) => x.orders)).toEqual([2, 0, 0, 0, 0, 0, 0])
      const month = s.sales('month', '2036-12-31')
      expect(month).toMatchObject({ from: '2036-12-01', to: '2036-12-31', orders: 3, previous: { from: '2036-11-01', to: '2036-11-30', orders: 1 } })
      expect(month.slots).toHaveLength(31)
      expect(s.sales('month', '2036-02-10').to).toBe('2036-02-29')
      expect(s.sales('day', '2036-01-01')).toMatchObject({ orders: 0, satang: 0, slots: [], dishes: [] })
    }))
})

it('counts wrong PINs per address: 5, then one every 12 seconds', () =>
  inShop((s, shop) => {
    const guess = (key: string) => s.takeGuess(key)
    expect(Array.from({ length: 7 }, () => guess('attacker'))).toEqual([true, true, true, true, true, false, false])
    expect(guess('owner')).toBe(true)
    s.refundGuess('owner')
    shop.clock = () => at(11) + 11_000
    expect(guess('attacker')).toBe(false)
    shop.clock = () => at(11) + 12_000
    expect([guess('attacker'), guess('attacker')]).toEqual([true, false])
    for (let i = 0; i < 50; i++) { // right PINs cost nothing
      expect(guess('owner')).toBe(true)
      s.refundGuess('owner')
    }
  }))

it('runs each migration once', () =>
  inShop((s, _, state) => {
    dish(s)
    s.migrate()
    expect(s.menuForShop()).toHaveLength(1)
    expect(state.storage.sql.exec('SELECT version FROM schema_version').toArray()).toEqual([{ version: 1 }, { version: 2 }, { version: 3 }, { version: 4 }, { version: 5 }, { version: 6 }, { version: 7 }])
  }))
