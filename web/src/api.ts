export const SHOP_NAME = (import.meta.env.VITE_SHOP_NAME as string | undefined) || 'ร้านของเรา'

export type Status =
  | 'PENDING_PAYMENT'
  | 'CONFIRMED'
  | 'PREPARING'
  | 'READY'
  | 'PICKED_UP'
  | 'CANCELLED'
  | 'EXPIRED'

export interface MenuItem {
  id: number
  name: string
  price_satang: number
  is_available: boolean
  daily_limit: number | null
  sold_today: number
  remaining: number | null
  options: string[]
  photo: string | null // see photoUrl
  deleted?: boolean // removed by the owner; only the shop's list has these
}

/** What the owner fills in for a dish. */
export interface MenuInput {
  name: string
  price_satang: number
  options: string[]
  daily_limit: number | null
}

export interface OrderItem {
  menu_item_id: number
  name: string
  price_satang: number
  qty: number
  options: string[]
}

export type PaymentMethod = 'cash' | 'promptpay'

export interface Order {
  id: string
  order_no: string
  customer_name: string // in LINE; '' when not known
  status: Status
  total_satang: number
  note: string
  payment_method: PaymentMethod
  pay_by?: string // PromptPay orders waiting for the transfer: expires at this time
  paid_at?: string
  claimed_at?: string // the customer says the transfer is made; the shop has to look
  denied_at?: string // the shop looked and found no money
  pickup_at?: string // the time the customer chose; missing = as soon as possible
  seen_at?: string // when the shop acknowledged the order; missing = nobody has yet
  pay_qr?: string // PromptPay QR text, only on the customer's own waiting orders
  idempotency_key?: string // customer only: the key of the cart it came from
  ahead?: number // customer only: orders in front of this one
  ready_notice?: 'PENDING' | 'SENT' | 'FAILED' | null // shop only: the LINE message that the food is ready
  items: OrderItem[]
  created_at: string
  updated_at: string
}

export interface ShopStatus {
  open: boolean // taking orders right now: switched on and inside opening hours
  queue: number // orders the kitchen still has to finish
  accepting_orders: boolean // the shop's own switch
  open_minute: number
  close_minute: number // the same as open_minute: never closes
  pickup_on: boolean // customers may choose when to collect
  pickup_lead: number // minutes the kitchen needs before a pickup
  pickup_until?: string // the latest pickup time right now; missing = none can be chosen
}

/** What the shop's own screens get. */
export type ShopSettings = ShopStatus & { is_owner: boolean; backup_at?: string; promptpay_id?: string } // the last two: only for the owner
export type AccessChange = { promptpay_id?: string; new_shop_pin?: string; new_owner_pin?: string }

export type Period = 'day' | 'week' | 'month'
export interface Tally {
  orders: number
  satang: number
}
/** Money the shop has: cash orders handed over and transfers it has seen, without cancelled ones. */
export interface Sales extends Tally {
  period: Period
  from: string // shop days "2026-12-14", both included
  to: string
  today: string
  cash_satang: number
  promptpay_satang: number
  waiting: Tally // cash orders not handed over yet, not counted
  previous: Tally & { from: string; to: string }
  slots: (Tally & { slot: string })[] // hours of a day ("9"), otherwise days
  dishes: { menu_item_id: number; name: string; qty: number; satang: number }[] // best seller first
}

export interface CartLine {
  menu_item_id: number
  qty: number
  options: string[]
}

