import { useCallback, useEffect, useRef, useState } from 'react'
import { api, ApiError, baht, timeOf, type MenuItem, type Order, type Status } from './api'

type Tab = 'orders' | 'menu'

const COLUMNS: { title: string; statuses: Status[] }[] = [
  { title: 'ใหม่', statuses: ['PENDING_PAYMENT', 'CONFIRMED'] },
  { title: 'กำลังทำ', statuses: ['PREPARING'] },
  { title: 'พร้อมรับ', statuses: ['READY'] },
]

const NEXT: Partial<Record<Status, { to: Status; label: string }>> = {
  CONFIRMED: { to: 'PREPARING', label: 'เริ่มทำ' },
  PREPARING: { to: 'READY', label: 'เสร็จแล้ว' },
  READY: { to: 'PICKED_UP', label: 'ลูกค้ารับแล้ว' },
}

let audio: AudioContext | null = null
function beep() {
  // Browsers allow sound only after a user gesture; logging in counts.
  audio ??= new AudioContext()
  const osc = audio.createOscillator()
  const gain = audio.createGain()
  osc.frequency.value = 880
  gain.gain.value = 0.15
  osc.connect(gain).connect(audio.destination)
  osc.start()
  osc.stop(audio.currentTime + 0.3)
}

export default function ShopPage() {
  const [authed, setAuthed] = useState<boolean | null>(null)
  const [tab, setTab] = useState<Tab>('orders')
  const [orders, setOrders] = useState<Order[]>([])
  const [menu, setMenu] = useState<MenuItem[]>([])
  const [live, setLive] = useState(false)
  const [error, setError] = useState('')
  const [now, setNow] = useState(() => Date.now())
  const busy = useRef(new Set<string>())

  const loadOrders = useCallback(async () => {
    try {
      const { orders } = await api.shopOrders()
      setOrders(orders)
      setNow(Date.now()) // keep "minutes waiting" in step with the fresh list
      setAuthed(true)
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) setAuthed(false)
      else setError(e instanceof Error ? e.message : String(e))
    }
  }, [])

  const loadMenu = useCallback(async () => {
    const { items } = await api.shopMenu()
    setMenu(items)
  }, [])

  useEffect(() => {
    loadOrders()
  }, [loadOrders])

  // Live updates. The stream only says "something changed"; we always
  // reload the full list from the API, which is the source of truth. That
  // makes a dropped event or a reconnect harmless: nothing can be missed.
  useEffect(() => {
    if (!authed) return
    const es = new EventSource('/api/shop/stream')
    es.onopen = () => {
      setLive(true)
      loadOrders() // catch up on anything that happened while disconnected
    }
    es.onerror = () => setLive(false) // EventSource reconnects by itself
    es.addEventListener('order', (msg) => {
      const ev = JSON.parse((msg as MessageEvent).data) as { type: string }
      if (ev.type === 'order.created') beep()
      loadOrders()
    })
    // Safety net in case the stream silently dies behind some proxy.
    const poll = setInterval(loadOrders, 30_000)
    const clock = setInterval(() => setNow(Date.now()), 30_000)
    return () => {
      es.close()
      clearInterval(poll)
      clearInterval(clock)
    }
  }, [authed, loadOrders])

  useEffect(() => {
    if (authed && tab === 'menu') loadMenu().catch((e) => setError(String(e)))
  }, [authed, tab, loadMenu])

  async function move(o: Order, to: Status) {
    if (busy.current.has(o.id)) return // ignore double taps on a busy card
    if (to === 'CANCELLED' && !confirm(`ยกเลิกออเดอร์ #${o.order_no}? ลูกค้าจะได้รับแจ้งทาง LINE`)) return
    busy.current.add(o.id)
    try {
      await api.shopSetStatus(o.id, to)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      busy.current.delete(o.id)
      loadOrders()
    }
  }

  async function toggleAvailable(m: MenuItem) {
    try {
      const updated = await api.shopSetAvailable(m.id, !m.is_available)
      setMenu((list) => list.map((x) => (x.id === m.id ? updated : x)))
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  if (authed === null) return <div className="center muted">กำลังโหลด…</div>
  if (!authed) return <PinLogin onDone={() => loadOrders()} />

  return (
    <div className="shop">
      <header className="topbar">
        <h1>จอครัว</h1>
        <nav className="tabs">
          <button className={tab === 'orders' ? 'on' : ''} onClick={() => setTab('orders')}>
            ออเดอร์ ({orders.length})
          </button>
          <button className={tab === 'menu' ? 'on' : ''} onClick={() => setTab('menu')}>
            เมนู
          </button>
        </nav>
        <span className={`badge ${live ? 'ok' : 'warn'}`}>{live ? '● ออนไลน์' : '○ กำลังเชื่อมต่อ…'}</span>
      </header>

      {error && (
        <div className="alert" onClick={() => setError('')}>
          {error}
        </div>
      )}

      {tab === 'orders' ? (
        <div className="board">
          {COLUMNS.map((col) => {
            const list = orders.filter((o) => col.statuses.includes(o.status))
            return (
              <section key={col.title} className="column">
                <h2>
                  {col.title} <span className="muted">{list.length}</span>
                </h2>
                {list.map((o) => (
                  <TicketCard key={o.id} order={o} now={now} onMove={move} />
                ))}
              </section>
            )
          })}
        </div>
      ) : (
        <div className="menu-admin">
          {menu.map((m) => (
            <div key={m.id} className={`menu-row ${m.is_available ? '' : 'off'}`}>
              <div>
                <div>{m.name}</div>
                <div className="muted small">
                  {baht(m.price_satang)} · ขายแล้ววันนี้ {m.sold_today}
                  {m.daily_limit !== null && ` / ${m.daily_limit}`}
                </div>
              </div>
              <button className={m.is_available ? 'secondary' : 'primary'} onClick={() => toggleAvailable(m)}>
                {m.is_available ? 'ปิดขาย (หมด)' : 'เปิดขาย'}
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

function TicketCard({ order: o, now, onMove }: { order: Order; now: number; onMove: (o: Order, to: Status) => void }) {
  // Clamp at 0: the phone/tablet clock may run a little behind the server's.
  const mins = Math.max(0, Math.floor((now - new Date(o.created_at).getTime()) / 60_000))
  const next = NEXT[o.status]
  return (
    <article className={`ticket status-${o.status} ${mins >= 15 && o.status !== 'READY' ? 'late' : ''}`}>
      <div className="order-head">
        <span className="order-no">#{o.order_no}</span>
        <span className="muted">
          {timeOf(o.created_at)} · {mins} นาที
        </span>
      </div>
      <ul className="ticket-items">
        {o.items.map((it, i) => (
          <li key={i}>
            <strong>{it.qty}×</strong> {it.name}
            {it.options.length > 0 && <div className="opts">{it.options.join(' · ')}</div>}
          </li>
        ))}
      </ul>
      {o.note && <div className="ticket-note">📝 {o.note}</div>}
      <div className="order-foot">
        <span>{baht(o.total_satang)}</span>
        {o.status !== 'READY' && (
          <button className="link danger" onClick={() => onMove(o, 'CANCELLED')}>
            ยกเลิก
          </button>
        )}
      </div>
      {next && (
        <button className="primary big" onClick={() => onMove(o, next.to)}>
          {next.label}
        </button>
      )}
    </article>
  )
}

function PinLogin({ onDone }: { onDone: () => void }) {
  const [pin, setPin] = useState('')
  const [error, setError] = useState('')
  async function submit(e: React.FormEvent) {
    e.preventDefault()
    setError('')
    try {
      await api.shopLogin(pin)
      beep() // also unlocks audio for new-order alerts
      onDone()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }
  return (
    <form className="pin" onSubmit={submit}>
      <h1>จอครัว</h1>
      <input
        type="password"
        inputMode="numeric"
        autoFocus
        placeholder="PIN ร้าน"
        value={pin}
        onChange={(e) => setPin(e.target.value)}
      />
      <button className="primary" type="submit">
        เข้าสู่ระบบ
      </button>
      {error && <div className="alert">{error}</div>}
    </form>
  )
}
