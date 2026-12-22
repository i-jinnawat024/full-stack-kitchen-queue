import { useCallback, useEffect, useRef, useState } from 'react'
import { api, ApiError, baht, clock, dayPrefix, minuteToClock, timeOf, type Order, type ShopSettings, type ShopSlot, type Status } from './api'
import MenuAdmin from './MenuAdmin'

type Tab = 'orders' | 'slots' | 'menu'

const COLUMNS: { title: string; statuses: Status[] }[] = [
  { title: 'รอทำ', statuses: ['CONFIRMED'] },
  { title: 'กำลังทำ', statuses: ['PREPARING'] },
  { title: 'รอลูกค้ารับ', statuses: ['READY'] },
]

const NEXT: Partial<Record<Status, { to: Status; label: string }>> = {
  CONFIRMED: { to: 'PREPARING', label: 'เริ่มทำ' },
  PREPARING: { to: 'READY', label: 'เสร็จแล้ว' },
  READY: { to: 'PICKED_UP', label: 'ลูกค้ารับแล้ว' },
}

const RING_EVERY_MS = 4_000
const POLL_MS = 15_000
// No successful refresh for this long: the board may be missing orders.
const STALE_MS = 45_000

const isUnseen = (o: Order) => !o.seen_at && (o.status === 'CONFIRMED' || o.status === 'PENDING_PAYMENT')

// Browsers keep sound off until someone touches the page, and that includes
// every reload of a screen that is still logged in.
let audio: AudioContext | null = null
const getAudio = () => (audio ??= new AudioContext())

function beep() {
  const ctx = getAudio()
  if (ctx.state !== 'running') return // a queued beep would all play at once later
  for (const at of [0, 0.25, 0.5]) {
    const osc = ctx.createOscillator()
    const gain = ctx.createGain()
    osc.frequency.value = 880
    gain.gain.value = 0.3
    osc.connect(gain).connect(ctx.destination)
    osc.start(ctx.currentTime + at)
    osc.stop(ctx.currentTime + at + 0.15)
  }
}

/** Whether sound can play right now. Any tap on the page turns it on. */
function useSoundOn() {
  const [on, setOn] = useState(() => getAudio().state === 'running')
  useEffect(() => {
    const ctx = getAudio()
    const sync = () => setOn(ctx.state === 'running')
    const unlock = () => {
      if (ctx.state !== 'running') ctx.resume().then(sync, () => {})
    }
    ctx.addEventListener('statechange', sync)
    document.addEventListener('click', unlock)
    return () => {
      ctx.removeEventListener('statechange', sync)
      document.removeEventListener('click', unlock)
    }
  }, [])
  return on
}

/** Keep the tablet from sleeping while the board is open (needs HTTPS). */
function useWakeLock(active: boolean) {
  useEffect(() => {
    if (!active || !('wakeLock' in navigator)) return
    let lock: WakeLockSentinel | null = null
    let stopped = false
    const acquire = () => {
      // The browser drops the lock whenever the page is hidden.
      if (document.visibilityState !== 'visible') return
      navigator.wakeLock.request('screen').then(
        (l) => {
          if (stopped) l.release()
          else lock = l
        },
        () => {}, // refused, e.g. low battery
      )
    }
    acquire()
    document.addEventListener('visibilitychange', acquire)
    return () => {
      stopped = true
      document.removeEventListener('visibilitychange', acquire)
      lock?.release()
    }
  }, [active])
}

