import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { QRCodeSVG } from 'qrcode.react'
import {
  api,
  ApiError,
  baht,
  clock,
  dayPrefix,
  minuteToClock,
  statusLabel,
  timeOf,
  type CustomerSlot,
  type MenuItem,
  type Order,
  type PaymentMethod,
} from './api'
import { initCustomerAuth, type Session } from './auth'

const SHOP_NAME = (import.meta.env.VITE_SHOP_NAME as string | undefined) || 'ร้านของเรา'
const ACTIVE: Order['status'][] = ['PENDING_PAYMENT', 'CONFIRMED', 'PREPARING', 'READY']

// Past this, tell the customer to contact the shop instead of trusting the wait.
const SLOW_ACK_MS = 5 * 60_000
/** The order is in the system but nobody in the shop has acknowledged it. */
const waitingForShop = (o: Order) => o.status === 'CONFIRMED' && !o.seen_at

interface CartEntry {
  key: string // same dish + same options = same line
  item: MenuItem
  qty: number
  options: string[]
}

const lineKey = (id: number, options: string[]) => `${id}|${[...options].sort().join(',')}`

export default function CustomerPage() {
  const [session, setSession] = useState<Session | null>(null)
  const [menu, setMenu] = useState<MenuItem[]>([])
  const [orders, setOrders] = useState<Order[]>([])
  const [now, setNow] = useState(() => Date.now()) // moves with each poll of the orders
  const [cart, setCart] = useState<CartEntry[]>([])
  const [note, setNote] = useState('')
  const [view, setView] = useState<'menu' | 'cart' | 'placed'>('menu')
  const [placedId, setPlacedId] = useState<string | null>(null) // the order just sent
  const [picking, setPicking] = useState<MenuItem | null>(null) // dish whose options are open
  const [allSlots, setAllSlots] = useState(false)
  const [error, setError] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [slots, setSlots] = useState<CustomerSlot[]>([])
  const [accepting, setAccepting] = useState(true)
  const [hours, setHours] = useState('')
  const [pickup, setPickup] = useState<string | null>(null) // what the customer tapped
  const [methods, setMethods] = useState<PaymentMethod[]>(['cash']) // what the shop offers right now
  const [payMins, setPayMins] = useState(15) // how long a PromptPay order waits for the transfer
  const [method, setMethod] = useState<PaymentMethod>('cash') // what the customer tapped

  // One submission attempt: the idempotency key together with the pickup time
  // that was sent with it. If the answer is lost (network drop, server error)
  // the customer taps again and we resend the SAME key and the SAME time, so
  // the server returns the order it already created instead of making a second.
  //
  // It is cleared only by what the customer does (edit the cart or note, tap a
  // slot) or when the server clearly says no. It is deliberately NOT cleared
  // when the displayed slot changes by itself: the slot list refreshes every
  // 20 s, and an order that just committed makes its own slot look fuller.
  // The payment method belongs to the attempt too: a different method is a
  // different order, so choosing one clears the attempt.
  const [attempt, setAttempt] = useState<{ key: string; pickupAt: string; payment: PaymentMethod } | null>(null)

  const loadMenu = useCallback(async () => {
    const { items } = await api.menu()
    setMenu(items)
    // The owner may have changed prices or removed dishes since these were added.
    setCart((c) =>
      c.flatMap((l) => {
        const item = items.find((m) => m.id === l.item.id)
        return item && l.options.every((o) => item.options.includes(o)) ? [{ ...l, item }] : []
      }),
    )
  }, [])

  const loadSlots = useCallback(async () => {
    const r = await api.slots()
    setSlots(r.slots)
    setAccepting(r.accepting_orders)
    setHours(`${minuteToClock(r.open_minute)}–${minuteToClock(r.close_minute)}`)
    setMethods(r.payment_methods)
    setPayMins(Math.max(1, Math.round(r.pay_within_secs / 60)))
  }, [])

  const loadOrders = useCallback(async () => {
    const { orders } = await api.myOrders()
    setOrders(orders)
    setNow(Date.now())
  }, [])

  useEffect(() => {
    initCustomerAuth()
      .then(async (s) => {
        setSession(s)
        await Promise.all([loadMenu(), loadOrders(), loadSlots()])
      })
      .catch((e) => setError(e instanceof Error ? e.message : String(e)))
  }, [loadMenu, loadOrders, loadSlots])

  // Poll order status while the customer waits. Simple and good enough for
  // Phase 0; the LINE push tells them when it is ready anyway.
  const hasActive = orders.some((o) => ACTIVE.includes(o.status))
  useEffect(() => {
    if (!session || !hasActive) return
    const t = setInterval(() => {
      if (document.visibilityState === 'visible') loadOrders().catch(() => {})
    }, 5000)
    return () => clearInterval(t)
  }, [session, hasActive, loadOrders])

  // Slots refresh while the customer is choosing, so "full" shows up before
  // they tap confirm, not after.
  useEffect(() => {
    if (!session || view !== 'cart') return
    loadSlots().catch(() => {})
    const t = setInterval(() => {
      if (document.visibilityState === 'visible') loadSlots().catch(() => {})
    }, 20_000)
    return () => clearInterval(t)
  }, [session, view, loadSlots])

  const total = useMemo(() => cart.reduce((s, l) => s + l.item.price_satang * l.qty, 0), [cart])
  const count = cart.reduce((s, l) => s + l.qty, 0)

  // How much kitchen effort this cart needs. A drink-only cart needs none, so
  // it can take any slot, even a full one.
  const cartLoad = cart.reduce((s, l) => s + l.item.prep_load * l.qty, 0)
  const fits = (sl: CustomerSlot) => accepting && (cartLoad === 0 || sl.remaining >= cartLoad)

  // The slot we will submit: the customer's tap if it still fits, otherwise
  // the earliest slot that does. Derived on every render instead of copied
  // into state, so it can never go stale when slots refresh.
  const chosen = slots.find((sl) => sl.start === pickup && fits(sl)) ?? slots.find(fits)
  const pickupChanged = pickup !== null && chosen !== undefined && chosen.start !== pickup

  // Most people come soon, so show two rows first. A later choice stays visible.
  const firstSlots = slots.slice(0, 8)
  const shownSlots = allSlots || (chosen && !firstSlots.includes(chosen)) ? slots : firstSlots

  // What the confirm button will send: the pending attempt's time if there is
  // one, else the slot we are showing as selected.
  const submitAt = attempt?.pickupAt ?? chosen?.start
  const payment: PaymentMethod = attempt?.payment ?? (methods.includes(method) ? method : 'cash')

  function add(item: MenuItem, options: string[], qty: number) {
    setAttempt(null) // a changed cart is a different order
    const key = lineKey(item.id, options)
    setCart((c) => {
      const found = c.find((l) => l.key === key)
      if (found) return c.map((l) => (l.key === key ? { ...l, qty: Math.min(l.qty + qty, 20) } : l))
      return [...c, { key, item, qty, options }]
    })
  }

  function changeQty(key: string, delta: number) {
    setAttempt(null)
    setCart((c) =>
      c.map((l) => (l.key === key ? { ...l, qty: l.qty + delta } : l)).filter((l) => l.qty > 0),
    )
  }

  async function submit() {
    if (!submitAt) return
    const current = attempt ?? { key: crypto.randomUUID(), pickupAt: submitAt, payment }
    setAttempt(current)
    setError('')
    setSubmitting(true)
    try {
      const created = await api.createOrder(
        cart.map((l) => ({ menu_item_id: l.item.id, qty: l.qty, options: l.options })),
        note.trim(),
        current.pickupAt,
        current.payment,
        total,
        current.key,
      )
      setAttempt(null)
      setCart([])
      setNote('')
      setPickup(null)
      setAllSlots(false)
      setOrders((list) => [created, ...list.filter((o) => o.id !== created.id)])
      setPlacedId(created.id)
      setView('placed')
      window.scrollTo({ top: 0 })
      // The order is in. A failed refresh here must not read as a failed order.
      loadOrders().catch(() => {})
      loadMenu().catch(() => {})
    } catch (e) {
      // 4xx: the server answered and refused, so nothing was created and the
      // next tap should start a fresh attempt. No answer, or a 5xx: the order
      // may exist, so keep the attempt and tap again to find out safely.
      const outcomeUnknown = !(e instanceof ApiError) || e.status >= 500
      if (outcomeUnknown) {
        setError('ส่งออเดอร์ไม่สำเร็จ ตรวจการเชื่อมต่อแล้วกดยืนยันอีกครั้งได้เลย ระบบจะไม่สั่งซ้ำ')
        loadOrders().catch(() => {}) // if it did go through, show it at the top
      } else {
        setAttempt(null)
        setError(e.message)
        // The menu changed under the customer: show it as it is now.
        if (['sold_out', 'price_changed', 'invalid'].includes(e.code)) loadMenu().catch(() => {})
        // The slot filled up, passed, or the shop paused: show what is open now.
        if (['slot_full', 'slot_unavailable', 'closed'].includes(e.code)) loadSlots().catch(() => {})
      }
    } finally {
      setSubmitting(false)
    }
  }

  async function cancel(o: Order) {
    if (!confirm(`ยกเลิกออเดอร์ #${o.order_no}?`)) return
    try {
      await api.cancelOrder(o.id)
      await Promise.all([loadOrders(), loadMenu()])
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
      loadOrders().catch(() => {})
    }
  }

  if (!session) {
    return <div className="center muted">{error || 'กำลังโหลด…'}</div>
  }

  // Orders the customer must act on (collect, pay) come first.
  const urgency = (o: Order) => (o.status === 'READY' ? 0 : o.status === 'PENDING_PAYMENT' ? 1 : 2)
  const activeOrders = orders.filter((o) => ACTIVE.includes(o.status)).sort((a, b) => urgency(a) - urgency(b))

  const placed = orders.find((o) => o.id === placedId)
  const earliest = slots.find((sl) => sl.available)
  const go = (v: typeof view) => {
    setView(v)
    window.scrollTo({ top: 0 }) // each view starts at its top
  }

  // In the cart this sits right above the confirm button, where the eye is.
  const errorNote = error && (
    <button className="alert" role="alert" onClick={() => setError('')}>
      {error}
    </button>
  )

  return (
    <div className="customer">
      <header className="topbar">
        {view === 'cart' && (
          <button className="back" onClick={() => go('menu')} aria-label="กลับไปหน้าเมนู">
            ‹
          </button>
        )}
        <div className="shop-id">
          <h1>{view === 'cart' ? 'ตรวจออเดอร์' : SHOP_NAME}</h1>
          {view !== 'cart' && (
            <p className="small muted">
              {!accepting
                ? 'หยุดรับออเดอร์ชั่วคราว'
                : earliest
                  ? `รับได้เร็วสุด ${clock(earliest.start)} น. · เปิด ${hours}`
                  : `วันนี้ปิดรับแล้ว · เปิด ${hours}`}
            </p>
          )}
        </div>
        {session.mode === 'dev' && <span className="badge warn">dev: {session.name}</span>}
      </header>

      {view !== 'cart' && errorNote}

      {view === 'placed' && placed && (
        <section className="placed">
          <p className="placed-lead">{placed.status === 'PENDING_PAYMENT' ? 'อีกขั้นเดียว โอนเงินเพื่อยืนยัน' : 'ส่งออเดอร์แล้ว'}</p>
          <div className="placed-no">#{placed.order_no}</div>
          <p>
            บอกเลขนี้ตอนรับอาหาร <strong>{clock(placed.pickup_at)} น.</strong>
          </p>
          <OrderCard order={placed} now={now} onCancel={cancel} expanded />
          <button className="secondary big" onClick={() => go('menu')}>
            กลับไปหน้าเมนู
          </button>
        </section>
      )}

      {view === 'menu' && (
        <>
          {activeOrders.length > 0 && (
            <section className="my-orders">
              <h2>ออเดอร์ของคุณ</h2>
              {activeOrders.map((o) => (
                <OrderCard key={o.id} order={o} now={now} onCancel={cancel} />
              ))}
            </section>
          )}
          {!accepting && <div className="paused">ร้านหยุดรับออเดอร์ชั่วคราว ดูเมนูได้ แต่ยังสั่งไม่ได้</div>}
          <h2>เมนู</h2>
          <ul className="menu">
            {menu.map((m) => (
              <MenuRow
                key={m.id}
                item={m}
                inCart={cart.filter((l) => l.item.id === m.id).reduce((s, l) => s + l.qty, 0)}
                onPick={() => (m.options.length > 0 ? setPicking(m) : add(m, [], 1))}
              />
            ))}
          </ul>
          {count > 0 && (
            <div className="action-bar">
              <button className="primary big split" onClick={() => go('cart')}>
                <span>ดูตะกร้า · {count} รายการ</span>
                <span>{baht(total)}</span>
              </button>
            </div>
          )}
        </>
      )}

      {picking && (
        <DishSheet
          key={picking.id}
          item={picking}
          onClose={() => setPicking(null)}
          onAdd={(options, qty) => add(picking, options, qty)}
        />
      )}

      {view === 'cart' && (
        <section className="cart">
          <div className="panel lines">
            {cart.map((l) => (
              <div key={l.key} className="cart-line">
                <div className="cart-dish">
                  <div className="dish-name">{l.item.name}</div>
                  {l.options.length > 0 && <div className="opts">{l.options.join(' · ')}</div>}
                  <div className="muted small">{baht(l.item.price_satang * l.qty)}</div>
                </div>
                <Stepper qty={l.qty} max={20} onChange={(d) => changeQty(l.key, d)} label={l.item.name} />
              </div>
            ))}
            {cart.length === 0 && <p className="muted">ตะกร้าว่างแล้ว</p>}
            <button className="link" onClick={() => go('menu')}>
              + เพิ่มเมนูอื่น
            </button>
          </div>

          <div className="panel">
            <h2>มารับกี่โมง</h2>
            {!accepting ? (
              <div className="paused">ร้านหยุดรับออเดอร์ชั่วคราว</div>
            ) : slots.length === 0 ? (
              <div className="paused">วันนี้ไม่มีช่วงเวลารับแล้ว (ร้านเปิด {hours})</div>
            ) : (
              <>
                <div className="slot-grid">
                  {shownSlots.map((sl) => {
                    const ok = fits(sl)
                    const on = chosen?.start === sl.start
                    return (
                      <button
                        key={sl.start}
                        className={`slot ${on ? 'on' : ''}`}
                        aria-pressed={on}
                        disabled={!ok}
                        onClick={() => {
                          setAttempt(null) // the customer chose a different time on purpose
                          setPickup(sl.start)
                        }}
                      >
                        {clock(sl.start)}
                        {!ok && <small>{sl.remaining === 0 ? 'เต็ม' : 'ที่ไม่พอ'}</small>}
                      </button>
                    )
                  })}
                </div>
                {shownSlots.length < slots.length && (
                  <button className="link" onClick={() => setAllSlots(true)}>
                    ดูเวลาอื่น ถึง {clock(slots[slots.length - 1].start)} น.
                  </button>
                )}
                {pickupChanged && chosen && (
                  <p className="small warn-text">ช่วงที่เลือกไว้เต็มแล้ว ระบบเปลี่ยนเป็น {clock(chosen.start)} น.</p>
                )}
                {!chosen && !attempt && <p className="small warn-text">ช่วงเวลาที่เหลือไม่พอสำหรับออเดอร์ขนาดนี้ ลองลดจำนวนจาน</p>}
              </>
            )}
          </div>

          <div className="panel">
            <h2>จ่ายเงินแบบไหน</h2>
            {methods.length > 1 ? (
              <div className="pay-options" role="radiogroup" aria-label="วิธีชำระเงิน">
                {(
                  [
                    ['cash', 'จ่ายตอนรับ', 'จ่ายที่ร้านตอนมารับอาหาร'],
                    ['promptpay', 'โอนพร้อมเพย์', `สแกน QR หลังกดสั่ง ภายใน ${payMins} นาที`],
                  ] as const
                ).map(([m, title, hint]) => (
                  <button
                    key={m}
                    role="radio"
                    aria-checked={payment === m}
                    className={`pay-option ${payment === m ? 'on' : ''}`}
                    onClick={() => {
                      setAttempt(null) // a different way to pay is a different order
                      setMethod(m)
                    }}
                  >
                    <strong>{title}</strong>
                    <small>{hint}</small>
                  </button>
                ))}
              </div>
            ) : (
              <p className="flush">จ่ายที่ร้านตอนมารับอาหาร</p>
            )}
          </div>

          <label className="panel note">
            <span className="label">บอกร้านเพิ่ม (ไม่บังคับ)</span>
            <textarea
              value={note}
              maxLength={200}
              rows={2}
              onChange={(e) => {
                setAttempt(null)
                setNote(e.target.value)
              }}
              placeholder="เช่น แยกน้ำซุป ขอช้อนส้อม"
            />
          </label>

          <div className="action-bar">
            {errorNote}
            {attempt && !submitting && (
              <p className="small warn-text">ยังไม่ทราบผลของออเดอร์ที่ส่งไป กดอีกครั้งเพื่อตรวจสอบ ระบบจะไม่สั่งซ้ำ</p>
            )}
            <button className="primary big split" disabled={submitting || cart.length === 0 || !submitAt} onClick={submit}>
              <span>
                {submitting
                  ? 'กำลังส่ง…'
                  : submitAt
                    ? `${payment === 'promptpay' ? 'สั่งและไปโอนเงิน' : 'ยืนยันสั่ง'} · รับ ${clock(submitAt)} น.`
                    : 'เลือกเวลารับอาหาร'}
              </span>
              <span>{baht(total)}</span>
            </button>
          </div>
        </section>
      )}
    </div>
  )
}

