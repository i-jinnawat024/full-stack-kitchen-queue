import { useCallback, useEffect, useRef, useState } from 'react'
import { QRCodeSVG } from 'qrcode.react'
import { api, ApiError, baht, clock, errorText, hoursText, msUntilOpening, photoUrl, pickupStillFits, pickupTimes, SHOP_NAME, type MenuItem, type Order, type PaymentMethod, type ShopStatus } from './api'
import { addFriend, initCustomerAuth, isFriend, type Session } from './auth'
import { dropCart, loadCart, newCartKey, saveCart, type CartEntry } from './cart'
import { EmptyPlate, OpenArt, OrderScene } from './art'
import { ClosedSign } from './ClosedSign'
import { History } from './History'
import { Icon } from './icons'
import { Confirm, Lines, Sheet, Stepper, type Question } from './ui'

const OPEN: Order['status'][] = ['PENDING_PAYMENT', 'CONFIRMED', 'PREPARING', 'READY']
const MAX_QTY = 20

// Past this, tell the customer to contact the shop instead of trusting the wait.
const SLOW_ACK_MS = 5 * 60_000
// A cancelled or expired order stays on screen this long, so it does not just vanish.
const SHOW_ENDED_MS = 60 * 60_000

// The pickup time in the cart: as soon as possible, "later" but not chosen yet, or the time itself (ISO).
const SOON = ''
const LATER = 'later'
const isTime = (pickup: string) => pickup !== SOON && pickup !== LATER

type Status = ShopStatus & { payment_methods: PaymentMethod[]; pay_within_secs: number }

const lineKey = (id: number, options: string[]) => `${id}|${[...options].sort().join(',')}`

/** What was ordered, to compare a cart with the order the server has. */
const contents = (o: Pick<Order, 'note' | 'payment_method' | 'pickup_at'> & { items: { menu_item_id: number; qty: number; options: string[] }[] }) =>
  JSON.stringify([o.items.map((i) => `${lineKey(i.menu_item_id, i.options)}|${i.qty}`).sort(), o.note, o.payment_method, o.pickup_at])

/** Runs a first load again and again until it works. Returns what to tell the customer meanwhile. */
function useUntilItWorks(load: () => Promise<void>): string {
  const [error, setError] = useState('')
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    let stopped = false
    let wait = 2_000
    const go = async () => {
      try {
        await load()
      } catch (e) {
        if (stopped) return
        const again = !(e instanceof ApiError && e.status === 401) // only opening it from LINE again helps then
        setError(`${errorText(e)}${again ? ' กำลังลองใหม่…' : ''}`)
        if (again) timer = setTimeout(go, wait)
        wait = Math.min(wait * 2, 30_000)
      }
    }
    go()
    return () => {
      stopped = true
      clearTimeout(timer)
    }
  }, [load])
  return error
}

export default function CustomerPage() {
  const [session, setSession] = useState<Session | null>(null)
  const error = useUntilItWorks(useCallback(async () => setSession(await initCustomerAuth()), []))
  // The saved cart belongs to a customer, so the page starts once we know who it is.
  return session ? <Ordering session={session} /> : <div className="blank">{error || 'กำลังโหลด…'}</div>
}

