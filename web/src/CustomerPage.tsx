import { useCallback, useEffect, useMemo, useState } from 'react'
import { QRCodeSVG } from 'qrcode.react'
import {
  api,
  ApiError,
  baht,
  clock,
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
  const [cart, setCart] = useState<CartEntry[]>([])
  const [note, setNote] = useState('')
  const [view, setView] = useState<'menu' | 'cart'>('menu')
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
  // Set when the cart was filled from a chat message: what could not be used.
  const [draftInfo, setDraftInfo] = useState<{ skipped: string[] } | null>(null)

  const [attempt, setAttempt] = useState<{ key: string; pickupAt: string; payment: PaymentMethod } | null>(null)

  const loadMenu = useCallback(async () => {
    const { items } = await api.menu()
    setMenu(items)
    return items
  }, [])

  const loadSlots = useCallback(async () => {
    const r = await api.slots()
    setSlots(r.slots)
    setAccepting(r.accepting_orders)
    setHours(`${minuteToClock(r.open_minute)}–${minuteToClock(r.close_minute)}`)
    setMethods(r.payment_methods)
    setPayMins(Math.max(1, Math.round(r.pay_within_secs / 60)))
    return r.slots
  }, [])

  // The shop's chat bot turned a message into a cart and sent the customer a
  // link with ?draft=<id>. Fill the cart from it, but only with what the menu
  // as it is right now still offers, and always let the customer review it:
  // nothing is ordered until they tap confirm.
  async function openDraft(items: MenuItem[], slotList: CustomerSlot[]) {
    const id = new URLSearchParams(location.search).get('draft')
    if (!id) return
    // Remove it from the address so a reload or a shared link does not refill the cart.
    const url = new URL(location.href)
    url.searchParams.delete('draft')
    history.replaceState(null, '', url)
    try {
      const d = await api.draft(id)
      const skipped: string[] = []
      const entries: CartEntry[] = []
      for (const l of d.lines) {
        const item = items.find((m) => m.id === l.menu_item_id)
        if (!item || item.remaining === 0) {
          skipped.push(item ? `${item.name} หมดแล้ว` : 'บางรายการไม่อยู่ในเมนูแล้ว')
          continue
        }
        const options = l.options.filter((o) => item.options.includes(o))
        const key = lineKey(item.id, options)
        const qty = Math.min(Math.max(l.qty, 1), 20)
        const found = entries.find((e) => e.key === key)
        if (found) found.qty = Math.min(found.qty + qty, 20)
        else entries.push({ key, item, qty, options })
      }
      if (entries.length === 0) {
        setError('ตะกร้าจากข้อความนี้สั่งไม่ได้แล้ว เลือกจากเมนูได้เลยครับ')
        return
      }
      setCart(entries)
      setNote(d.note)
      // The hint is in the shop's clock; slots display in the viewer's. Shop and customers share one zone (see clock()).
      const hinted = slotList.find((sl) => clock(sl.start) === d.pickup_hint)
      if (hinted) setPickup(hinted.start)
      setDraftInfo({ skipped })
      setView('cart')
    } catch (e) {
      // Expired, someone else's, or the network: fall back to the plain menu.
      if (e instanceof ApiError && e.status === 404) {
        setError('ลิงก์ตะกร้านี้หมดอายุแล้ว ลองพิมพ์สั่งใหม่หรือเลือกจากเมนูได้เลยครับ')
      } else {
        setError(e instanceof Error ? e.message : String(e))
      }
    }
  }

  const loadOrders = useCallback(async () => {
    const { orders } = await api.myOrders()
    setOrders(orders)
  }, [])

  useEffect(() => {
    initCustomerAuth()
      .then(async (s) => {
        setSession(s)
        const [items, , slots] = await Promise.all([loadMenu(), loadOrders(), loadSlots()])
        await openDraft(items, slots)
      })
      .catch((e) => setError(e instanceof Error ? e.message : String(e)))
    // openDraft takes what it needs as arguments and runs once, at startup.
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

  // What the confirm button will send: the pending attempt's time if there is
  // one, else the slot we are showing as selected.
  const submitAt = attempt?.pickupAt ?? chosen?.start
  const payment: PaymentMethod = attempt?.payment ?? (methods.includes(method) ? method : 'cash')

  function add(item: MenuItem, options: string[]) {
    setAttempt(null) // a changed cart is a different order
    const key = lineKey(item.id, options)
    setCart((c) => {
      const found = c.find((l) => l.key === key)
      if (found) return c.map((l) => (l.key === key ? { ...l, qty: Math.min(l.qty + 1, 20) } : l))
      return [...c, { key, item, qty: 1, options }]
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
      await api.createOrder(
        cart.map((l) => ({ menu_item_id: l.item.id, qty: l.qty, options: l.options })),
        note.trim(),
        current.pickupAt,
        current.payment,
        current.key,
      )
      setAttempt(null)
      setCart([])
      setNote('')
      setPickup(null)
      setView('menu')
      window.scrollTo({ top: 0, behavior: 'smooth' })
      await Promise.all([loadOrders(), loadMenu()])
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
        if (e.code === 'sold_out') loadMenu().catch(() => {})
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

  const activeOrders = orders.filter((o) => ACTIVE.includes(o.status))

  return (
    <div className="customer">
      <header className="topbar">
        <h1>{SHOP_NAME}</h1>
        {session.mode === 'dev' && <span className="badge warn">dev: {session.name}</span>}
      </header>

      {session.mode === 'dev' && <DevChat />}

      {error && (
        <div className="alert" onClick={() => setError('')}>
          {error}
        </div>
      )}

      {activeOrders.map((o) => (
        <section key={o.id} className={`order-card status-${o.status}`}>
          <div className="order-head">
            <span className="order-no">#{o.order_no}</span>
            <span className="status-pill">{statusLabel[o.status]}</span>
          </div>
          <div className="pickup-line">รับเวลา {clock(o.pickup_at)} น.</div>
          <ul className="order-items">
            {o.items.map((it, i) => (
              <li key={i}>
                {it.qty}× {it.name}
                {it.options.length > 0 && <span className="muted"> ({it.options.join(', ')})</span>}
              </li>
            ))}
          </ul>
          {o.status === 'PENDING_PAYMENT' && o.payment_method === 'promptpay' && <PayPanel order={o} />}
          <div className="order-foot">
            <span className="muted">
              สั่งเมื่อ {timeOf(o.created_at)} ·{' '}
              {o.payment_method === 'promptpay' ? (o.paid_at ? 'โอนพร้อมเพย์แล้ว' : 'โอนพร้อมเพย์') : 'จ่ายตอนรับ'}
            </span>
            <strong>{baht(o.total_satang)}</strong>
          </div>
          {(o.status === 'PENDING_PAYMENT' || (o.status === 'CONFIRMED' && o.payment_method === 'cash')) && (
            <button className="link danger" onClick={() => cancel(o)}>
              ยกเลิกออเดอร์
            </button>
          )}
          {o.status === 'CONFIRMED' && o.payment_method === 'promptpay' && (
            <p className="muted small">ชำระเงินแล้ว หากต้องการยกเลิกหรือขอคืนเงิน กรุณาติดต่อร้าน</p>
          )}
        </section>
      ))}

      {view === 'menu' ? (
        <>
          {!accepting && <div className="paused">ร้านหยุดรับออเดอร์ชั่วคราว ขออภัยในความไม่สะดวก</div>}
          <h2>เมนู</h2>
          <div className="menu">
            {menu.map((m) => (
              <MenuCard key={m.id} item={m} inCart={cart.filter((l) => l.item.id === m.id).reduce((s, l) => s + l.qty, 0)} onAdd={add} />
            ))}
          </div>
          {count > 0 && (
            <button
              className="cart-bar"
              onClick={() => {
                setView('cart')
                window.scrollTo({ top: 0 }) // start the cart at its top, not mid-menu
              }}
            >
              <span>ตะกร้า {count} รายการ</span>
              <strong>{baht(total)} →</strong>
            </button>
          )}
        </>
      ) : (
        <section className="cart">
          {draftInfo && (
            <div className="draft-banner">
              <strong>ตะกร้านี้มาจากข้อความของคุณ</strong> ตรวจสอบรายการ จำนวน และเวลารับให้ถูกต้องก่อนกดยืนยัน ยังไม่ได้สั่งนะครับ
              {draftInfo.skipped.map((s) => (
                <div key={s} className="small warn-text">
                  ⚠️ {s}
                </div>
              ))}
            </div>
          )}
          <button
            className="link"
            onClick={() => {
              setView('menu')
              window.scrollTo({ top: 0 })
            }}
          >
            ← เลือกเมนูเพิ่ม
          </button>
          <h2>ตะกร้า</h2>
          {cart.map((l) => (
            <div key={l.key} className="cart-line">
              <div>
                <div>{l.item.name}</div>
                {l.options.length > 0 && <div className="muted small">{l.options.join(', ')}</div>}
              </div>
              <div className="stepper">
                <button onClick={() => changeQty(l.key, -1)}>−</button>
                <span>{l.qty}</span>
                <button onClick={() => changeQty(l.key, 1)} disabled={l.qty >= 20}>
                  +
                </button>
              </div>
              <div className="price">{baht(l.item.price_satang * l.qty)}</div>
            </div>
          ))}
          <div className="pickup">
            <h2>เวลารับอาหาร</h2>
            {!accepting ? (
              <div className="paused">ร้านหยุดรับออเดอร์ชั่วคราว</div>
            ) : slots.length === 0 ? (
              <div className="paused">วันนี้ไม่มีช่วงเวลารับแล้ว (ร้านเปิด {hours})</div>
            ) : (
              <>
                <div className="slot-grid">
                  {slots.map((sl) => {
                    const ok = fits(sl)
                    return (
                      <button
                        key={sl.start}
                        className={`slot ${chosen?.start === sl.start ? 'on' : ''}`}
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
                {pickupChanged && chosen && (
                  <p className="small warn-text">ช่วงที่เลือกไว้เต็มแล้ว ระบบเปลี่ยนเป็น {clock(chosen.start)} น.</p>
                )}
                {!chosen && !attempt && <p className="small warn-text">ช่วงเวลาที่เหลือไม่พอสำหรับออเดอร์ขนาดนี้ ลองลดจำนวนจาน</p>}
              </>
            )}
          </div>
          <label className="note">
            หมายเหตุถึงร้าน
            <textarea
              value={note}
              maxLength={200}
              onChange={(e) => {
                setAttempt(null)
                setNote(e.target.value)
              }}
              placeholder="เช่น แยกถุง, มารับ 12:15"
            />
          </label>
          <div className="total">
            <span>รวม</span>
            <strong>{baht(total)}</strong>
          </div>
          {methods.length > 1 ? (
            <div className="pay-choice">
              <h2>วิธีชำระเงิน</h2>
              <div className="pay-options" role="radiogroup" aria-label="วิธีชำระเงิน">
                {(
                  [
                    ['cash', 'จ่ายตอนรับ', 'ชำระที่ร้านตอนมารับอาหาร'],
                    ['promptpay', 'โอนพร้อมเพย์', `สแกนจ่ายหลังกดสั่ง ภายใน ${payMins} นาที`],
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
            </div>
          ) : (
            <p className="muted small">ชำระเงินตอนมารับอาหาร</p>
          )}
          {attempt && !submitting && (
            <p className="small warn-text">
              ออเดอร์ที่ส่งไปเมื่อสักครู่ยังไม่ทราบผล กดยืนยันอีกครั้งเพื่อตรวจสอบ ระบบจะไม่สั่งซ้ำ
            </p>
          )}
          <button className="primary" disabled={submitting || cart.length === 0 || !submitAt} onClick={submit}>
            {submitting
              ? 'กำลังส่ง…'
              : submitAt
                ? `${payment === 'promptpay' ? 'สั่งและไปชำระเงิน' : 'ยืนยันสั่งอาหาร'} · รับ ${clock(submitAt)} น.`
                : 'เลือกเวลารับอาหาร'}
          </button>
        </section>
      )}
    </div>
  )
}

function MenuCard({
  item,
  inCart,
  onAdd,
}: {
  item: MenuItem
  inCart: number
  onAdd: (item: MenuItem, options: string[]) => void
}) {
  const [chosen, setChosen] = useState<string[]>([])
  const soldOut = item.remaining === 0
  const toggle = (o: string) => setChosen((c) => (c.includes(o) ? c.filter((x) => x !== o) : [...c, o]))

  return (
    <div className={`menu-card ${soldOut ? 'sold-out' : ''}`}>
      <div className="menu-head">
        <span className="menu-name">{item.name}</span>
        <span className="menu-price">{baht(item.price_satang)}</span>
      </div>
      {item.remaining !== null && (
        <div className={`small ${item.remaining <= 5 ? 'warn-text' : 'muted'}`}>
          {soldOut ? 'หมดแล้ววันนี้' : `เหลือ ${item.remaining} ที่`}
        </div>
      )}
      {item.options.length > 0 && !soldOut && (
        <div className="chips">
          {item.options.map((o) => (
            <button key={o} className={`chip ${chosen.includes(o) ? 'on' : ''}`} onClick={() => toggle(o)}>
              {o}
            </button>
          ))}
        </div>
      )}
      <button
        className="add"
        disabled={soldOut}
        onClick={() => {
          onAdd(item, chosen)
          setChosen([])
        }}
      >
        {soldOut ? 'หมด' : inCart > 0 ? `+ เพิ่ม (มี ${inCart})` : '+ เพิ่ม'}
      </button>
    </div>
  )
}

/**
 * Dev only: stands in for the LINE chat. Type what a customer would send and
 * see the reply the bot would push; the draft link opens in this page.
 */
function DevChat() {
  const [text, setText] = useState('')
  const [reply, setReply] = useState('')
  const [busy, setBusy] = useState(false)
  const draftId = /draft=([0-9a-f-]{36})/.exec(reply)?.[1]

  async function send() {
    setBusy(true)
    try {
      setReply((await api.devChat(text)).reply)
    } catch (e) {
      setReply(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <details className="dev-chat">
      <summary>dev: จำลองแชท LINE</summary>
      <div className="dev-chat-row">
        <input value={text} maxLength={400} placeholder="เช่น กะเพราหมูกรอบ 2 ไม่เผ็ด ชาไทยเย็น 1 รับ 12:15" onChange={(e) => setText(e.target.value)} />
        <button disabled={busy || !text.trim()} onClick={send}>
          ส่ง
        </button>
      </div>
      {reply && <pre className="dev-chat-reply">{reply}</pre>}
      {draftId && <a href={`?draft=${draftId}`}>เปิดตะกร้าจากลิงก์นี้</a>}
    </details>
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
