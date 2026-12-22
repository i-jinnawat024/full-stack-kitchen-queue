import { useEffect, useState } from 'react'
import { api, baht, errorText, type Period, type Sales, type Tally } from './api'

const PERIODS: [Period, string, string][] = [
  ['day', 'วัน', 'วันก่อนหน้า'],
  ['week', 'สัปดาห์', 'สัปดาห์ก่อนหน้า'],
  ['month', 'เดือน', 'เดือนก่อนหน้า'],
]
const DISHES_FIRST = 10
const RELOAD_MS = 60_000

// Shop days are plain dates, so they are read and written as UTC: no time zone can move them.
const show = (date: string, o: Intl.DateTimeFormatOptions) =>
  new Date(date).toLocaleDateString('th-TH', { ...o, timeZone: 'UTC' })
const nextDay = (date: string, n: number) => new Date(Date.parse(date) + n * 86_400_000).toISOString().slice(0, 10)

function title(s: Sales): string {
  if (s.period === 'month') return show(s.from, { month: 'long', year: 'numeric' })
  if (s.period === 'week') return `${show(s.from, { day: 'numeric', month: 'short' })} – ${show(s.to, { day: 'numeric', month: 'short', year: '2-digit' })}`
  if (s.from === s.today) return 'วันนี้'
  return show(s.from, { weekday: 'short', day: 'numeric', month: 'short', year: '2-digit' })
}
const count = (t: Tally) => `${t.orders.toLocaleString('th-TH')} ออเดอร์`

/** What the shop earned and what sells best. Only for the owner. */
export default function SalesPage() {
  const [period, setPeriod] = useState<Period>('day')
  const [date, setDate] = useState('') // any day of the period; '' = today
  const [sales, setSales] = useState<Sales | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [allDishes, setAllDishes] = useState(false)

  useEffect(() => {
    let stopped = false
    const load = () =>
      api.ownerSales(period, date).then(
        (s) => {
          if (stopped) return // an answer for a period no longer on screen
          setSales(s)
          setError('')
          setLoading(false)
        },
        (e) => {
          if (stopped) return
          setError(errorText(e))
          setLoading(false)
        },
      )
    load()
    const t = setInterval(() => document.visibilityState === 'visible' && load(), RELOAD_MS)
    return () => {
      stopped = true
      clearInterval(t)
    }
  }, [period, date])

  function go(to: Period, day: string) {
    if (to === period && day === date) return
    setLoading(true) // the old numbers stay, faded, until the new ones are here
    setPeriod(to)
    setDate(day)
  }

  const best = sales?.dishes[0]?.qty ?? 0
  return (
    <div className="settings">
      <div className="periods">
        <div className="segments" role="group" aria-label="ช่วงเวลา">
          {PERIODS.map(([key, label]) => (
            <button key={key} aria-pressed={period === key} onClick={() => go(key, date)}>
              {label}
            </button>
          ))}
        </div>
        {sales && (
          <div className="period-step">
            <button className="round" aria-label={PERIODS.find(([k]) => k === period)![2]} disabled={loading} onClick={() => go(period, nextDay(sales.from, -1))}>
              ‹
            </button>
            <strong aria-live="polite">{title(sales)}</strong>
            <button className="round" aria-label="ถัดไป" disabled={loading || sales.to >= sales.today} onClick={() => go(period, nextDay(sales.to, 1))}>
              ›
            </button>
          </div>
        )}
      </div>
      {error && (
        <p className="notice bad" role="alert">
          {error}
        </p>
      )}
      {!sales && !error && <p className="empty">กำลังรวมยอด…</p>}
      {sales && (
        <>
          <section className={loading ? 'fading' : ''}>
            <h2>รายรับ</h2>
            <p className="earned">{baht(sales.satang)}</p>
            <p className="soft">
              {count(sales)}
              {sales.orders > 0 && ` เฉลี่ยออเดอร์ละ ${baht(Math.round(sales.satang / sales.orders / 100) * 100)}`}
            </p>
            <dl className="split-money">
              <div>
                <dt>เงินสด</dt>
                <dd>{baht(sales.cash_satang)}</dd>
              </div>
              <div>
                <dt>PromptPay</dt>
                <dd>{baht(sales.promptpay_satang)}</dd>
              </div>
              <div>
                <dt>{PERIODS.find(([k]) => k === sales.period)![2]}</dt>
                <dd>{baht(sales.previous.satang)}</dd>
              </div>
            </dl>
            {sales.waiting.orders > 0 && (
              <p className="soft">
                ยังไม่นับเงินสด {baht(sales.waiting.satang)} จาก {sales.waiting.orders} คิวที่ยังไม่ได้กด “ลูกค้ารับแล้ว”
              </p>
            )}
          </section>

          {sales.orders > 0 && (
            <section className={loading ? 'fading' : ''}>
              <h2>{sales.period === 'day' ? 'รายรับตามเวลาที่สั่ง' : 'รายรับแต่ละวัน'}</h2>
              <Bars key={`${sales.period}${sales.from}`} sales={sales} onDay={(d) => go('day', d)} />
            </section>
          )}

          <section className={loading ? 'fading' : ''}>
            <h2>เมนูขายดี</h2>
            {sales.dishes.length === 0 ? (
              <p className="empty">ยังไม่มียอดขายในช่วงนี้</p>
            ) : (
              <ol className="best">
                {sales.dishes.slice(0, allDishes ? undefined : DISHES_FIRST).map((d) => (
                  <li key={d.menu_item_id}>
                    <span className="best-name">{d.name}</span>
                    <b>{d.qty.toLocaleString('th-TH')} ที่</b>
                    <span className="best-money">{baht(d.satang)}</span>
                    <span className="best-bar" style={{ width: `${(d.qty / best) * 100}%` }} />
                  </li>
                ))}
              </ol>
            )}
            {sales.dishes.length > DISHES_FIRST && (
              <button className="text" onClick={() => setAllDishes(!allDishes)}>
                {allDishes ? 'แสดงเฉพาะ 10 อันดับแรก' : `ดูทั้งหมด ${sales.dishes.length} เมนู`}
              </button>
            )}
          </section>
        </>
      )}
    </div>
  )
}