function Ordering({ session }: { session: Session }) {
  const [ready, setReady] = useState(false) // the first load worked
  const [menu, setMenu] = useState<MenuItem[]>([])
  const [shop, setShop] = useState<Status | null>(null)
  const [orders, setOrders] = useState<Order[]>([])
  const [now, setNow] = useState(() => Date.now()) // moves with each poll of the orders
  const [saved] = useState(() => loadCart(session.user)) // from before a reload, a new login or closing the page
  const [cartKey, setCartKey] = useState(saved.key)
  const [cart, setCart] = useState<CartEntry[]>(saved.lines)
  const [note, setNote] = useState(saved.note)
  const [method, setMethod] = useState<PaymentMethod>(saved.method) // what the customer tapped
  const [pickup, setPickup] = useState(saved.pickup ?? SOON)
  const [view, setView] = useState<'home' | 'cart' | 'orders'>(() =>
    new URLSearchParams(location.search).get('view') === 'orders' ? 'orders' : 'home', // the link in the LINE chat
  )
  const [picking, setPicking] = useState<MenuItem | null>(null) // dish whose options are open
  const [asking, setAsking] = useState<Question | null>(null)
  const [hidden, setHidden] = useState<string[]>([]) // ended orders the customer has put away
  const [friend, setFriend] = useState(true)
  const [error, setError] = useState('')
  const [submitting, setSubmitting] = useState(false)

  // One key per cart (cartKey), until the server says that cart became an order.
  // It stays even when the customer edits the cart after a failed try, or opens
  // the page again: that try may have reached the shop, and then the same key
  // gets that order back instead of making a second one.
  const [unsure, setUnsure] = useState(saved.sent) // a try got no clear answer
  const sent = unsure || submitting
  useEffect(() => saveCart(session.user, { key: cartKey, lines: cart, note, method, pickup, sent }), [session, cartKey, cart, note, method, pickup, sent])

  const loadMenu = useCallback(async () => setMenu((await api.menu()).items), [])
  const loadShop = useCallback(async () => setShop(await api.status()), [])
  const asked = useRef(0) // numbers each request for the orders
  const shown = useRef(0) // the one on screen
  const loadOrders = useCallback(async () => {
    const seq = ++asked.current
    const { orders } = await api.myOrders()
    if (seq < shown.current) return orders // older than what is on screen
    shown.current = seq
    setOrders(orders)
    setNow(Date.now())
    return orders
  }, [])

  // Nothing can be ordered before the first load worked: without the list of
  // orders, someone whose order did arrive would not know and order again.
  const start = useCallback(async () => {
    const [, mine] = await Promise.all([loadMenu(), loadOrders(), loadShop()])
    if (saved.sent && saved.lines.length > 0 && !mine.some((o) => o.idempotency_key === saved.key)) {
      // The page was reloaded in the middle of ordering. Say so, or they wait for food nobody makes.
      setError('ออเดอร์ล่าสุดยังไม่ถึงร้าน ตรวจตะกร้าแล้วกดสั่งอีกครั้ง ระบบจะไม่สั่งซ้ำ')
      setView('cart')
    }
    setReady(true)
  }, [loadMenu, loadOrders, loadShop, saved])
  const loadError = useUntilItWorks(start)

  // Poll while an order is open. Not more often: every poll counts against the
  // free plan's daily requests, and LINE tells them when it is ready anyway.
  const waiting = orders.some((o) => OPEN.includes(o.status))
  const emptied = cart.length === 0
  useEffect(() => {
    if (!ready) return
    const refresh = () => {
      if (document.visibilityState === 'visible') loadOrders().catch(() => {})
    }
    const back = () => {
      refresh()
      if (document.visibilityState === 'visible') loadShop().catch(() => {})
    }
    document.addEventListener('visibilitychange', back)
    // An order that got no answer may still arrive after its cart was emptied,
    // but nobody sends that one again: stop asking after 5 minutes.
    let left = emptied && !waiting ? 20 : Infinity
    const t = waiting || unsure ? setInterval(() => (left-- > 0 ? refresh() : clearInterval(t)), 15_000) : undefined
    return () => {
      document.removeEventListener('visibilitychange', back)
      clearInterval(t)
    }
  }, [ready, waiting, unsure, emptied, loadOrders, loadShop])

  useEffect(() => {
    if (waiting) isFriend().then(setFriend)
  }, [waiting])

  // The first pickup times pass while someone reads the bill.
  useEffect(() => {
    if (view !== 'cart') return
    const t = setInterval(() => setNow(Date.now()), 20_000)
    return () => clearInterval(t)
  }, [view])

  // A page left open must not go on saying "closed" after the shop has opened.
  useEffect(() => {
    if (!shop || shop.open) return
    if (!shop.accepting_orders) {
      // A break ends when the kitchen says so. Once a minute, because every request counts against the free plan.
      const t = setInterval(() => document.visibilityState === 'visible' && loadShop().catch(() => {}), 60_000)
      return () => clearInterval(t)
    }
    // Up to a minute late, so that everyone waiting does not ask at once.
    const t = setTimeout(() => loadShop().catch(() => {}), msUntilOpening(shop) + 2_000 + Math.random() * 58_000)
    return () => clearTimeout(t)
  }, [shop, loadShop])

  const total = cart.reduce((s, l) => s + l.item.price_satang * l.qty, 0)
  const count = cart.reduce((s, l) => s + l.qty, 0)
  const methods = shop?.payment_methods ?? ['cash']
  const payment: PaymentMethod = methods.includes(method) ? method : 'cash'

  const inBill = (item: MenuItem) => cart.filter((l) => l.item.id === item.id).reduce((s, l) => s + l.qty, 0)
  /** How many more of it can be ordered, whatever the options. */
  const room = (item: MenuItem) => (item.remaining ?? Infinity) - inBill(item)

  function add(item: MenuItem, options: string[], qty: number) {
    if (qty > room(item)) return
    const key = lineKey(item.id, options)
    setCart((c) =>
      c.some((l) => l.key === key)
        ? c.map((l) => (l.key === key ? { ...l, qty: Math.min(l.qty + qty, MAX_QTY) } : l))
        : [...c, { key, item, qty, options }],
    )
  }
  function changeQty(key: string, delta: number) {
    if (submitting) return // what is being sent must stay what is on screen
    setCart((c) => c.map((l) => (l.key === key ? { ...l, qty: l.qty + delta } : l)).filter((l) => l.qty > 0))
  }
  function go(v: typeof view) {
    setView(v)
    setError('')
    if (v === 'cart') {
      setNow(Date.now())
      loadShop().catch(() => {}) // the shop may have closed meanwhile
    }
    window.scrollTo({ top: 0 })
  }

  const inCart = () => ({ items: cart.map((l) => ({ menu_item_id: l.item.id, qty: l.qty, options: l.options })), note: note.trim(), payment_method: payment, pickup_at: isTime(pickup) ? pickup : undefined })
  const onScreen = (o: Order) =>
    OPEN.includes(o.status) ||
    (['CANCELLED', 'EXPIRED'].includes(o.status) && !hidden.includes(o.id) && now - Date.parse(o.updated_at) < SHOW_ENDED_MS)
  /** The cart became this order, so it is done with. */
  function ordered(o: Order, wanted: ReturnType<typeof inCart>) {
    dropCart(session.user, cartKey)
    setCartKey(newCartKey())
    setUnsure(false)
    setCart([])
    setNote('')
    setPickup(SOON)
    go('home')
    if (wanted.items.length === 0) {
      // Whoever emptied the cart after a try without an answer may think that nothing was ordered.
      if (unsure && onScreen(o)) setError(`ออเดอร์ที่กดสั่งก่อนล้างตะกร้าถึงร้านแล้ว เป็นคิว ${o.order_no} ถ้าไม่ต้องการ กดยกเลิกในบิลหรือติดต่อร้าน`)
      return
    }
    const edited = contents(o) !== contents(wanted)
    if (!onScreen(o)) {
      setError(`ตะกร้านี้สั่งไปแล้ว เป็นคิว ${o.order_no} ซึ่งจบไปแล้ว ${edited ? 'ส่วนที่แก้ทีหลังยังไม่ได้สั่ง ' : ''}ถ้าจะสั่งอีก เลือกเมนูใหม่ได้เลย`)
    } else if (edited) {
      setError(`ออเดอร์ก่อนที่คุณแก้ถึงร้านไปแล้ว เป็นคิว ${o.order_no} ส่วนที่แก้ทีหลังยังไม่ได้สั่ง ตรวจรายการในบิล`)
    }
  }
  useEffect(() => {
    if (!ready || submitting) return
    // A try without an answer did reach the shop: its order shows up in the list.
    const o = orders.find((o) => o.idempotency_key === cartKey)
    if (o) return ordered(o, inCart())
    // The shop may have changed or removed dishes since they were added.
    const current = (l: CartEntry) => menu.find((m) => m.id === l.item.id && l.options.every((x) => m.options.includes(x)))
    if (cart.every((l) => current(l) === l.item)) return
    const gone = cart.filter((l) => !current(l)).map((l) => l.item.name)
    setCart((c) => c.flatMap((l) => ((item) => (item ? [{ ...l, item }] : []))(current(l))))
    if (gone.length > 0) {
      const text = `เอาออกจากตะกร้าแล้ว เพราะตอนนี้ร้านไม่มีให้สั่งแบบที่เลือก: ${[...new Set(gone)].join(', ')}`
      setError((e) => (e ? `${e} ${text}` : text))
    }
  }, [ready, orders, menu, submitting]) // the cart is read as it is at that moment

  async function submit() {
    const sent = inCart()
    setError('')
    setSubmitting(true)
    try {
      const created = await api.createOrder(
        sent.items,
        sent.note,
        sent.payment_method,
        total,
        cartKey,
        sent.pickup_at,
      )
      shown.current = ++asked.current // a list asked for before this does not have the new order
      setOrders((list) => [created, ...list.filter((o) => o.id !== created.id)])
      ordered(created, sent)
      // The order is in. A failed refresh here must not read as a failed order.
      loadOrders().catch(() => {})
      loadMenu().catch(() => {})
    } catch (e) {
      // No answer, or a 5xx: the order may exist. If it does, loading the
      // orders shows its bill.
      if (!(e instanceof ApiError) || e.status >= 500) {
        setError('ยังไม่รู้ว่าออเดอร์ถึงร้านหรือไม่ ตรวจอินเทอร์เน็ตแล้วกดสั่งอีกครั้ง ระบบจะไม่สั่งซ้ำ')
        setUnsure(true)
        loadOrders().catch(() => {})
      } else {
        // These come after the server looked for an order with this key, so there is none.
        if (['sold_out', 'price_changed', 'closed', 'too_many_unpaid', 'too_many_waiting', 'pickup_unavailable'].includes(e.code)) setUnsure(false)
        setError(e.message)
        if (['sold_out', 'price_changed', 'invalid'].includes(e.code)) loadMenu().catch(() => {})
        if (e.code === 'closed' || e.code === 'pickup_unavailable') loadShop().catch(() => {})
        if (e.code === 'pickup_unavailable') {
          setPickup(LATER)
          setNow(Date.now())
        }
      }
    } finally {
      setSubmitting(false)
    }
  }

  async function cancel(o: Order) {
    try {
      await api.cancelOrder(o.id)
      setHidden((h) => [...h, o.id])
      loadMenu().catch(() => {})
    } catch (e) {
      setError(errorText(e))
    }
    loadOrders().catch(() => {})
  }
  async function claimPaid(o: Order) {
    try {
      const updated = await api.claimPaid(o.id)
      shown.current = ++asked.current // a list asked for before this does not know it yet
      setOrders((list) => list.map((x) => (x.id === o.id ? updated : x)))
    } catch (e) {
      setError(errorText(e))
      loadOrders().catch(() => {})
    }
  }
  const askClaim = (o: Order) =>
    setAsking({
      title: `โอน ${baht(o.total_satang)} แล้ว?`,
      detail: 'ร้านจะเช็คยอดในบัญชี แล้วเริ่มทำเมื่อเห็นเงินเข้า หลังแจ้งแล้วจะยกเลิกคิวเองไม่ได้',
      yes: 'โอนแล้ว แจ้งร้าน',
      no: 'ยังไม่ได้โอน',
      run: () => claimPaid(o),
    })
  const askCancel = (o: Order) =>
    setAsking({
      title: `ยกเลิกคิว ${o.order_no}?`,
      detail: 'ร้านจะไม่ทำอาหารในบิลนี้ ถ้าโอนเงินไปแล้ว อย่าเพิ่งยกเลิก ให้ติดต่อร้านก่อน',
      yes: 'ยกเลิกคิว',
      no: 'เก็บไว้',
      danger: true,
      run: () => cancel(o),
    })

  if (!ready || !shop) return <div className="blank">{loadError || 'กำลังโหลด…'}</div>

  // What the customer must act on (collect, pay) comes first.
  const urgency = (o: Order) => ['READY', 'PENDING_PAYMENT', 'PREPARING', 'CONFIRMED'].indexOf(o.status) + (OPEN.includes(o.status) ? 0 : 9)
  const bills = orders.filter(onScreen).sort((a, b) => urgency(a) - urgency(b))

  const closedText = !shop.accepting_orders ? 'ร้านหยุดรับออเดอร์ชั่วคราว' : `ร้านปิดอยู่ เปิด ${hoursText(shop)}`
  const errorNote = error && (
    <p className="notice bad" role="alert">
      {error}
    </p>
  )
  const hasPhotos = menu.some((m) => m.photo) // then every row keeps the space, so the names line up
  const dialogs = asking && <Confirm question={asking} onClose={() => setAsking(null)} />

  if (view === 'cart') {
    const times = pickupTimes(shop, now)
    const missed = isTime(pickup) && !pickupStillFits(shop, pickup, now)
    // After a try without an answer the same order goes out again, whatever the clock says.
    const noTime = (pickup === LATER || missed) && !unsure
    const action = payment === 'promptpay' ? 'สั่งแล้วไปโอนเงิน' : 'สั่งเลย'
    return (
      <main className="customer">
        <header className="sign">
          <button className="round" disabled={submitting} onClick={() => go('home')} aria-label="กลับไปเมนู">
            ‹
          </button>
          <h1>ตรวจก่อนสั่ง</h1>
        </header>
        <section className="sheet-paper">
          {cart.map((l) => (
            <div key={l.key} className="cart-line">
              <div>
                <strong>{l.item.name}</strong>
                {l.options.length > 0 && <em>{l.options.join(', ')}</em>}
                <span className="soft">{baht(l.item.price_satang * l.qty)}</span>
              </div>
              <Stepper qty={l.qty} max={Math.min(MAX_QTY, l.qty + Math.max(0, room(l.item)))} onChange={(d) => changeQty(l.key, d)} label={l.item.name} />
            </div>
          ))}
          {cart.length === 0 && <p>ยังไม่มีอาหารในบิล</p>}
          <button className="text" disabled={submitting} onClick={() => go('home')}>
            เลือกเมนูเพิ่ม
          </button>

          <label className="field">
            <span>บอกร้านเพิ่ม (ไม่บังคับ)</span>
            <textarea
              value={note}
              maxLength={200}
              rows={2}
              placeholder="เช่น ขอช้อนส้อม แยกน้ำซุป"
              disabled={submitting}
              onChange={(e) => setNote(e.target.value)}
            />
          </label>

          {(times.length > 0 || pickup !== SOON) && (
            <PickupField times={times} queue={shop.queue} value={pickup} missed={missed && !unsure} disabled={submitting} onChange={setPickup} />
          )}

          {methods.length > 1 ? (
            <fieldset className="field">
              <legend>จ่ายเงิน</legend>
              {(
                [
                  ['cash', 'จ่ายที่ร้าน', 'จ่ายตอนมารับอาหาร'],
                  ['promptpay', 'โอนพร้อมเพย์', `สแกน QR หลังกดสั่ง ภายใน ${Math.round(shop.pay_within_secs / 60)} นาที`],
                ] as const
              ).map(([m, title, hint]) => (
                <label key={m} className="choice">
                  <input
                    type="radio"
                    name="payment"
                    checked={payment === m}
                    disabled={submitting}
                    onChange={() => setMethod(m)}
                  />
                  <span>
                    <strong>{title}</strong>
                    <span className="soft">{hint}</span>
                  </span>
                </label>
              ))}
            </fieldset>
          ) : (
            <p className="soft">จ่ายเงินที่ร้านตอนมารับอาหาร</p>
          )}
          {session.name && <p className="soft">ร้านจะเห็นชื่อไลน์ของคุณ ({session.name}) ไว้เรียกตอนรับอาหาร</p>}
        </section>

        <div className="dock">
          {errorNote}
          {!shop.open && !unsure && <p className="notice">{closedText}</p>}
          <button className="main wide" disabled={submitting || cart.length === 0 || noTime || (!shop.open && !unsure)} onClick={submit}>
            <span>{submitting ? 'กำลังส่ง…' : noTime ? 'เลือกเวลารับก่อน' : isTime(pickup) ? `${action} รับ ${clock(pickup)} น.` : action}</span>
            <span>{baht(total)}</span>
          </button>
        </div>
        {dialogs}
      </main>
    )
  }

  if (view === 'orders') {
    const current = bills.filter((o) => OPEN.includes(o.status))
    return (
      <main className="customer">
        <header className="sign">
          <button className="round" onClick={() => go('home')} aria-label="กลับไปเมนู">
            ‹
          </button>
          <h1>ออเดอร์ของฉัน</h1>
        </header>
        {errorNote}
        {current.length > 0 && (
          <section className="bills" aria-label="คิวตอนนี้">
            {current.map((o, i) => (
              <Bill key={o.id} order={o} now={now} open={i === 0} onClaim={askClaim} onCancel={askCancel} onHide={() => {}} />
            ))}
          </section>
        )}
        <section className="sheet-paper">
          <h2>ที่ผ่านมา</h2>
          {/* Asked again whenever one of the latest orders ends. */}
          <History changed={orders.filter((o) => !OPEN.includes(o.status)).map((o) => o.id).join()} />
        </section>
        {dialogs}
      </main>
    )
  }

  const queueText = shop.queue > 0 ? `มี ${shop.queue} คิวรออยู่` : 'ไม่มีคิวรอ สั่งได้เลย'
  const corner = (
    <>
      {session.mode === 'dev' && <span className="tag">ทดสอบ: {session.name}</span>}
      {orders.length > 0 && (
        <button className="to-orders" onClick={() => go('orders')}>
          <Icon name="receipt" />
          ออเดอร์ของฉัน
        </button>
      )}
    </>
  )

  return (
    <main className={`customer home ${bills.length > 0 ? 'with-bills' : ''}`}>
      {/* Someone waiting for food needs their queue number first, so the big sign stays away. */}
      {!shop.open && bills.length === 0 ? (
        <ClosedSign name={SHOP_NAME} shop={shop} action={corner} />
      ) : (
        <header className={`front ${bills.length > 0 ? 'small' : ''}`}>
          <div className="front-top">
            <h1>{SHOP_NAME}</h1>
            {corner}
          </div>
          {bills.length === 0 && <p className="front-state">{queueText}</p>}
          <p>{shop.open ? `เปิด ${hoursText(shop)}` : closedText}</p>
          {bills.length === 0 && <OpenArt />}
        </header>
      )}

      {errorNote}
      {bills.length > 0 && (
        <section className="bills" aria-label="คิวของคุณ">
          {bills.map((o, i) => (
            <Bill key={o.id} order={o} now={now} open={i === 0} onClaim={askClaim} onCancel={askCancel} onHide={() => setHidden((h) => [...h, o.id])} />
          ))}
          {!friend && (
            <div className="notice friend">
              <span>เพิ่มร้านเป็นเพื่อนในไลน์ก่อน ร้านถึงจะส่งข้อความบอกตอนอาหารเสร็จได้</span>
              <button
                className="main"
                onClick={() =>
                  addFriend()
                    .then(isFriend)
                    .then(setFriend)
                    .catch(() => setError('เปิดหน้าเพิ่มเพื่อนไม่ได้ ค้นหาไลน์ของร้านแล้วกดเพิ่มเพื่อนเอง'))
                }
              >
                เพิ่มเพื่อน
              </button>
            </div>
          )}
        </section>
      )}

      <section className="sheet-paper">
        <h2>{bills.length > 0 ? 'สั่งเพิ่ม' : 'เมนู'}</h2>
        {!shop.open && menu.length > 0 && <p className="soft">ดูเมนูไว้ก่อนได้ ตอนนี้ยังสั่งไม่ได้</p>}
        {menu.length === 0 && <p className="soft">ร้านยังไม่ได้ลงเมนู</p>}
        <ul className="menu">
          {menu.map((m) => {
            const soldOut = m.remaining === 0
            const chosen = inBill(m)
            return (
              <li key={m.id}>
                {/* The whole row is the button: a big target for a thumb. */}
                <button disabled={room(m) <= 0} onClick={() => (m.options.length > 0 ? setPicking(m) : add(m, [], 1))}>
                  {hasPhotos && (m.photo ? <img className="thumb" src={photoUrl(m.photo)} alt="" loading="lazy" /> : <span className="thumb"><EmptyPlate /></span>)}
                  <span className="dish">
                    <span className="name">{m.name}</span>
                    <span className="price">{soldOut ? 'หมดแล้ว' : baht(m.price_satang)}</span>
                    {!soldOut && m.remaining !== null && m.remaining <= 5 && <span className="few">เหลือ {m.remaining} ที่</span>}
                  </span>
                  {/* The key makes it a new element with each tap, so it hops again. */}
                  {!soldOut && <span key={chosen} className={`add ${chosen > 0 ? 'has' : ''}`}>{chosen > 0 ? chosen : '+'}</span>}
                </button>
              </li>
            )
          })}
        </ul>
      </section>

      {count > 0 && (
        <div className="dock">
          <button className="main wide" onClick={() => go('cart')}>
            <span>ตรวจก่อนสั่ง ({count})</span>
            <span>{baht(total)}</span>
          </button>
        </div>
      )}
      {picking && (
        <DishSheet key={picking.id} item={picking} room={room(picking)} onClose={() => setPicking(null)} onAdd={(options, qty) => add(picking, options, qty)} />
      )}
      {dialogs}
    </main>
  )
}

