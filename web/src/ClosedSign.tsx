import { hoursText, minuteToClock, type ShopStatus } from './api'

const minuteOfDay = (d: Date) => d.getHours() * 60 + d.getMinutes()

/** "พรุ่งนี้ 10:00 น.", for a shop that is outside its hours. */
const nextOpening = (s: ShopStatus) =>
  `${minuteOfDay(new Date()) < s.open_minute ? 'วันนี้' : 'พรุ่งนี้'} ${minuteToClock(s.open_minute)} น.`

/**
 * The top of the customer page while the shop takes no orders. The red stool
 * says which kind: put up on the table, the shop is closed for the day; still
 * standing, the kitchen is only taking a break.
 */
export function ClosedSign({ name, shop, tag }: { name: string; shop: ShopStatus; tag?: string }) {
  const paused = !shop.accepting_orders
  return (
    <header className="closed">
      <div className="closed-name">
        <h1>{name}</h1>
        {tag && <span className="tag">{tag}</span>}
      </div>
      <p className="closed-state">{paused ? 'พักรับออเดอร์' : 'ร้านปิดแล้ว'}</p>
      {paused ? (
        <p>
          กลับมาดูใหม่อีกสักครู่
          <br />
          เวลาร้าน {hoursText(shop)}
        </p>
      ) : (
        <p>
          เปิด{nextOpening(shop)}
          <br />
          ถึง {minuteToClock(shop.close_minute)} น.
        </p>
      )}
      <Stool up={!paused} />
    </header>
  )
}

/** The plastic stool of every street kitchen, drawn standing. CSS turns it over. */
function Stool({ up }: { up: boolean }) {
  return (
    <svg className="closed-art" viewBox="0 0 220 220" aria-hidden="true">
      <circle className="moon" cx="110" cy="110" r="100" />
      <g className={up ? 'stool up' : 'stool'}>
        <path className="far" d="M62 84h96l12 122h-16l-11-94H77l-11 94H50z" />
        <path className="rung" d="M48 158h124v13H48z" />
        <path className="near" d="M50 74h120l24 146h-23l-15-92q-2-14-16-14H80q-14 0-16 14l-15 92H26z" />
        <path className="slots" d="M90 93v9M110 93v9M130 93v9" />
        <rect className="seat" x="40" y="60" width="140" height="22" rx="9" />
      </g>
    </svg>
  )
}