export class ApiError extends Error {
  status: number
  code: string
  constructor(status: number, code: string, message: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

// Without an answer by now there will be none. Longer than the server's own wait for LINE.
const TIMEOUT_MS = 20_000

type HeaderSource = () => Promise<Record<string, string>>
let authHeaders: HeaderSource = async () => ({})
let loginRefused = async () => {}

/**
 * Set once at startup: LIFF bearer token, or X-Dev-User in dev mode. `refused`
 * runs when the server does not accept them, before the request fails.
 */
export function setAuthHeaders(fn: HeaderSource, refused = async () => {}) {
  authHeaders = fn
  loginRefused = refused
}

async function request<T>(
  method: string,
  path: string,
  body?: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<T> {
  const headers = { 'Content-Type': body instanceof Blob ? body.type : 'application/json', ...(await authHeaders()), ...extraHeaders }
  const giveUp = new AbortController()
  const timer = setTimeout(() => giveUp.abort(new Error('ไม่ได้รับคำตอบจากร้าน ตรวจอินเทอร์เน็ตแล้วลองใหม่')), TIMEOUT_MS)
  try {
    const res = await fetch(path, {
      method,
      headers,
      body: body === undefined || body instanceof Blob ? body : JSON.stringify(body),
      credentials: 'same-origin',
      signal: giveUp.signal,
    })
    if (res.status === 401) await loginRefused()
    return await answer<T>(res)
  } finally {
    clearTimeout(timer)
  }
}

async function answer<T>(res: Response): Promise<T> {
  if (!res.ok) {
    let code = 'error'
    let message = `เกิดข้อผิดพลาด (${res.status})`
    try {
      const j = await res.json()
      code = j.error.code
      message = j.error.message
    } catch {
      // not JSON; keep the generic message
    }
    throw new ApiError(res.status, code, message)
  }
  if (res.status === 204) return undefined as T
  return (await res.json()) as T
}

export const api = {
  menu: () => request<{ items: MenuItem[] }>('GET', '/api/menu'),
  status: () => request<ShopStatus & { payment_methods: PaymentMethod[]; pay_within_secs: number }>('GET', '/api/status'),
  createOrder: (
    items: CartLine[],
    note: string,
    payment: PaymentMethod,
    expectedTotal: number, // what the confirm button said; refused if a price has changed since
    idempotencyKey: string,
    pickupAt?: string,
  ) =>
    request<Order>(
      'POST',
      '/api/orders',
      { items, note, payment_method: payment, expected_total_satang: expectedTotal, pickup_at: pickupAt },
      { 'Idempotency-Key': idempotencyKey },
    ),
  /** Orders that are over, newest first. `before` is the last one already shown. */
  myHistory: (before?: string) =>
    request<{ orders: Order[]; more: boolean }>('GET', `/api/orders/history${before ? `?before=${before}` : ''}`),
  myOrders: () => request<{ orders: Order[] }>('GET', '/api/orders/mine'),
  claimPaid: (id: string) => request<Order>('POST', `/api/orders/${id}/paid`),
  cancelOrder: (id: string) => request<Order>('POST', `/api/orders/${id}/cancel`),

  shopLogin: (pin: string) => request<void>('POST', '/api/shop/login', { pin }), // the PIN decides: staff or owner
  shopLogout: () => request<void>('DELETE', '/api/shop/login'),
  shopOrders: () => request<{ orders: Order[] }>('GET', '/api/shop/orders'),
  shopSetStatus: (id: string, status: Status) =>
    request<Order>('PATCH', `/api/shop/orders/${id}`, { status }),
  shopNotPaid: (id: string) => request<Order>('POST', `/api/shop/orders/${id}/not-paid`),
  shopExpired: () => request<{ orders: Order[] }>('GET', '/api/shop/orders/expired'),
  shopMarkSeen: (id: string) => request<Order>('POST', `/api/shop/orders/${id}/seen`),
  shopSettings: () => request<ShopSettings>('GET', '/api/shop/settings'),
  shopUpdateSettings: (patch: Partial<Pick<ShopStatus, 'accepting_orders' | 'open_minute' | 'close_minute' | 'pickup_on' | 'pickup_lead'>>) =>
    request<ShopSettings>('PATCH', '/api/shop/settings', patch),
  shopMenu: () => request<{ items: MenuItem[]; is_owner: boolean }>('GET', '/api/shop/menu'),
  shopSetAvailable: (id: number, isAvailable: boolean) =>
    request<MenuItem>('PATCH', `/api/shop/menu/${id}`, { is_available: isAvailable }),

  shopPushKey: () => request<{ public_key: string }>('GET', '/api/shop/push'),
  shopPushRenew: (endpoint: string) => request<{ device: 'known' | 'unknown' | 'gone' }>('POST', '/api/shop/push/renew', { endpoint }),
  shopPushAdd: (device: { endpoint: string; p256dh: string; auth: string; only_if_room: boolean }) => request<void>('PUT', '/api/shop/push', device),
  shopPushRemove: (endpoint: string) => request<void>('DELETE', '/api/shop/push', { endpoint }),
  shopPushTest: (endpoint: string) => request<void>('POST', '/api/shop/push/test', { endpoint }),

  // Only for who logged in with the owner's PIN.
  /** Needs that PIN once more. A new PIN logs out every device but this one. */
  ownerChangeAccess: (ownerPin: string, change: AccessChange) =>
    request<ShopSettings>('PATCH', '/api/shop/access', { owner_pin: ownerPin, ...change }),
  ownerSales: (period: Period, date: string) =>
    request<Sales>('GET', `/api/shop/sales?period=${period}${date && `&date=${date}`}`),
  ownerCreateMenu: (input: MenuInput) => request<MenuItem>('POST', '/api/shop/menu', input),
  ownerUpdateMenu: (id: number, input: MenuInput) => request<MenuItem>('PUT', `/api/shop/menu/${id}`, input),
  ownerDeleteMenu: (id: number) => request<MenuItem>('DELETE', `/api/shop/menu/${id}`),
  ownerRestoreMenu: (id: number) => request<MenuItem>('POST', `/api/shop/menu/${id}/restore`),
  ownerSetPhoto: (id: number, photo: Blob | null) =>
    request<MenuItem>(photo ? 'PUT' : 'DELETE', `/api/shop/menu/${id}/photo`, photo ?? undefined),
  ownerReorderMenu: (ids: number[]) => request<void>('PUT', '/api/shop/menu-order', { ids }),
}

export const photoUrl = (photo: string) => `/api/photos/${photo}`

export const baht = (satang: number) =>
  (satang / 100).toLocaleString('th-TH', { minimumFractionDigits: satang % 100 ? 2 : 0 }) + ' ฿'

/** "12:15" in the viewer's time zone. The shop and its customers share one. */
export const clock = (iso: string) =>
  new Date(iso).toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit', hour12: false })

/** The shop day a moment belongs to, as on the server: it turns over at 5 in the morning. */
const shopDay = (ms: number) => new Date(ms - 5 * 3_600_000).toDateString()
/** "21 ธ.ค. 18:40" for an order from an earlier shop day, whose number may be in use again today; otherwise ''. */
export const oldOrderDate = (o: Order, now: number) =>
  shopDay(Date.parse(o.created_at)) === shopDay(now)
    ? ''
    : `${new Date(o.created_at).toLocaleDateString('th-TH', { day: 'numeric', month: 'short' })} ${clock(o.created_at)}`

/** 600 -> "10:00" */
export const minuteToClock = (m: number) =>
  `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`

export const hoursText = (s: ShopStatus) =>
  s.open_minute === s.close_minute ? 'ตลอดเวลา' : `${minuteToClock(s.open_minute)}–${minuteToClock(s.close_minute)} น.`

const QUARTER = 15 * 60_000
/** The pickup times a customer can choose from now on. The server has the last word. */
export function pickupTimes(s: ShopStatus, now: number): number[] {
  const times: number[] = []
  const last = Date.parse(s.pickup_until ?? '')
  for (let t = Math.ceil((now + s.pickup_lead * 60_000) / QUARTER) * QUARTER; t <= last; t += QUARTER) times.push(t)
  return times
}
/** Whether a time chosen earlier still counts: the server leaves a few minutes for reading the bill. */
export const pickupStillFits = (s: ShopStatus, at: string, now: number) =>
  Date.parse(at) >= now + (s.pickup_lead - 4) * 60_000 && Date.parse(at) <= Date.parse(s.pickup_until ?? '')

/** How long until the clock next shows the opening time. */
export function msUntilOpening(s: ShopStatus): number {
  const now = new Date()
  const at = new Date(now)
  at.setHours(0, s.open_minute, 0, 0)
  if (at <= now) at.setDate(at.getDate() + 1)
  return at.getTime() - now.getTime()
}

export const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e))