function headline(o: Order): [string, string] {
  switch (o.status) {
    case 'PENDING_PAYMENT':
      if (o.claimed_at) return ['รอร้านเช็คเงิน', 'แจ้งร้านแล้ว คิวนี้จะไม่หมดเวลา ร้านเริ่มทำเมื่อเห็นเงินเข้า']
      if (o.denied_at) return ['ร้านยังไม่เห็นเงิน', 'ถ้าโอนแล้ว ส่งสลิปในแชทร้าน แล้วกดโอนแล้วอีกครั้ง']
      return ['โอนเงินเพื่อยืนยันคิว', 'ร้านจะเริ่มทำเมื่อเห็นเงินเข้า']
    case 'CONFIRMED':
      return ['ส่งถึงร้านแล้ว', 'รอร้านกดรับสักครู่']
    case 'PREPARING':
      if (o.pickup_at) return [`นัดรับ ${clock(o.pickup_at)} น.`, `${o.paid_at ? 'ร้านได้รับเงินแล้ว ' : ''}ร้านรับคิวแล้ว จะทำให้ทันเวลา เสร็จแล้วร้านส่งไลน์บอก`]
      return [o.ahead ? `อีก ${o.ahead} คิวถึงคุณ` : 'กำลังทำของคุณ', `${o.paid_at ? 'ร้านได้รับเงินแล้ว ' : ''}ปิดหน้านี้ได้ เสร็จแล้วร้านส่งไลน์บอก`]
    case 'READY':
      return ['เสร็จแล้ว มารับได้เลย', 'บอกเลขคิวนี้ที่ร้าน']
    case 'EXPIRED':
      return ['หมดเวลาโอนเงิน', 'ถ้าโอนไปแล้ว ส่งสลิปในแชทร้าน ร้านเปิดคิวนี้ต่อให้ได้']
    default:
      return ['คิวนี้ถูกยกเลิกแล้ว', 'ร้านไม่ได้ทำคิวนี้ สอบถามร้านได้']
  }
}

