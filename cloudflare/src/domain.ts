// The shop's rules: statuses, opening hours, cart and menu checks. No database or HTTP here.

export type Status =
  | 'PENDING_PAYMENT' | 'CONFIRMED' | 'PREPARING' | 'READY' | 'PICKED_UP' | 'CANCELLED' | 'EXPIRED'
export type PaymentMethod = 'cash' | 'promptpay'
export type ActorKind = 'customer' | 'shop' | 'system'
export interface Actor {
  kind: ActorKind
  userId?: string // set when kind is 'customer'
}

/** A refusal the caller should see. Anything else that is thrown becomes a plain 500. */
export class DomainError extends Error {
  readonly status: number
  readonly code: string
  constructor(status: number, code: string, message: string) {
    super(message)
    this.status = status
    this.code = code
  }
}
export const invalid = (msg: string) => new DomainError(400, 'invalid', msg)
export const soldOut = (dish: string) => new DomainError(409, 'sold_out', `${dish} หมดแล้ว`)
export const priceChanged = () =>
  new DomainError(409, 'price_changed', 'ราคาเมนูเพิ่งเปลี่ยน กรุณาดูยอดใหม่แล้วกดยืนยันอีกครั้ง')
export const paused = () => new DomainError(409, 'closed', 'ร้านหยุดรับออเดอร์ชั่วคราว')
export const outOfHours = (s: Settings) =>
  new DomainError(409, 'closed', `ร้านปิดแล้ว เปิดรับออเดอร์ ${clockText(s.open_minute)}–${clockText(s.close_minute)} น.`)
export const tooManyUnpaid = () =>
  new DomainError(409, 'too_many_unpaid', 'คุณมีออเดอร์ที่รอชำระเงินอยู่แล้ว กรุณาชำระหรือยกเลิกก่อนสั่งใหม่')
export const tooManyWaiting = () =>
  new DomainError(409, 'too_many_waiting', `คุณมี ${MAX_WAITING} คิวที่ร้านยังไม่กดรับ รอร้านกดรับก่อนแล้วค่อยสั่งเพิ่ม`)
export const claimed = () =>
  new DomainError(409, 'claimed', 'แจ้งร้านว่าโอนแล้ว จึงยกเลิกเองไม่ได้ ทักร้านในแชทเพื่อยกเลิกและขอเงินคืน')
export const tooLateToClaim = () =>
  new DomainError(409, 'too_late', 'คิวนี้จบไปแล้ว ถ้าโอนเงินแล้ว ส่งสลิปในแชทร้าน ร้านเปิดคิวนี้ต่อให้ได้')
export const restoring = () => new DomainError(409, 'restoring', 'กำลังกู้คืนข้อมูล ร้านจะเปิดได้เมื่อกู้เสร็จ')
export const notEmpty = () => new DomainError(409, 'not_empty', 'ร้านนี้มีข้อมูลอยู่แล้ว')
export const notFound = () => new DomainError(404, 'not_found', 'ไม่พบรายการ')
export const invalidTransition = () =>
  new DomainError(409, 'invalid_transition', 'เปลี่ยนสถานะนี้ไม่ได้แล้ว (อาจมีคนเปลี่ยนไปก่อน)')

// ---- status ----

export const ACTIVE: Status[] = ['PENDING_PAYMENT', 'CONFIRMED', 'PREPARING', 'READY']

const TRANSITIONS: Record<Status, Status[]> = {
  PENDING_PAYMENT: ['PREPARING', 'CANCELLED', 'EXPIRED'], // the shop saw the money
  CONFIRMED: ['PREPARING', 'CANCELLED'],
  PREPARING: ['READY', 'CANCELLED'],
  READY: ['PICKED_UP', 'PREPARING'], // back: "done" was tapped by mistake
  PICKED_UP: [],
  CANCELLED: [],
  EXPIRED: ['PREPARING'], // the money was there after all
}
export const isStatus = (s: string): s is Status => Object.hasOwn(TRANSITIONS, s)
export const canTransition = (from: Status, to: Status) => TRANSITIONS[from].includes(to)

/** Entering one of these gives the reserved dishes and kitchen time back. */
export const releasesStock = (s: Status) => s === 'CANCELLED' || s === 'EXPIRED'

/** Customers can cancel until the shop accepts. After that the food is being made, or paid for. */
export const customerMayCancel = (from: Status) => from === 'PENDING_PAYMENT' || from === 'CONFIRMED'

/**
 * How long "your food is ready" waits before it goes out. The shop can take
 * the tap back until then, so a slip of the finger does not call a customer in.
 */
export const READY_DELAY_MS = 8_000