const STEPS = ['ส่งถึงร้าน', 'ร้านรับแล้ว', 'กำลังทำ', 'พร้อมรับ']
const stepOf = (o: Order) => (o.status === 'READY' ? 3 : o.status === 'PREPARING' ? 2 : waitingForShop(o) ? 0 : 1)

/** One of the customer's open orders: a one-line summary that opens to the details. */
function OrderCard({
  order: o,
  now,
  onCancel,
  expanded = false,
}: {
  order: Order
  now: number
  onCancel: (o: Order) => void
  expanded?: boolean
}) {
  const unpaid = o.status === 'PENDING_PAYMENT'
  const step = stepOf(o)
  const slow = waitingForShop(o) && now - new Date(o.created_at).getTime() > SLOW_ACK_MS
  return (
    <details className={`order-card status-${o.status}`} open={expanded || unpaid || undefined}>
      <summary>
        <span className="order-no">#{o.order_no}</span>
        <span className="order-state">
          <strong>{waitingForShop(o) ? 'รอร้านกดรับ' : statusLabel[o.status]}</strong>
          <span className="muted small">
            รับ {dayPrefix(o.pickup_at)}
            {clock(o.pickup_at)} น.
          </span>
        </span>
        <span className="order-total">{baht(o.total_satang)}</span>
      </summary>
      {!unpaid && (
        <ol className="steps">
          {STEPS.map((label, i) => (
            <li key={label} className={i <= step ? 'done' : ''} aria-current={i === step ? 'step' : undefined}>
              {label}
            </li>
          ))}
        </ol>
      )}
      {slow && <p className="small warn-text">ร้านยังไม่กดรับ กรุณาทักหรือโทรหาร้านเพื่อยืนยัน</p>}
      {unpaid && o.payment_method === 'promptpay' && <PayPanel order={o} />}
      <ul className="order-items">
        {o.items.map((it, i) => (
          <li key={i}>
            <span className="qty">{it.qty}</span>
            <span>
              {it.name}
              {it.options.length > 0 && <span className="opts">{it.options.join(' · ')}</span>}
            </span>
          </li>
        ))}
      </ul>
      {o.note && <p className="small muted">บอกร้าน: {o.note}</p>}
      <div className="order-foot">
        <span className="muted small">
          สั่งเมื่อ {timeOf(o.created_at)} · {o.payment_method === 'promptpay' ? (o.paid_at ? 'โอนแล้ว' : 'โอนพร้อมเพย์') : 'จ่ายตอนรับ'}
        </span>
        {(unpaid || (o.status === 'CONFIRMED' && o.payment_method === 'cash')) && (
          <button className="link danger" onClick={() => onCancel(o)}>
            ยกเลิกออเดอร์
          </button>
        )}
      </div>
      {o.status === 'CONFIRMED' && o.payment_method === 'promptpay' && (
        <p className="muted small">จ่ายแล้ว ถ้าต้องการยกเลิกหรือขอเงินคืน กรุณาติดต่อร้าน</p>
      )}
    </details>
  )
}