/** The customer's bill: white while they wait, green when the food is ready. */
function Bill({ order: o, now, open, onClaim, onCancel, onHide }: { order: Order; now: number; open: boolean; onClaim: (o: Order) => void; onCancel: (o: Order) => void; onHide: () => void }) {
  const [title, hint] = headline(o)
  const ended = !OPEN.includes(o.status)
  const claimed = o.status === 'PENDING_PAYMENT' && !!o.claimed_at
  const unpaid = o.status === 'PENDING_PAYMENT' && !claimed // then no QR either, or they might pay twice
  const slow = (claimed || o.status === 'CONFIRMED') && now - Date.parse(o.claimed_at ?? o.created_at) > SLOW_ACK_MS
  const pay = o.payment_method === 'cash' ? 'จ่ายที่ร้าน' : o.paid_at ? 'โอนแล้ว' : claimed ? 'รอร้านเช็ค' : 'รอโอน'
  return (
    <article className={`bill ${o.status === 'READY' ? 'ready' : o.status === 'PREPARING' ? 'cooking' : ended ? 'ended' : ''}`}>
      {open && <OrderScene status={o.status} />}
      <div className="bill-top">
        <div className="queue">
          <span>คิว</span>
          <strong>{o.order_no}</strong>
        </div>
        <div aria-live="polite">
          <h2>{title}</h2>
          <p>{slow ? (claimed ? 'ร้านยังไม่ตอบ ส่งสลิปในแชทร้านได้เลย คิวนี้ไม่หมดเวลา' : 'ร้านยังไม่กดรับ โทรหรือทักหาร้านเพื่อยืนยัน') : hint}</p>
          {o.pickup_at && !ended && o.status !== 'PREPARING' && <p className="agreed">นัดรับ {clock(o.pickup_at)} น.</p>}
        </div>
      </div>
      {!unpaid && !claimed && !ended && <Track status={o.status} later={!!o.pickup_at} />}
      {unpaid && <Pay order={o} onClaim={() => onClaim(o)} />}
      {ended ? (
        <button className="text" onClick={onHide}>
          เก็บบิลนี้
        </button>
      ) : (
        <details open={open || undefined}>
          <summary>
            <span>รายการอาหาร</span>
            <span>
              {baht(o.total_satang)} {pay}
            </span>
          </summary>
          <Lines items={o.items} />
          {o.note && <p className="note">{o.note}</p>}
          {(unpaid || o.status === 'CONFIRMED') && (
            <button className="text" onClick={() => onCancel(o)}>
              ยกเลิกคิว
            </button>
          )}
        </details>
      )}
    </article>
  )
}

