import type { ReactNode } from 'react'
import { hoursText, minuteToClock, type ShopStatus } from './api'
import { Stool } from './art'

const minuteOfDay = (d: Date) => d.getHours() * 60 + d.getMinutes()

/** "พรุ่งนี้ 10:00 น.", for a shop that is outside its hours. */
const nextOpening = (s: ShopStatus) =>
  `${minuteOfDay(new Date()) < s.open_minute ? 'วันนี้' : 'พรุ่งนี้'} ${minuteToClock(s.open_minute)} น.`

/**
 * The top of the customer page while the shop takes no orders. The red stool
 * says which kind: put up on the table, the shop is closed for the day; still
 * standing, the kitchen is only taking a break.
 */
export function ClosedSign({ name, shop, action }: { name: string; shop: ShopStatus; action: ReactNode }) {
  const paused = !shop.accepting_orders
  return (
    <header className="closed">
      <div className="closed-name">
        <h1>{name}</h1>
        {action}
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
      <svg className="closed-art" viewBox="0 0 220 220" aria-hidden="true">
        <circle className="moon" cx="110" cy="110" r="100" />
        <Stool up={!paused} />
      </svg>
    </header>
  )
}