export interface Dish {
  name: string
  qty: number
  options: string[]
}
const DISHES_SHOWN = 10 // LINE refuses a text over 5,000 characters
/** "• กะเพรา x2 (ไม่เผ็ด)", one line per dish. */
function dishList(dishes: Dish[]): string {
  const lines = dishes.slice(0, DISHES_SHOWN).map((d) => {
    const text = `• ${d.name} x${d.qty}${d.options.length > 0 ? ` (${d.options.join(', ')})` : ''}`
    return chars(text) > 120 ? `${[...text].slice(0, 119).join('')}…` : text
  })
  if (dishes.length > lines.length) lines.push(`และอีก ${dishes.length - lines.length} รายการ`)
  return lines.join('\n')
}

/**
 * The LINE message for a customer whose order moves to `to`, or '' for none. Each one uses the monthly quota,
 * so "we got your money" is only on the page: its status changes to cooking.
 */
export function notificationFor(
  o: { order_no: string; status: Status; total_satang: number; payment_method: PaymentMethod; claimed_at?: number | null; items: Dish[] },
  to: Status, actor: ActorKind,
): string {
  const dishes = `\n\n${dishList(o.items)}`
  if (to === 'READY') {
    const pay = o.payment_method === 'cash' ? `\n\nจ่ายที่ร้าน ${o.total_satang / 100} บาท` : ''
    return `อาหารเสร็จแล้วครับ 🍽️\nคิว #${o.order_no} มารับที่ร้านได้เลย${dishes}${pay}`
  }
  if (to === 'EXPIRED') return `คิว #${o.order_no} หมดเวลาชำระเงินและถูกยกเลิกแล้วครับ ถ้าโอนไปแล้ว ส่งสลิปในแชทนี้ ร้านเปิดคิวต่อให้ได้${dishes}`
  // They were told it had expired, so the page alone is not enough here.
  if (to === 'PREPARING' && o.status === 'EXPIRED') return `ร้านเห็นเงินของคิว #${o.order_no} แล้วครับ กำลังทำให้เลย${dishes}`
  if (to === 'CANCELLED' && actor === 'shop') {
    const refund = o.claimed_at ? '\nถ้าโอนเงินไปแล้ว ส่งสลิปในแชทนี้เพื่อขอเงินคืนครับ' : ''
    return `ขออภัย ร้านยกเลิกคิว #${o.order_no} แล้วครับ${refund}${dishes}`
  }
  return ''
}
/** The shop looked and found no transfer, though the customer said there was one. */
export const moneyNotFound = (orderNo: string, minutes: number) =>
  `ร้านยังไม่เห็นเงินของคิว #${orderNo} ครับ\nถ้าโอนแล้ว ส่งสลิปในแชทนี้ แล้วกด "โอนแล้ว" ในหน้าออเดอร์อีกครั้งภายใน ${minutes} นาที`

// ---- time ----

// The shop is in Thailand: UTC+7 all year, no daylight saving. Times are kept
// as milliseconds since 1970; only "today" and the clock need the offset.
const OFFSET_MS = 7 * 3_600_000
const DAY_MS = 86_400_000
export const MINUTE = 60_000

/**
 * The day an order counts towards, "2026-12-14". It turns over at 5 in the
 * morning, so queue numbers do not restart while a night shop is still open.
 */
