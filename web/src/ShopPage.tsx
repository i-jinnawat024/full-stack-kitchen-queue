import { useCallback, useEffect, useRef, useState } from 'react'
import { api, ApiError, baht, clock, minuteToClock, timeOf, type MenuItem, type Order, type ShopSettings, type ShopSlot, type Status } from './api'

type Tab = 'orders' | 'slots' | 'menu'

const COLUMNS: { title: string; statuses: Status[] }[] = [
  { title: 'ใหม่', statuses: ['CONFIRMED'] },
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
  const [settings, setSettings] = useState<ShopSettings | null>(null)
  const [slots, setSlots] = useState<ShopSlot[]>([])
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

  // Pause switch, capacity and how full each slot is. Cheap, so it reloads on
  // every event: a new order changes a slot's load.
  const loadSettings = useCallback(async () => {
    try {
      const r = await api.shopSettings()
      setSettings(r.settings)
      setSlots(r.slots)
    } catch {
      // the orders request already reports auth/network problems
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
      loadSettings()
    }
    es.onerror = () => setLive(false) // EventSource reconnects by itself
    es.addEventListener('order', (msg) => {
      const ev = JSON.parse((msg as MessageEvent).data) as { type: string }
      if (ev.type === 'order.created') beep()
      loadOrders()
      loadSettings()
    })
    // Safety net in case the stream silently dies behind some proxy.
    const poll = setInterval(() => {
      loadOrders()
      loadSettings()
    }, 30_000)
    const clock = setInterval(() => setNow(Date.now()), 30_000)
    return () => {
      es.close()
      clearInterval(poll)
      clearInterval(clock)
    }
  }, [authed, loadOrders, loadSettings])

  useEffect(() => {
    if (authed && tab === 'menu') loadMenu().catch((e) => setError(String(e)))
  }, [authed, tab, loadMenu])

  async function move(o: Order, to: Status) {
    if (busy.current.has(o.id)) return // ignore double taps on a busy card
    if (to === 'CANCELLED' && !confirm(`ยกเลิกออเดอร์ #${o.order_no}? ลูกค้าจะได้รับแจ้งทาง LINE`)) return
    // From here the kitchen starts cooking, so make sure the money is really in.
    if (o.status === 'PENDING_PAYMENT' && to === 'CONFIRMED' && !confirm(`ได้รับเงิน ${baht(o.total_satang)} ของออเดอร์ #${o.order_no} แล้วใช่ไหม?`)) return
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

  async function changeSettings(patch: { accepting_orders?: boolean; slot_capacity?: number }) {
    try {
      setSettings(await api.shopUpdateSettings(patch))
      loadSettings() // refresh the per-slot remaining numbers
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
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
          <button className={tab === 'slots' ? 'on' : ''} onClick={() => setTab('slots')}>
            ช่วงเวลา
          </button>
          <button className={tab === 'menu' ? 'on' : ''} onClick={() => setTab('menu')}>
            เมนู
          </button>
        </nav>
        {settings && (
          <button
            className={settings.accepting_orders ? 'secondary' : 'primary'}
            onClick={() => changeSettings({ accepting_orders: !settings.accepting_orders })}
          >
            {settings.accepting_orders ? '⏸ หยุดรับออเดอร์' : '▶ เปิดรับออเดอร์'}
          </button>
        )}
        <span className={`badge ${live ? 'ok' : 'warn'}`}>{live ? '● ออนไลน์' : '○ กำลังเชื่อมต่อ…'}</span>
      </header>

      {error && (
        <div className="alert" onClick={() => setError('')}>
          {error}
        </div>
      )}

      {settings && !settings.accepting_orders && (
        <div className="paused">หยุดรับออเดอร์อยู่ ลูกค้าสั่งเพิ่มไม่ได้ (ออเดอร์ที่รับไว้แล้วยังอยู่ครบ)</div>
      )}

      {tab === 'orders' ? (
        <>
          {/* Orders paid by PromptPay wait here until the shop sees the money.
              They cannot be started, so they never mix with the cooking board. */}
          {orders.some((o) => o.status === 'PENDING_PAYMENT') && (
            <section className="pending-strip">
              <h2>
                รอรับเงิน <span className="muted">{orders.filter((o) => o.status === 'PENDING_PAYMENT').length}</span>
              </h2>
              <div className="pending-grid">
                {orders
                  .filter((o) => o.status === 'PENDING_PAYMENT')
                  .map((o) => (
                    <TicketCard key={o.id} order={o} now={now} onMove={move} />
                  ))}
              </div>
            </section>
          )}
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
        </>
      ) : tab === 'slots' ? (
        settings && <SlotsPanel settings={settings} slots={slots} now={now} onCapacity={(n) => changeSettings({ slot_capacity: n })} />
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
  // Minutes until the customer arrives (negative = overdue).
  const until = Math.round((new Date(o.pickup_at).getTime() - now) / 60_000)
  const late = until < 0 && o.status !== 'READY'
  const next = NEXT[o.status]
  const unpaid = o.status === 'PENDING_PAYMENT'
  const payLeft = o.pay_by ? Math.ceil((new Date(o.pay_by).getTime() - now) / 60_000) : 0
  return (
    <article className={`ticket status-${o.status} ${late ? 'late' : ''} ${unpaid ? 'unpaid' : ''}`}>
      <div className="order-head">
        <span className="order-no">#{o.order_no}</span>
        <span className="pickup-badge">รับ {clock(o.pickup_at)}</span>
      </div>
      <div className={`small ${late ? 'danger-text' : 'muted'}`}>
        {until >= 0 ? `อีก ${until} นาที` : `เลยเวลา ${-until} นาที`} · สั่งเมื่อ {timeOf(o.created_at)}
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
      {unpaid && (
        <div className="pay-line">
          <span>โอนพร้อมเพย์ {baht(o.total_satang)}</span>
          <span className={payLeft <= 2 ? 'danger-text' : ''}>
            {payLeft > 0 ? `เหลือ ${payLeft} นาที` : 'หมดเวลาแล้ว'}
          </span>
        </div>
      )}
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
      {unpaid && (
        <button className="primary big" onClick={() => onMove(o, 'CONFIRMED')}>
          ได้รับเงินแล้ว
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
        inputMode="text" // the PIN has letters too (at least 8 characters), so not a number pad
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

function SlotsPanel({
  settings,
  slots,
  now,
  onCapacity,
}: {
  settings: ShopSettings
  slots: ShopSlot[]
  now: number
  onCapacity: (n: number) => void
}) {
  return (
    <div className="slots-panel">
      <div className="capacity">
        <div>
          <strong>ความจุต่อช่วง 15 นาที</strong>
          <div className="muted small">
            นับเป็น "หน่วยงานครัว" อาหาร 1 จาน = 1 หน่วย, เครื่องดื่มไม่นับ · ร้านเปิด{' '}
            {minuteToClock(settings.open_minute)}–{minuteToClock(settings.close_minute)}
          </div>
        </div>
        <div className="stepper">
          <button disabled={settings.slot_capacity <= 1} onClick={() => onCapacity(settings.slot_capacity - 1)}>
            −
          </button>
          <span>{settings.slot_capacity}</span>
          <button disabled={settings.slot_capacity >= 100} onClick={() => onCapacity(settings.slot_capacity + 1)}>
            +
          </button>
        </div>
      </div>
      <div className="slot-rows">
        {slots.map((sl) => {
          const past = new Date(sl.start).getTime() + 15 * 60_000 <= now
          const pct = Math.min(100, Math.round((sl.load / Math.max(sl.capacity, 1)) * 100))
          return (
            <div key={sl.start} className={`slot-row ${past ? 'past' : ''}`}>
              <span className="slot-time">{clock(sl.start)}</span>
              <div className="bar">
                <div className={`fill ${pct >= 100 ? 'full' : pct >= 70 ? 'busy' : ''}`} style={{ width: `${pct}%` }} />
              </div>
              <span className="slot-num">
                {sl.load}/{sl.capacity}
              </span>
            </div>
          )
        })}
      </div>
    </div>
  )
}