const STEPS: [Order['status'], string][] = [
  ['CONFIRMED', 'ถึงร้าน'],
  ['PREPARING', 'กำลังทำ'],
  ['READY', 'มารับได้'],
]
/** How far the order has come. */
function Track({ status, later }: { status: Order['status']; later: boolean }) {
  const at = STEPS.findIndex(([s]) => s === status)
  return (
    <ol className="track">
      {STEPS.map(([s, label], i) => (
        <li key={s} className={i <= at ? 'done' : ''} aria-current={i === at ? 'step' : undefined}>
          {later && s === 'PREPARING' ? 'ร้านรับแล้ว' : label}
        </li>
      ))}
    </ol>
  )
}

/** The QR and countdown for a PromptPay order that is waiting for the transfer. */
function Pay({ order, onClaim }: { order: Order; onClaim: () => void }) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [])
  const left = Math.max(0, Math.floor((Date.parse(order.pay_by ?? '') - now) / 1000)) || 0
  return (
    <div className="pay">
      {order.pay_qr ? <QRCodeSVG value={order.pay_qr} size={208} marginSize={2} /> : <p>ไม่มี QR ติดต่อร้านเพื่อขอวิธีโอน</p>}
      <strong className="amount">{baht(order.total_satang)}</strong>
      <p>แคปหน้าจอ แล้วเลือกรูปในแอปธนาคาร ยอดเงินจะขึ้นให้เอง</p>
      <p className={left <= 60 ? 'urgent' : ''}>
        {left > 0 ? `โอนภายใน ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')} นาที` : 'หมดเวลาแล้ว อย่าเพิ่งโอน'}
      </p>
      <button className="main big" onClick={onClaim}>
        โอนแล้ว แจ้งร้าน
      </button>
    </div>
  )
}

