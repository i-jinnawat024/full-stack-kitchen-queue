import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api, ApiError, baht, statusLabel, timeOf, type MenuItem, type Order } from './api'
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

  // One idempotency key per cart. A double tap or a retry after a network
  // error reuses it, so the server creates the order at most once. Changing
  // the cart means a different order, so the key is thrown away.
  const idemKey = useRef<string | null>(null)
  useEffect(() => {
    idemKey.current = null
  }, [cart, note])

  const loadMenu = useCallback(async () => {
    const { items } = await api.menu()
    setMenu(items)
  }, [])

  const loadOrders = useCallback(async () => {
    const { orders } = await api.myOrders()
    setOrders(orders)
  }, [])

  useEffect(() => {
    initCustomerAuth()
      .then(async (s) => {
        setSession(s)
        await Promise.all([loadMenu(), loadOrders()])
      })
      .catch((e) => setError(e instanceof Error ? e.message : String(e)))
  }, [loadMenu, loadOrders])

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

  const total = useMemo(() => cart.reduce((s, l) => s + l.item.price_satang * l.qty, 0), [cart])
  const count = cart.reduce((s, l) => s + l.qty, 0)

  function add(item: MenuItem, options: string[]) {
    const key = lineKey(item.id, options)
    setCart((c) => {
      const found = c.find((l) => l.key === key)
      if (found) return c.map((l) => (l.key === key ? { ...l, qty: Math.min(l.qty + 1, 20) } : l))
      return [...c, { key, item, qty: 1, options }]
    })
  }

  function changeQty(key: string, delta: number) {
    setCart((c) =>
      c.map((l) => (l.key === key ? { ...l, qty: l.qty + delta } : l)).filter((l) => l.qty > 0),
    )
  }

  async function submit() {
    setError('')
    setSubmitting(true)
    idemKey.current ??= crypto.randomUUID()
    try {
      await api.createOrder(
        cart.map((l) => ({ menu_item_id: l.item.id, qty: l.qty, options: l.options })),
        note.trim(),
        idemKey.current,
      )
      setCart([])
      setNote('')
      setView('menu')
      window.scrollTo({ top: 0, behavior: 'smooth' })
      await Promise.all([loadOrders(), loadMenu()])
    } catch (e) {
      // Keep the cart and the key: tapping again safely retries the same order.
      setError(e instanceof Error ? e.message : String(e))
      if (e instanceof ApiError && e.code === 'sold_out') loadMenu().catch(() => {})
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
          <ul className="order-items">
            {o.items.map((it, i) => (
              <li key={i}>
                {it.qty}× {it.name}
                {it.options.length > 0 && <span className="muted"> ({it.options.join(', ')})</span>}
              </li>
            ))}
          </ul>
          <div className="order-foot">
            <span className="muted">สั่งเมื่อ {timeOf(o.created_at)} · จ่ายตอนรับ</span>
            <strong>{baht(o.total_satang)}</strong>
          </div>
          {(o.status === 'CONFIRMED' || o.status === 'PENDING_PAYMENT') && (
            <button className="link danger" onClick={() => cancel(o)}>
              ยกเลิกออเดอร์
            </button>
          )}
        </section>
      ))}

      {view === 'menu' ? (
        <>
          <h2>เมนู</h2>
          <div className="menu">
            {menu.map((m) => (
              <MenuCard key={m.id} item={m} inCart={cart.filter((l) => l.item.id === m.id).reduce((s, l) => s + l.qty, 0)} onAdd={add} />
            ))}
          </div>
          {count > 0 && (
            <button className="cart-bar" onClick={() => setView('cart')}>
              <span>ตะกร้า {count} รายการ</span>
              <strong>{baht(total)} →</strong>
            </button>
          )}
        </>
      ) : (
        <section className="cart">
          <button className="link" onClick={() => setView('menu')}>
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
          <label className="note">
            หมายเหตุถึงร้าน
            <textarea
              value={note}
              maxLength={200}
              onChange={(e) => setNote(e.target.value)}
              placeholder="เช่น แยกถุง, มารับ 12:15"
            />
          </label>
          <div className="total">
            <span>รวม</span>
            <strong>{baht(total)}</strong>
          </div>
          <p className="muted small">ชำระเงินตอนมารับอาหาร</p>
          <button className="primary" disabled={submitting || cart.length === 0} onClick={submit}>
            {submitting ? 'กำลังส่ง…' : 'ยืนยันสั่งอาหาร'}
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