/** One bar per hour or day. Pointing at one, tapping it or moving to it with the keyboard reads it out above. */
function Bars({ sales, onDay }: { sales: Sales; onDay: (date: string) => void }) {
  const { slots, period } = sales
  const top = slots.reduce((a, b) => (b.satang > a.satang ? b : a))
  const [picked, setPicked] = useState(top.slot)
  const now = slots.find((s) => s.slot === picked) ?? top

  const long = (slot: string) =>
    period === 'day' ? `${slot.padStart(2, '0')}:00–${slot.padStart(2, '0')}:59` : show(slot, { weekday: 'long', day: 'numeric', month: 'short' })
  const short = (slot: string, i: number) => {
    if (period === 'week') return show(slot, { weekday: 'short' })
    if (period === 'month') return i === 0 || (i + 1) % 5 === 0 ? String(i + 1) : ''
    return slots.length <= 12 || i % 2 === 0 ? slot : ''
  }
  return (
    <>
      <div className="readout">
        <p aria-live="polite">
          <strong>{baht(now.satang)}</strong>
          <span className="soft">
            {long(now.slot)}, {count(now)}
          </span>
        </p>
        {period !== 'day' && now.orders > 0 && (
          <button className="quiet" onClick={() => onDay(now.slot)}>
            ดูวันนั้น
          </button>
        )}
      </div>
      <div className="bars">
        {slots.map((s, i) => (
          <button
            key={s.slot}
            aria-pressed={s.slot === now.slot}
            aria-label={`${long(s.slot)} ${baht(s.satang)} ${count(s)}`}
            onPointerEnter={(e) => e.pointerType === 'mouse' && setPicked(s.slot)}
            onFocus={() => setPicked(s.slot)}
            onClick={() => setPicked(s.slot)}
          >
            <span className="bar-track">
              <span className="bar-fill" style={{ height: `${(s.satang / top.satang) * 100}%` }} />
            </span>
            <span className="bar-label">{short(s.slot, i)}</span>
          </button>
        ))}
      </div>
    </>
  )
}