export const dateOf = (ms: number) => new Date(ms + OFFSET_MS - 5 * 3_600_000).toISOString().slice(0, 10)
/** The hour of the day in the shop's time zone, as SQL: 0-23. */
export const hourSql = (column: string) => `(${column} + ${OFFSET_MS}) / 3600000 % 24`
/** "12:15" in the shop's time zone. */
export const clockOf = (ms: number) => new Date(ms + OFFSET_MS).toISOString().slice(11, 16)
/** 600 -> "10:00" */
const clockText = (m: number) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`

// ---- sales periods ----

export const PERIODS = ['day', 'week', 'month'] as const
export type Period = (typeof PERIODS)[number]
export interface Range {
  from: string // shop days, both included
  to: string
}
const DATE = /^\d{4}-\d{2}-\d{2}$/
export const addDays = (date: string, n: number) =>
  new Date(Date.parse(date) + n * DAY_MS).toISOString().slice(0, 10)

/** The day, week (from Monday) or calendar month that a day is in. */
export function periodOf(period: Period, date: string): Range {
  if (!DATE.test(date) || Number.isNaN(Date.parse(date)) || addDays(date, 0) !== date) throw invalid('วันที่ไม่ถูกต้อง')
  const d = new Date(date)
  if (period === 'week') {
    const from = addDays(date, -((d.getUTCDay() + 6) % 7))
    return { from, to: addDays(from, 6) }
  }
  if (period === 'month') {
    const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0))
    return { from: `${date.slice(0, 8)}01`, to: last.toISOString().slice(0, 10) }
  }
  return { from: date, to: date }
}

export interface Settings {
  accepting_orders: boolean // the shop's own switch
  open_minute: number // minutes after midnight; 600 = 10:00
  close_minute: number // earlier than open_minute: closes after midnight; the same: never closes
}
export function withinHours(s: Settings, now: number): boolean {
  const m = Math.floor(((now + OFFSET_MS) % DAY_MS) / MINUTE)
  if (s.open_minute === s.close_minute) return true
  return s.open_minute < s.close_minute
    ? m >= s.open_minute && m < s.close_minute
    : m >= s.open_minute || m < s.close_minute
}

// ---- cart ----

export const MAX_LINES = 30
export const MAX_QTY = 20
export const MAX_NOTE = 200
// Each order holds dishes, so one customer cannot use up the day's food before anyone in the shop looks.
export const MAX_UNPAID = 2 // PromptPay orders waiting for the transfer
export const MAX_WAITING = 3 // orders the shop has not accepted yet

export interface CartLine {
  menu_item_id: number
  qty: number
  options: string[]
}

const chars = (s: string) => [...s].length // Thai text counts per code point, like the old server
const squeeze = (s: string) => s.trim().split(/\s+/).join(' ')

/** A LINE name for the kitchen screen: one short line, without characters that hide or reorder text. */
export const customerName = (name: string) =>
  [...squeeze(name.replace(/[\p{Cc}\u200b\u200e\u200f\u202a-\u202e\u2060-\u2069\ufeff]/gu, ' '))].slice(0, 40).join('')

export function checkCart(lines: CartLine[], note: string) {
  if (lines.length === 0) throw invalid('ตะกร้าว่าง')
  if (lines.length > MAX_LINES) throw invalid(`สั่งได้ไม่เกิน ${MAX_LINES} รายการต่อออเดอร์`)
  if (lines.some((l) => l.qty < 1 || l.qty > MAX_QTY)) throw invalid(`จำนวนต่อรายการต้องอยู่ระหว่าง 1-${MAX_QTY}`)
  if (chars(note) > MAX_NOTE) throw invalid(`หมายเหตุยาวได้ไม่เกิน ${MAX_NOTE} ตัวอักษร`)
}

export function checkOptions(chosen: string[], allowed: string[], dish: string): string[] {
  const bad = chosen.find((o) => !allowed.includes(o))
  if (bad !== undefined) throw invalid(`ตัวเลือก "${bad}" ไม่มีใน ${dish}`)
  return [...new Set(chosen)]
}

// ---- menu ----

export interface MenuInput {
  name: string
  price_satang: number
  options: string[]
  daily_limit: number | null
}

export function normalizeMenu(input: MenuInput): MenuInput {
  const name = squeeze(input.name)
  if (!name) throw invalid('กรุณาใส่ชื่อเมนู')
  if (chars(name) > 60) throw invalid('ชื่อเมนูยาวได้ไม่เกิน 60 ตัวอักษร')
  if (input.price_satang <= 0 || input.price_satang > 10_000_00) throw invalid('ราคาต้องมากกว่า 0 และไม่เกิน 10000 บาท')
  const limit = input.daily_limit
  if (limit !== null && (limit < 1 || limit > 9999)) throw invalid('จำนวนต่อวันต้องอยู่ระหว่าง 1-9999')
  const options = [...new Set(input.options.map(squeeze).filter(Boolean))]
  if (options.some((o) => chars(o) > 40)) throw invalid('ตัวเลือกยาวได้ไม่เกิน 40 ตัวอักษร')
  if (options.length > 12) throw invalid('ใส่ตัวเลือกได้ไม่เกิน 12 อย่าง')
  return { name, price_satang: input.price_satang, options, daily_limit: limit }
}

/** Photos arrive already made small by the owner's page; this only keeps out what is not one. */
export const MAX_PHOTO_BYTES = 400 * 1024
export function checkPhoto(data: Uint8Array) {
  if (data[0] !== 0xff || data[1] !== 0xd8 || data[2] !== 0xff) throw invalid('รูปต้องเป็นไฟล์ JPEG')
}

// ---- owner alert ----

/** One message for all missed orders, because each push counts against the LINE quota. */
export function unseenAlert(missed: { order_no: string; created_at: number; claimed_at?: number | null }[]): string {
  const shown = missed.slice(0, 10).map((o) =>
    o.claimed_at ? `#${o.order_no} ลูกค้าแจ้งโอนเมื่อ ${clockOf(o.claimed_at)} น.` : `#${o.order_no} สั่งเมื่อ ${clockOf(o.created_at)} น.`)
  if (missed.length > shown.length) shown.push(`และอีก ${missed.length - shown.length} ออเดอร์`)
  return [
    `⚠️ มี ${missed.length} ออเดอร์ที่ยังไม่มีใครกดรับ`,
    ...shown,
    'กรุณาเช็คว่าจอครัวเปิดอยู่และมีคนดู',
  ].join('\n')
}