const hourOf = (t: number) => new Date(t).setMinutes(0, 0, 0)
/** As soon as possible, which needs no more taps, or an hour and then a quarter of it. */
function PickupField({ times, queue, value, missed, disabled, onChange }: { times: number[]; queue: number; value: string; missed: boolean; disabled: boolean; onChange: (pickup: string) => void }) {
  const [tapped, setTapped] = useState<number | null>(null)
  const hours = [...new Set(times.map(hourOf))]
  const chosen = isTime(value) && !missed ? Date.parse(value) : null
  const hour = [tapped, chosen && hourOf(chosen)].find((h) => h && hours.includes(h)) ?? hours[0]
  const text = (t: number) => clock(new Date(t).toISOString())
  return (
    <fieldset className="field">
      <legend>มารับเมื่อไหร่</legend>
      <label className="choice">
        <input type="radio" name="pickup" checked={value === SOON} disabled={disabled} onChange={() => onChange(SOON)} />
        <span>
          <strong>เร็วที่สุด</strong>
          <span className="soft">{queue > 0 ? `มี ${queue} คิวก่อนหน้า ` : ''}เสร็จแล้วร้านส่งไลน์บอก</span>
        </span>
      </label>
      {times.length > 0 && (
        <label className="choice">
          <input type="radio" name="pickup" checked={value !== SOON} disabled={disabled} onChange={() => onChange(LATER)} />
          <span>
            <strong>เลือกเวลา</strong>
            <span className="soft">
              วันนี้ {text(times[0])}–{text(times[times.length - 1])} น.
            </span>
          </span>
        </label>
      )}
      {missed && <p className="urgent">{times.length > 0 ? `รับ ${clock(value)} น. ไม่ทันแล้ว เลือกเวลาใหม่` : 'วันนี้เลือกเวลารับไม่ได้แล้ว เลือกเร็วที่สุดแทน'}</p>}
      {value !== SOON && times.length > 0 && (
        <div className="times">
          <div role="group" aria-label="ชั่วโมง">
            {hours.map((h) => (
              <button key={h} type="button" disabled={disabled} aria-pressed={h === hour} onClick={() => setTapped(h)}>
                {new Date(h).getHours()} น.
              </button>
            ))}
          </div>
          <div role="group" aria-label="เวลารับ">
            {times.filter((t) => hourOf(t) === hour).map((t) => (
              <button key={t} type="button" disabled={disabled} aria-pressed={t === chosen} onClick={() => onChange(new Date(t).toISOString())}>
                {text(t)}
              </button>
            ))}
          </div>
        </div>
      )}
    </fieldset>
  )
}

/** Options and quantity for one dish. */
function DishSheet({ item, room, onClose, onAdd }: { item: MenuItem; room: number; onClose: () => void; onAdd: (options: string[], qty: number) => void }) {
  const [chosen, setChosen] = useState<string[]>([])
  const [qty, setQty] = useState(1)
  return (
    <Sheet title={item.name} onClose={onClose}>
      {item.photo && <img className="photo" src={photoUrl(item.photo)} alt="" />}
      <div className="options">
        {item.options.map((o) => (
          <label key={o} className="choice">
            <input
              type="checkbox"
              checked={chosen.includes(o)}
              onChange={() => setChosen((c) => (c.includes(o) ? c.filter((x) => x !== o) : [...c, o]))}
            />
            <span>{o}</span>
          </label>
        ))}
      </div>
      <div className="sheet-foot">
        <Stepper qty={qty} min={1} max={Math.min(MAX_QTY, room)} onChange={(d) => setQty((q) => q + d)} label={item.name} />
        <button
          className="main wide grow"
          onClick={() => {
            onAdd(chosen, qty)
            onClose()
          }}
        >
          <span>ใส่บิล</span>
          <span>{baht(item.price_satang * qty)}</span>
        </button>
      </div>
    </Sheet>
  )
}