export default function ShopPage() {
  const [authed, setAuthed] = useState<boolean | null>(null)
  const [tab, setTab] = useState<Tab>('orders')
  const [col, setCol] = useState(0) // phones show one column at a time
  const [orders, setOrders] = useState<Order[]>([])
  const [settings, setSettings] = useState<ShopSettings | null>(null)
  const [slots, setSlots] = useState<ShopSlot[]>([])
  const [live, setLive] = useState(false)
  const [error, setError] = useState('')
  const [now, setNow] = useState(() => Date.now())
  const [lastSync, setLastSync] = useState(() => Date.now())
  const busy = useRef(new Set<string>())
  const loadSeq = useRef(0)
  const soundOn = useSoundOn()
  useWakeLock(authed === true)

  const loadOrders = useCallback(async () => {
    const seq = ++loadSeq.current
    try {
      const { orders } = await api.shopOrders()
      if (seq !== loadSeq.current) return // a newer load is on its way; do not overwrite it with this older list
      setOrders(orders)
      setNow(Date.now()) // keep "minutes waiting" in step with the fresh list
      setLastSync(Date.now())
      setAuthed(true)
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) setAuthed(false)
      // Anything else (offline, server restarting) shows as the stale banner,
      // which also clears itself once a refresh works again.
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

  useEffect(() => {
    loadOrders()
  }, [loadOrders])

  // Live updates. The stream only says "something changed"; we always
  // reload the full list from the API, which is the source of truth. That
  // makes a dropped event or a reconnect harmless: nothing can be missed.
  useEffect(() => {
    if (!authed) return
    let es: EventSource
    let retry: ReturnType<typeof setTimeout> | undefined
    const connect = () => {
      es = new EventSource('/api/shop/stream')
      es.onopen = () => {
        setLive(true)
        loadOrders() // catch up on anything that happened while disconnected
        loadSettings()
      }
      es.onerror = () => {
        setLive(false)
        // EventSource reconnects by itself after a dropped connection, but
        // gives up for good on an HTTP error (a 502 while the app restarts).
        if (es.readyState === EventSource.CLOSED) retry = setTimeout(connect, 3000)
      }
      es.addEventListener('order', () => {
        loadOrders()
        loadSettings()
      })
    }
    connect()
    // Safety net in case the stream silently dies behind some proxy.
    const poll = setInterval(() => {
      loadOrders()
      loadSettings()
    }, POLL_MS)
    const clock = setInterval(() => setNow(Date.now()), 5_000)
    return () => {
      es.close()
      clearTimeout(retry)
      clearInterval(poll)
      clearInterval(clock)
    }
  }, [authed, loadOrders, loadSettings])

  // Ring until someone acknowledges. It follows the list, not the event, so an
  // order that arrived while the screen was offline or reloading rings too.
  const unseenOrders = orders.filter(isUnseen)
  const unseen = unseenOrders.length
  const stale = authed === true && now - lastSync > STALE_MS
  const ringing = authed === true && (unseen > 0 || stale)
  useEffect(() => {
    if (!ringing) return
    beep()
    const t = setInterval(beep, RING_EVERY_MS)
    return () => clearInterval(t)
  }, [ringing, soundOn])

  async function markSeen(o: Order) {
    try {
      const updated = await api.shopMarkSeen(o.id)
      setOrders((list) => list.map((x) => (x.id === o.id ? updated : x)))
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
    loadOrders()
  }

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

  const seen = orders.filter((o) => !isUnseen(o))
  const unpaidOrders = seen.filter((o) => o.status === 'PENDING_PAYMENT')
  const columns = COLUMNS.map((c) => ({ title: c.title, list: seen.filter((o) => c.statuses.includes(o.status)) }))
  // Portions still to finish, per dish, so the cook can fire several at once.
  const portions = new Map<string, number>()
  for (const o of [...columns[0].list, ...columns[1].list]) {
    for (const it of o.items) portions.set(it.name, (portions.get(it.name) ?? 0) + it.qty)
  }
  const toCook = [...portions].sort((a, b) => b[1] - a[1])

  if (authed === null) return <div className="center muted">กำลังโหลด…</div>
  if (!authed) return <PinLogin onDone={() => loadOrders()} />

  return (
    <div className="shop">
      <header className="topbar">
        <h1>{clock(new Date(now).toISOString())}</h1>
        <nav className="tabs">
          <button className={tab === 'orders' ? 'on' : ''} onClick={() => setTab('orders')}>
            ออเดอร์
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
            {settings.accepting_orders ? 'หยุดรับออเดอร์' : 'เปิดรับออเดอร์'}
          </button>
        )}
        <span className={`badge ${live ? 'ok' : 'warn'}`}>{live ? 'ออนไลน์' : 'กำลังเชื่อมต่อ…'}</span>
      </header>

      {error && (
        <div className="alert" onClick={() => setError('')}>
          {error}
        </div>
      )}

      {!soundOn && (
        <button className="sound-off">เสียงเตือนปิดอยู่ แตะที่นี่เพื่อเปิดเสียง</button>
      )}

      {stale && (
        <div className="alert">
          จอนี้ไม่ได้อัปเดตตั้งแต่ {timeOf(new Date(lastSync).toISOString())} อาจมีออเดอร์ใหม่ที่ยังไม่ขึ้น ตรวจอินเทอร์เน็ตของเครื่องนี้
        </div>
      )}

      {unseen > 0 && tab !== 'orders' && (
        <button className="sound-off" onClick={() => setTab('orders')}>
          มีออเดอร์ใหม่ {unseen} รายการ แตะเพื่อดู
        </button>
      )}

      {settings && !settings.accepting_orders && (
        <div className="paused">หยุดรับออเดอร์อยู่ ลูกค้าสั่งเพิ่มไม่ได้ (ออเดอร์ที่รับไว้แล้วยังอยู่ครบ)</div>
      )}

      {tab === 'orders' ? (
        <>
          {/* Nobody has acknowledged these yet. They sit above everything and ring. */}
          {unseenOrders.length > 0 && (
            <section className="incoming" aria-live="assertive">
              <h2>ออเดอร์ใหม่ {unseenOrders.length} รายการ</h2>
              <div className="ticket-grid">
                {unseenOrders.map((o) => (
                  <TicketCard key={o.id} order={o} now={now} onMove={move} onSeen={markSeen} />
                ))}
              </div>
            </section>
          )}
          {/* PromptPay orders wait here until the shop sees the money. They
              cannot be started, so they never mix with the cooking board. */}
          {unpaidOrders.length > 0 && (
            <section className="pending-strip">
              <h2>
                รอเงินเข้า <span className="count">{unpaidOrders.length}</span>
              </h2>
              <div className="ticket-grid">
                {unpaidOrders.map((o) => (
                  <TicketCard key={o.id} order={o} now={now} onMove={move} onSeen={markSeen} />
                ))}
              </div>
            </section>
          )}
          {toCook.length > 0 && (
            <section className="to-cook" aria-label="ยอดรวมที่ต้องทำ">
              <h2>ต้องทำรวม</h2>
              <ul>
                {toCook.map(([name, qty]) => (
                  <li key={name}>
                    <strong>{qty}</strong> {name}
                  </li>
                ))}
              </ul>
            </section>
          )}
          <div className="board-tabs">
            {columns.map((c, i) => (
              <button key={c.title} className={col === i ? 'on' : ''} aria-pressed={col === i} onClick={() => setCol(i)}>
                {c.title} <span className="count">{c.list.length}</span>
              </button>
            ))}
          </div>
          <div className="board">
            {columns.map((c, i) => (
              <section key={c.title} className={`column ${col === i ? 'current' : ''}`}>
                <h2>
                  {c.title} <span className="count">{c.list.length}</span>
                </h2>
                {c.list.map((o) => (
                  <TicketCard key={o.id} order={o} now={now} onMove={move} onSeen={markSeen} />
                ))}
                {c.list.length === 0 && <p className="muted empty">ไม่มีออเดอร์</p>}
              </section>
            ))}
          </div>
        </>
      ) : tab === 'slots' ? (
        settings && <SlotsPanel settings={settings} slots={slots} now={now} onCapacity={(n) => changeSettings({ slot_capacity: n })} />
      ) : (
        <MenuAdmin />
      )}
    </div>
  )
}

function TicketCard({
  order: o,
  now,
  onMove,
  onSeen,
}: {
  order: Order
  now: number
  onMove: (o: Order, to: Status) => void
  onSeen: (o: Order) => void
}) {
  const unseen = isUnseen(o)
  // Minutes until the customer arrives (negative = overdue).
  const until = Math.round((new Date(o.pickup_at).getTime() - now) / 60_000)
  const late = until < 0 && o.status !== 'READY'
  const next = NEXT[o.status]
  const unpaid = o.status === 'PENDING_PAYMENT'
  const payLeft = o.pay_by ? Math.ceil((new Date(o.pay_by).getTime() - now) / 60_000) : 0
  // Already acknowledged, only waiting for the money: one short row, so the
  // cooking board below stays on screen.
  if (unpaid && !unseen) {
    return (
      <article className="unpaid-row">
        <details>
          <summary>
            <strong>#{o.order_no}</strong> รับ {clock(o.pickup_at)}
            <br />
            <span className={payLeft <= 2 ? 'danger-text' : 'muted'}>{payLeft > 0 ? `เหลือ ${payLeft} นาที` : 'หมดเวลาโอนแล้ว'}</span>
          </summary>
          <p>{o.items.map((it) => `${it.qty} ${it.name}${it.options.length ? ` (${it.options.join(', ')})` : ''}`).join(' · ')}</p>
          {o.note && <p>บอกร้าน: {o.note}</p>}
          <button className="link danger" onClick={() => onMove(o, 'CANCELLED')}>
            ยกเลิกออเดอร์
          </button>
        </details>
        <button className="primary" onClick={() => onMove(o, 'CONFIRMED')}>
          เงินเข้าแล้ว {baht(o.total_satang)}
        </button>
      </article>
    )
  }

  const waited = Math.floor((now - new Date(o.created_at).getTime()) / 60_000)
  return (
    <article className={`ticket status-${o.status} ${late ? 'late' : ''} ${unseen ? 'unseen' : ''}`}>
      <header className="ticket-head">
        <div>
          <span className="ticket-time">{clock(o.pickup_at)}</span>
          <span className={`ticket-left ${late ? 'danger-text' : 'muted'}`}>{untilText(o.pickup_at, until)}</span>
        </div>
        <span className="ticket-no">#{o.order_no}</span>
      </header>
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
      {o.note && <div className="ticket-note">{o.note}</div>}
      {unpaid && (
        <div className="pay-line">
          <span>โอนพร้อมเพย์</span>
          <span className={payLeft <= 2 ? 'danger-text' : ''}>{payLeft > 0 ? `เหลือ ${payLeft} นาที` : 'หมดเวลาแล้ว'}</span>
        </div>
      )}
      {unseen ? (
        <button className="primary big" onClick={() => onSeen(o)}>
          รับทราบ{waited > 0 && ` · รอมา ${waited} นาที`}
        </button>
      ) : (
        <>
          {next && (
            <button className="primary big" onClick={() => onMove(o, next.to)}>
              {next.label}
            </button>
          )}
        </>
      )}
      <footer className="order-foot">
        <span className="small muted">
          {baht(o.total_satang)} · {o.payment_method === 'cash' ? 'เก็บเงินตอนรับ' : unpaid ? 'ยังไม่จ่าย' : 'จ่ายแล้ว'}
        </span>
        {o.status !== 'READY' && (
          <button className="link danger" onClick={() => onMove(o, 'CANCELLED')}>
            ยกเลิก
          </button>
        )}
      </footer>
    </article>
  )
}

/** "อีก 12 นาที", "เลย 1 ชม. 5 นาที", or the date for an order left from another day. */
function untilText(pickupAt: string, minutes: number) {
  const day = dayPrefix(pickupAt)
  if (day) return minutes < 0 ? `ค้างจาก ${day}` : day
  const m = Math.abs(minutes)
  const span = m < 60 ? `${m} นาที` : `${Math.floor(m / 60)} ชม.${m % 60 ? ` ${m % 60} นาที` : ''}`
  return minutes < 0 ? `เลย ${span}` : `อีก ${span}`
}

function PinLogin({ onDone }: { onDone: () => void }) {
  const [pin, setPin] = useState('')
  const [error, setError] = useState('')
  async function submit(e: React.FormEvent) {
    e.preventDefault()
    setError('')
    try {
      await api.shopLogin(pin)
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