function Stepper({ qty, max, min = 0, onChange, label }: { qty: number; max: number; min?: number; onChange: (delta: number) => void; label: string }) {
  return (
    <div className="stepper">
      <button onClick={() => onChange(-1)} disabled={qty <= min} aria-label={`ลด ${label}`}>
        −
      </button>
      <span>{qty}</span>
      <button onClick={() => onChange(1)} disabled={qty >= max} aria-label={`เพิ่ม ${label}`}>
        +
      </button>
    </div>
  )
}

/** The whole row is the button: a big target for a thumb. */
function MenuRow({ item, inCart, onPick }: { item: MenuItem; inCart: number; onPick: () => void }) {
  const soldOut = item.remaining === 0
  return (
    <li>
      <button className="menu-row" disabled={soldOut} onClick={onPick}>
        <span className="menu-text">
          <span className="dish-name">{item.name}</span>
          <span className="menu-price">{baht(item.price_satang)}</span>
          {soldOut ? (
            <span className="small danger-text">วันนี้หมดแล้ว</span>
          ) : (
            item.remaining !== null &&
            item.remaining <= 5 && <span className="small warn-text">เหลือ {item.remaining} ที่</span>
          )}
        </span>
        {!soldOut && <span className={`plus ${inCart > 0 ? 'has' : ''}`}>{inCart > 0 ? inCart : '+'}</span>}
      </button>
    </li>
  )
}

