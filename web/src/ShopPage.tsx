import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { api, ApiError, baht, clock, errorText, oldOrderDate, type Order, type ShopSettings, type Status } from './api'
import { CatNap, LittleWok } from './art'
import { Icon } from './icons'
import MenuAdmin from './MenuAdmin'
import PinLogin from './PinLogin'
import { clearNotices, pausePush, resumePush, usePush } from './push'
import { loginGuard } from './rules'
import SalesPage from './SalesPage'
import Settings from './ShopSettings'
import { Confirm, Lines, type Question } from './ui'

const TABS = [
  ['kitchen', 'ครัว'],
  ['menu', 'เมนู'],
  ['sales', 'ยอดขาย'], // only for the owner
  ['shop', 'ร้าน'],
] as const

const RING_EVERY_MS = 4_000
const POLL_MS = 15_000
// No successful refresh for this long: the board may be missing orders.
const STALE_MS = 45_000
// Waiting longer than this shows in red.
const LONG_WAIT_MIN = 20

const SLIDE_MS = 450
const onBoard = () => [...document.querySelectorAll<HTMLElement>('[data-order]')]
/**
 * Slides each ticket from where it was to its new place, so the cook sees where it went.
 * It is the real ticket that moves: its buttons work all the way. Call the result before showing a changed list.
 */
function useSlide(orders: Order[]) {
  const before = useRef(new Map<string, DOMRect>())
  useLayoutEffect(() => {
    const from = before.current
    before.current = new Map()
    if (from.size === 0 || matchMedia('(prefers-reduced-motion: reduce)').matches) return
    for (const el of onBoard()) {
      const was = from.get(el.dataset.order!)
      const is = el.getBoundingClientRect()
      if (!was?.width || !is.width) continue // new, or in the half a phone does not show
      const [x, y] = [was.x - is.x, was.y - is.y]
      if (Math.hypot(x, y) < 8) continue // only swinging
      el.animate(
        [{ transform: `translate(${x}px, ${y}px)`, zIndex: 2 }, { transform: 'none', zIndex: 2 }],
        { duration: SLIDE_MS, easing: 'cubic-bezier(0.3, 0.9, 0.3, 1)' },
      )
    }
  }, [orders])
  return useCallback(() => {
    before.current = new Map(onBoard().map((el) => [el.dataset.order!, el.getBoundingClientRect()]))
  }, [])
}

/** Nobody in the shop has reacted to it yet. */
const isNew = (o: Order) => o.status === 'CONFIRMED' || (o.status === 'PENDING_PAYMENT' && !o.seen_at)

/** When the kitchen has to start: at once, or in time for the pickup the customer chose. */
const startOf = (o: Order, lead: number) => (o.pickup_at ? Date.parse(o.pickup_at) - lead * 60_000 : Date.parse(o.created_at))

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

const MUTED_KEY = 'kitchen-muted'
/** The shop's choice for this device only, kept across reloads. */
function useMuted() {
  const [muted, setMuted] = useState(() => localStorage.getItem(MUTED_KEY) === '1')
  const change = (m: boolean) => {
    localStorage.setItem(MUTED_KEY, m ? '1' : '0')
    setMuted(m)
  }
  return [muted, change] as const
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
    // Another app may have taken the sound away. Some devices give it back without a tap.
    document.addEventListener('visibilitychange', unlock)
    return () => {
      ctx.removeEventListener('statechange', sync)
      document.removeEventListener('click', unlock)
      document.removeEventListener('visibilitychange', unlock)
    }
  }, [])
  return on
}