/** Options and quantity for one dish. A native dialog gives focus trap and Esc for free. */
function DishSheet({ item, onClose, onAdd }: { item: MenuItem; onClose: () => void; onAdd: (options: string[], qty: number) => void }) {
  const ref = useRef<HTMLDialogElement>(null)
  const [chosen, setChosen] = useState<string[]>([])
  const [qty, setQty] = useState(1)
  const max = Math.min(20, item.remaining ?? 20)
  useEffect(() => {
    if (ref.current && !ref.current.open) ref.current.showModal()
  }, [])
  const toggle = (o: string) => setChosen((c) => (c.includes(o) ? c.filter((x) => x !== o) : [...c, o]))
  return (
    <dialog
      ref={ref}
      className="sheet"
      aria-label={item.name}
      onClose={onClose}
      onClick={(e) => {
        if (e.target === ref.current) ref.current.close() // a tap on the backdrop
      }}
    >
      <div className="sheet-body">
        <div className="sheet-head">
          <h2>{item.name}</h2>
          <button className="close" onClick={() => ref.current?.close()} aria-label="ปิด">
            ×
          </button>
        </div>
        <p className="small muted">เลือกได้ตามต้องการ หรือไม่เลือกก็ได้</p>
        <div className="chips">
          {item.options.map((o) => (
            <button key={o} className={`chip ${chosen.includes(o) ? 'on' : ''}`} aria-pressed={chosen.includes(o)} onClick={() => toggle(o)}>
              {o}
            </button>
          ))}
        </div>
        <div className="sheet-foot">
          <Stepper qty={qty} min={1} max={max} onChange={(d) => setQty((q) => q + d)} label={item.name} />
          <button
            className="primary big split"
            onClick={() => {
              onAdd(chosen, qty)
              ref.current?.close()
            }}
          >
            <span>ใส่ตะกร้า</span>
            <span>{baht(item.price_satang * qty)}</span>
          </button>
        </div>
      </div>
    </dialog>
  )
}

/** The QR and countdown for a PromptPay order that is waiting for the transfer. */
function PayPanel({ order }: { order: Order }) {
  const deadline = order.pay_by ? new Date(order.pay_by).getTime() : 0
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [])
  const left = Math.max(0, Math.floor((deadline - now) / 1000))
  const mmss = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`

  return (
    <div className="pay-panel">
      {order.pay_qr ? (
        <div className="qr">
          <QRCodeSVG value={order.pay_qr} size={208} marginSize={2} />
        </div>
      ) : (
        <p className="muted small">ไม่พบ QR กรุณาติดต่อร้าน</p>
      )}
      <div className="pay-amount">{baht(order.total_satang)}</div>
      <p className="small muted">
        สแกนด้วยแอปธนาคาร (หรือแคปหน้าจอแล้วเลือกรูปในแอป) ยอดจะถูกกรอกให้ครบ
        <br />
        จ่ายแล้วรอสักครู่ ร้านจะยืนยันและหน้านี้จะอัปเดตเอง
      </p>
      <div className={`countdown ${left <= 60 ? 'urgent' : ''}`}>
        {left > 0 ? `ชำระภายใน ${mmss} นาที` : 'หมดเวลาแล้ว กำลังตรวจสอบ…'}
      </div>
    </div>
  )
}