const HINT_KEY = 'kitchen-push-hint'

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
  const [authed, setAuthed] = useState<boolean | null>(null) // null: not known yet
  const [tab, setTab] = useState<(typeof TABS)[number][0]>('kitchen')
  const [side, setSide] = useState<'cook' | 'ready'>('cook') // phones show one half at a time
  const [orders, setOrders] = useState<Order[]>([])
  const beforeSlide = useSlide(orders)
  const [shop, setShop] = useState<ShopSettings | null>(null)
  const [live, setLive] = useState(false)
  const [error, setError] = useState('')
  const [asking, setAsking] = useState<Question | null>(null)
  const [now, setNow] = useState(() => Date.now())
  const [lastSync, setLastSync] = useState(() => Date.now())
  const busy = useRef(new Set<string>())
  const loadSeq = useRef(0)
  const shownSeq = useRef(0)
  const [guard] = useState(loginGuard)
  const soundOn = useSoundOn()
  const [muted, setMuted] = useMuted()
  const push = usePush(authed === true)
  const [hint, setHint] = useState(() => localStorage.getItem(HINT_KEY) !== 'off') // about notifications
  useWakeLock(authed === true)

  const loadOrders = useCallback(async () => {
    const seq = ++loadSeq.current
    try {
      const { orders } = await guard.ask(api.shopOrders)
      // Only an answer older than the list on screen is dropped. Waiting for the
      // newest one would show nothing at all when answers take longer than the polling.
      if (seq < shownSeq.current) return
      shownSeq.current = seq
      beforeSlide()
      setOrders(orders)
      setNow(Date.now()) // keep "minutes waiting" in step with the fresh list
      setLastSync(Date.now())
      setAuthed(true)
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) setAuthed(false)
      // Anything else (offline, server restarting) shows as the stale banner,
      // which also clears itself once a refresh works again.
    }
  }, [beforeSlide, guard])
  const loadShop = useCallback(async () => {
    try {
      setShop(await api.shopSettings())
    } catch {
      // the orders request already reports auth/network problems
    }
  }, [])

  // Until the server has answered once, keep asking: a tablet that starts up
  // before its Wi-Fi must still get to the board by itself.
  useEffect(() => {
    if (authed !== null) return
    loadOrders()
    const t = setInterval(loadOrders, 3_000)
    return () => clearInterval(t)
  }, [authed, loadOrders])

  // Live updates. The connection only says "something changed"; we always
  // reload the full list from the API, which is the source of truth. That
  // makes a dropped event or a reconnect harmless: nothing can be missed.
  useEffect(() => {
    if (!authed) return
    let ws: WebSocket
    let stopped = false
    let retry: ReturnType<typeof setTimeout> | undefined
    const connect = () => {
      ws = new WebSocket(`${location.origin.replace('http', 'ws')}/api/shop/stream`)
      ws.onopen = () => {
        setLive(true)
        loadOrders() // catch up on anything that happened while disconnected
        loadShop()
      }
      ws.onmessage = (e) => {
        if (e.data !== 'changed') return // the answer to a ping
        loadOrders()
        loadShop()
      }
      ws.onclose = () => {
        if (stopped) return
        setLive(false)
        retry = setTimeout(connect, 3000)
      }
    }
    connect()
    // Safety net in case the stream silently dies. The ping keeps an idle
    // connection from being cut.
    const poll = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) ws.send('ping')
      loadOrders()
      loadShop()
    }, POLL_MS)
    const clock = setInterval(() => setNow(Date.now()), 5_000)
    // Back from another app: the timers and the connection may have been asleep.
    const back = () => {
      if (document.visibilityState !== 'visible') return
      setNow(Date.now())
      loadOrders()
      loadShop()
    }
    document.addEventListener('visibilitychange', back)
    return () => {
      stopped = true
      ws.close()
      document.removeEventListener('visibilitychange', back)
      clearTimeout(retry)
      clearInterval(poll)
      clearInterval(clock)
    }
  }, [authed, loadOrders, loadShop])

  // Ring until someone reacts. It follows the list, not the event, so an order
  // that arrived while the screen was offline or reloading rings too.
  const fresh = orders.filter(isNew)
  const stale = authed === true && now - lastSync > STALE_MS
  const ringing = authed === true && (fresh.length > 0 || stale)
  useEffect(() => {
    if (!ringing || muted) return
    beep()
    const t = setInterval(beep, RING_EVERY_MS)
    return () => clearInterval(t)
  }, [ringing, soundOn, muted])

  // Whoever is at the board sees the orders themselves.
  const quiet = authed === true && fresh.length === 0
  useEffect(() => {
    if (!quiet) return
    const clear = () => {
      if (document.visibilityState === 'visible') clearNotices().catch(() => {})
    }
    clear()
    document.addEventListener('visibilitychange', clear)
    return () => document.removeEventListener('visibilitychange', clear)
  }, [quiet])

  // Accepted orders for a later pickup wait apart, and move over with a sound when it is time to start.
  const lead = shop?.pickup_lead ?? 0
  const accepted = orders.filter((o) => o.status === 'PREPARING')
  const later = accepted.filter((o) => o.pickup_at && startOf(o, lead) > now).sort((a, b) => startOf(a, lead) - startOf(b, lead))
  const cooking = accepted.filter((o) => !later.includes(o)).sort((a, b) => startOf(a, lead) - startOf(b, lead))
  const wasLater = useRef<string[]>([])
  const laterIds = later.map((o) => o.id).join()
  const cookingIds = cooking.map((o) => o.id).join()
  useEffect(() => {
    const started = cookingIds.split(',').some((id) => wasLater.current.includes(id))
    wasLater.current = laterIds.split(',').filter(Boolean)
    if (!started || muted) return
    beep()
    setTimeout(beep, RING_EVERY_MS)
  }, [laterIds, cookingIds, muted])

  /** Runs one action on an order, ignoring double taps, then shows what the server has. */
  async function act(o: Order, action: () => Promise<Order>) {
    if (busy.current.has(o.id)) return
    busy.current.add(o.id)
    setError('')
    try {
      const updated = await action()
      shownSeq.current = ++loadSeq.current // a list requested before this change is out of date
      beforeSlide()
      setOrders((list) => list.map((x) => (x.id === o.id ? updated : x)))
    } catch (e) {
      setError(errorText(e))
    } finally {
      busy.current.delete(o.id)
      loadOrders()
    }
  }
  const move = (o: Order, to: Status) => act(o, () => api.shopSetStatus(o.id, to))
  const seen = (o: Order) => act(o, () => api.shopMarkSeen(o.id))
  const askCancel = (o: Order) =>
    setAsking({
      title: `ยกเลิกคิว ${o.order_no}?`,
      detail: `ร้านจะส่งไลน์บอกลูกค้าว่ายกเลิก${o.paid_at ? ' และร้านต้องคืนเงินให้ลูกค้าเอง' : o.claimed_at ? ' ลูกค้าแจ้งว่าโอนแล้ว ถ้าเงินเข้ามาแล้วร้านต้องคืนเอง' : ''}`,
      yes: 'ยกเลิกคิว',
      no: 'ทำต่อ',
      danger: true,
      run: () => move(o, 'CANCELLED'),
    })
  // From here the kitchen starts cooking, so make sure the money is really in.
  const askPaid = (o: Order) =>
    setAsking({
      title: `เงินคิว ${o.order_no} เข้าแล้ว?`,
      detail: `ดูในแอปธนาคารของร้านว่ามียอด ${baht(o.total_satang)} เข้าจริง อย่าดูจากสลิปอย่างเดียว${o.customer_name ? ` ผู้สั่งใช้ชื่อไลน์ว่า ${o.customer_name} ซึ่งอาจไม่ตรงกับชื่อบัญชี` : ''}`,
      yes: 'เงินเข้าแล้ว เริ่มทำ',
      no: 'ยังไม่เข้า',
      run: () => move(o, 'PREPARING'),
    })

  const askNotPaid = (o: Order) =>
    setAsking({
      title: `ไม่พบเงินคิว ${o.order_no}?`,
      detail: `ร้านจะส่งไลน์บอกลูกค้าให้ส่งสลิปในแชท คิวนี้ยังไม่ถูกยกเลิก ลูกค้ามีเวลาอีก 15 นาที`,
      yes: 'ไม่พบเงิน แจ้งลูกค้า',
      no: 'ขอดูอีกที',
      run: () => act(o, () => api.shopNotPaid(o.id)),
    })

  async function changeShop(patch: Parameters<typeof api.shopUpdateSettings>[0]) {
    setError('')
    try {
      setShop(await api.shopUpdateSettings(patch))
    } catch (e) {
      setError(errorText(e))
    }
  }

  /** A new PIN ends the login this page had and brings another one with the answer. */
  const changeAccess = (...args: Parameters<typeof api.ownerChangeAccess>) =>
    guard.change(() => api.ownerChangeAccess(...args), () => {
      loadOrders() // tells whether this screen is still logged in, also when the answer got lost
      push.renew() // a new PIN made the shop forget its devices
    })

  async function logout() {
    try {
      await pausePush().catch(() => {}) // logging out matters more
      await api.shopLogout()
      setShop(null)
      setTab('kitchen')
      setAuthed(false)
      setError('') // from an earlier try
    } catch (e) {
      setError(errorText(e))
      resumePush() // still logged in
      push.renew()
    }
  }

  // One wrong tap here would silence the kitchen, so ask.
  const askLogout = () =>
    setAsking({
      title: 'ออกจากระบบ?',
      detail: 'เครื่องนี้จะไม่ขึ้นออเดอร์ใหม่และไม่มีเสียงเตือน จนกว่าจะใส่ PIN อีกครั้ง',
      yes: 'ออกจากระบบ',
      no: 'อยู่ต่อ',
      run: logout,
    })

  if (authed === null) return <div className="blank">กำลังเชื่อมต่อ ถ้าค้างนานให้ตรวจอินเทอร์เน็ตของเครื่องนี้</div>
  if (!authed) return <PinLogin onDone={() => setAuthed(null)} />

  const unpaid = orders.filter((o) => o.status === 'PENDING_PAYMENT' && o.seen_at)
  const ready = orders.filter((o) => o.status === 'READY')
  // Portions still to cook, per dish, so the cook can fire several at once.
  const portions = new Map<string, number>()
  for (const it of cooking.flatMap((o) => o.items)) portions.set(it.name, (portions.get(it.name) ?? 0) + it.qty)

  return (
    <main className="shop">
      <header className="bar">
        <div className="now">
          <span className="time">{clock(new Date(now).toISOString())}</span>
          <span className={`link-state ${live ? '' : 'off'}`}>{live ? 'อัปเดตสด' : 'กำลังต่อใหม่…'}</span>
        </div>
        <nav>
          {TABS.filter(([key]) => key !== 'sales' || shop?.is_owner).map(([key, label]) => (
            <button key={key} aria-current={tab === key ? 'page' : undefined} onClick={() => setTab(key)}>
              <Icon name={key} />
              {label}
              {key === 'kitchen' && fresh.length > 0 && (
                <span className="count" aria-label={`ออเดอร์ใหม่ ${fresh.length} คิว`}>
                  {fresh.length}
                </span>
              )}
            </button>
          ))}
        </nav>
        <div className="account">
          {shop && <span>{shop.is_owner ? 'เจ้าของร้าน' : 'พนักงาน'}</span>}
          <button onClick={askLogout}>
            <Icon name="logout" />
            ออกจากระบบ
          </button>
        </div>
      </header>

      {muted && (
        <div className="notice split">
          <span>ปิดเสียงเตือนอยู่ ออเดอร์ใหม่จะขึ้นจอโดยไม่มีเสียง</span>
          <button className="main" onClick={() => setMuted(false)}>
            เปิดเสียง
          </button>
        </div>
      )}
      {!muted && !soundOn && <button className="notice loud">เสียงเตือนยังปิดอยู่ แตะตรงนี้เพื่อเปิดเสียง</button>}
      {stale && (
        <p className="notice bad" role="alert">
          จอนี้หยุดอัปเดตตั้งแต่ {clock(new Date(lastSync).toISOString())} อาจมีออเดอร์ที่ยังไม่ขึ้น ตรวจอินเทอร์เน็ตของเครื่องนี้
        </p>
      )}
      {shop && !shop.accepting_orders && (
        <div className="notice split">
          <span>หยุดรับออเดอร์อยู่ ลูกค้าสั่งเพิ่มไม่ได้</span>
          <button className="main" onClick={() => changeShop({ accepting_orders: true })}>
            เปิดรับออเดอร์
          </button>
        </div>
      )}
      {error && (
        <p className="notice bad" role="alert">
          {error}
        </p>
      )}
      {fresh.length > 0 && tab !== 'kitchen' && (
        <button className="notice loud" onClick={() => setTab('kitchen')}>
          มีออเดอร์ใหม่ {fresh.length} คิว แตะเพื่อดู
        </button>
      )}

      {tab === 'menu' && <MenuAdmin />}
      {tab === 'sales' && <SalesPage />}
      {tab === 'shop' && shop && (
        <Settings
          key={`${shop.open_minute}-${shop.close_minute}`}
          shop={shop}
          onChange={changeShop}
          changeAccess={changeAccess}
          onAccess={setShop}
          muted={muted}
          onMute={setMuted}
          onTrySound={beep}
          push={push}
        />
      )}
      {tab === 'kitchen' && (
        <>
          {push.silent && !push.busy && (
            <div className="notice bad split" role="alert">
              <span>
                เครื่องนี้ไม่ได้รับแจ้งเตือนตอนเปิดแอปอื่น เปิดหน้านี้ค้างไว้ก่อน
                {push.state === 'blocked' ? ' แล้วเปิดการแจ้งเตือนของจอครัวในการตั้งค่าของเครื่อง' : push.error && ` (${push.error})`}
              </span>
              {push.state === 'lost' && (
                <button className="main" onClick={push.turnOn}>
                  เปิดแจ้งเตือนใหม่
                </button>
              )}
              {push.state === 'blocked' && (
                <button className="text" onClick={push.turnOff}>
                  ไม่ใช้แจ้งเตือน
                </button>
              )}
            </div>
          )}
          {hint && (push.state === 'install' || push.state === 'off') && (
            <div className="notice split">
              <span>ถ้าสลับไปแอปอื่น หน้านี้จะไม่มีเสียง เปิดแจ้งเตือนไว้เพื่อไม่ให้พลาดออเดอร์</span>
              <button className="main" onClick={() => setTab('shop')}>
                ตั้งแจ้งเตือน
              </button>
              <button
                className="text"
                onClick={() => {
                  localStorage.setItem(HINT_KEY, 'off')
                  setHint(false)
                }}
              >
                ไม่ต้อง
              </button>
            </div>
          )}
          {fresh.length > 0 && (
            <section className="fresh" aria-live="assertive">
              <h2>
                <Icon name="bell" />
                ออเดอร์ใหม่ {fresh.length} คิว
              </h2>
              <div className="tickets rail">
                {fresh.map((o) => (
                  <Ticket key={o.id} order={o} now={now} onCancel={askCancel}>
                    {o.status === 'CONFIRMED' ? (
                      <button className="main big" onClick={() => move(o, 'PREPARING')}>
                        รับออเดอร์
                      </button>
                    ) : o.claimed_at ? (
                      // No "seen" button here: it rings until the shop has decided about the money.
                      <>
                        <p className="claim">
                          ลูกค้าแจ้งว่าโอนแล้วเมื่อ {clock(o.claimed_at)} เช็คยอด {baht(o.total_satang)} ในแอปธนาคาร
                        </p>
                        <button className="main big" onClick={() => askPaid(o)}>
                          เงินเข้าแล้ว
                        </button>
                        <button className="quiet" onClick={() => askNotPaid(o)}>
                          ไม่พบเงิน
                        </button>
                      </>
                    ) : (
                      <button className="main big" onClick={() => seen(o)}>
                        รับทราบ รอเงินเข้า
                      </button>
                    )}
                  </Ticket>
                ))}
              </div>
            </section>
          )}

          {/* These cannot be started until the shop sees the money. */}
          {unpaid.length > 0 && (
            <section className="unpaid">
              <h2>รอเงินเข้า {unpaid.length} คิว</h2>
              {unpaid.map((o) => {
                const left = Math.ceil((Date.parse(o.pay_by ?? '') - now) / 60_000)
                return (
                  <div key={o.id} className="slip" data-order={o.id}>
                    <strong className="no">{o.order_no}</strong>
                    <span className="grow">
                      {o.customer_name && <span className="who">{o.customer_name}</span>}
                      {o.pickup_at && <b>รับ {clock(o.pickup_at)} </b>}
                      {o.items.map((it) => `${it.name} ${it.qty}`).join(', ')}
                      <span className={left <= 2 ? 'urgent' : 'soft'}>{o.denied_at && 'แจ้งลูกค้าแล้วว่าไม่พบเงิน '}{left > 0 ? `เหลือเวลาโอน ${left} นาที` : 'หมดเวลาโอนแล้ว'}</span>
                    </span>
                    <button className="text" onClick={() => askCancel(o)}>
                      ยกเลิก
                    </button>
                    <button className="main" onClick={() => askPaid(o)}>
                      เงินเข้าแล้ว {baht(o.total_satang)}
                    </button>
                  </div>
                )
              })}
            </section>
          )}

          <div className="halves">
            <button aria-pressed={side === 'cook'} onClick={() => setSide('cook')}>
              ต้องทำ <b key={cooking.length}>{cooking.length}</b>
            </button>
            <button aria-pressed={side === 'ready'} onClick={() => setSide('ready')}>
              รอลูกค้ารับ <b key={ready.length}>{ready.length}</b>
            </button>
          </div>
          <div className={`board show-${side}`}>
            <section className="cook">
              <h2>
                ต้องทำ {cooking.length} คิว
                {cooking.length > 0 && <LittleWok />}
              </h2>
              {cooking.length > 1 && (
                <ul className="portions" aria-label="รวมทุกคิว">
                  {[...portions].sort((a, b) => b[1] - a[1]).map(([name, qty]) => (
                    <li key={name}>
                      {name} <b>{qty}</b>
                    </li>
                  ))}
                </ul>
              )}
              {cooking.length === 0 && (
                <div className="idle">
                  {fresh.length === 0 && <CatNap />}
                  <p>ยังไม่มีคิวที่ต้องทำ ออเดอร์ใหม่จะขึ้นที่นี่พร้อมเสียงเตือน</p>
                </div>
              )}
              <div className="tickets">
                {cooking.map((o) => (
                  <Ticket key={o.id} order={o} now={now} onCancel={askCancel}>
                    <button className="main done" onClick={() => move(o, 'READY')}>
                      เสร็จแล้ว แจ้งลูกค้า
                    </button>
                  </Ticket>
                ))}
              </div>
              {later.length > 0 && (
                <div className="later">
                  <h3>ทำทีหลัง {later.length} คิว</h3>
                  <p className="soft">จะย้ายขึ้นไปที่ต้องทำพร้อมเสียงเตือนเมื่อถึงเวลาเริ่ม</p>
                  {later.map((o) => (
                    <div key={o.id} className="slip" data-order={o.id}>
                      <strong className="no">{o.order_no}</strong>
                      <span className="grow">
                        <b>รับ {clock(o.pickup_at!)}</b> เริ่มทำ {clock(new Date(startOf(o, lead)).toISOString())}
                        {o.customer_name && <span className="who">{o.customer_name}</span>}
                        <span className="soft">{o.items.map((it) => `${it.name} ${it.qty}${it.options.length > 0 ? ` (${it.options.join(', ')})` : ''}`).join(', ')}</span>
                        {o.note && <span className="soft">{o.note}</span>}
                      </span>
                      <button className="text" onClick={() => askCancel(o)}>
                        ยกเลิก
                      </button>
                      <button className="quiet" onClick={() => move(o, 'READY')}>
                        เสร็จแล้ว
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </section>
            <section className="ready">
              <h2>รอลูกค้ารับ {ready.length} คิว</h2>
              {ready.length === 0 && <p className="empty">กด “เสร็จแล้ว” ในบิล ลูกค้าจะได้ไลน์และคิวจะย้ายมาที่นี่</p>}
              {ready.map((o) => (
                <article key={o.id} className="pickup" data-order={o.id}>
                  <strong className="no">{o.order_no}</strong>
                  <div>
                    {o.customer_name && <span className="who">{o.customer_name}</span>}
                    {o.pickup_at && <b>นัดรับ {clock(o.pickup_at)}</b>}
                    {oldOrderDate(o, now) && <span className="urgent">ค้างจาก {oldOrderDate(o, now)}</span>}
                    <span className="soft">{o.items.map((it) => `${it.name} ${it.qty}`).join(', ')}</span>
                    <span>{o.payment_method === 'cash' ? `เก็บเงิน ${baht(o.total_satang)}` : 'จ่ายแล้ว'}</span>
                    <Notice order={o} />
                  </div>
                  <button className="main" onClick={() => move(o, 'PICKED_UP')}>
                    ลูกค้ารับแล้ว
                  </button>
                  <button className="text" onClick={() => move(o, 'PREPARING')}>
                    ยังไม่เสร็จ
                  </button>
                </article>
              ))}
            </section>
          </div>
          <Expired changed={orders.map((o) => o.id).join()} onPaid={askPaid} />
        </>
      )}
      {asking && <Confirm question={asking} onClose={() => setAsking(null)} />}
    </main>
  )
}

/** Whether the customer has been told. If not, someone has to call the number out. */
function Notice({ order: o }: { order: Order }) {
  if (o.ready_notice === 'SENT') return <span className="soft">ส่งไลน์บอกลูกค้าแล้ว</span>
  if (o.ready_notice === 'FAILED') return <span className="urgent">ส่งไลน์ไม่ได้ ต้องเรียกคิวเอง</span>
  return <span className="soft">กำลังส่งไลน์…</span>
}

/** Orders that ran out of time. If the money did arrive, the shop brings one back from here. */
function Expired({ changed, onPaid }: { changed: string; onPaid: (o: Order) => void }) {
  const [open, setOpen] = useState(false) // asked for only when somebody looks
  const [list, setList] = useState<Order[] | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    if (!open) return
    let stopped = false
    api.shopExpired().then(
      ({ orders }) => {
        if (stopped) return
        setList(orders)
        setError('')
      },
      (e) => !stopped && setError(errorText(e)),
    )
    return () => {
      stopped = true
    }
  }, [open, changed])
  return (
    <details className="expired" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>คิวที่หมดเวลาโอนใน 24 ชั่วโมง</summary>
      <p className="soft">ถ้าเจอเงินเข้าทีหลัง กดเงินเข้าแล้ว คิวจะกลับไปที่ต้องทำและลูกค้าได้ไลน์บอก</p>
      {error && <p className="urgent">{error}</p>}
      {list?.length === 0 && <p>ไม่มีคิวที่หมดเวลา</p>}
      {list?.map((o) => (
        <div key={o.id} className="slip">
          <strong className="no">{o.order_no}</strong>
          <span className="grow">
            {o.customer_name && <span className="who">{o.customer_name}</span>}
            {o.items.map((it) => `${it.name} ${it.qty}`).join(', ')}
            <span className="soft">สั่งเมื่อ {clock(o.created_at)}</span>
          </span>
          <button className="quiet" onClick={() => onPaid(o)}>
            เงินเข้าแล้ว {baht(o.total_satang)}
          </button>
        </div>
      ))}
    </details>
  )
}

function Ticket({ order: o, now, onCancel, children }: { order: Order; now: number; onCancel: (o: Order) => void; children: React.ReactNode }) {
  const waited = Math.max(0, Math.floor((now - Date.parse(o.created_at)) / 60_000))
  const pay = o.payment_method === 'cash' ? 'เก็บเงินตอนรับ' : o.paid_at ? 'จ่ายแล้ว' : 'ยังไม่จ่าย'
  // With a pickup time that is what counts, not how long ago it was ordered.
  const left = o.pickup_at ? Math.ceil((Date.parse(o.pickup_at) - now) / 60_000) : null
  const late = left === null ? waited >= LONG_WAIT_MIN : left <= 0
  const filled = left === null ? waited / LONG_WAIT_MIN : 1 - left / LONG_WAIT_MIN
  const span = (min: number) => (min < 120 ? `${min} นาที` : `${Math.floor(min / 60)} ชม.`)
  return (
    <article className={`ticket ${isNew(o) ? 'new' : ''}`} data-order={o.id}>
      {/* Fills up while the customer waits, and turns red when it has been too long. */}
      <span className={`wait ${late ? 'over' : ''}`} aria-hidden="true">
        <i style={{ transform: `scaleX(${Math.max(0, Math.min(filled, 1))})` }} />
      </span>
      <header>
        <strong className="no">{o.order_no}</strong>
        <span className={late ? 'urgent' : ''}>
          {oldOrderDate(o, now)
            ? `ค้างจาก ${oldOrderDate(o, now)}`
            : left !== null
              ? left > 0 ? `อีก ${span(left)}` : left === 0 ? 'ถึงเวลารับแล้ว' : `เลยเวลา ${span(-left)}`
              : waited < 1 ? 'เพิ่งสั่ง' : `รอ ${span(waited)}`}
        </span>
      </header>
      {o.pickup_at && <p className="at">รับ {clock(o.pickup_at)} น.</p>}
      {o.customer_name && <p className="who">{o.customer_name}</p>}
      <Lines items={o.items} />
      {o.note && <p className="note">{o.note}</p>}
      <footer>
        <span>
          {baht(o.total_satang)} {pay}
        </span>
        <button className="text" onClick={() => onCancel(o)}>
          ยกเลิก
        </button>
      </footer>
      {children}
    </article>
  )
}
