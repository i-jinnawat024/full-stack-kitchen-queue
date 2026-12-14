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
  prep_load: number // kitchen effort per portion; 0 for drinks
  daily_limit: number | null
  sold_today: number
  remaining: number | null
  options: string[]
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
  status: Status
  total_satang: number
  note: string
  pickup_at: string
  payment_method: PaymentMethod
  pay_by?: string // PromptPay orders waiting for the transfer: expires at this time
  paid_at?: string
  pay_qr?: string // PromptPay QR text, only on the customer's own waiting orders
  items: OrderItem[]
  created_at: string
  updated_at: string
}

export interface CustomerSlot {
  start: string
  remaining: number
  available: boolean
}

export interface ShopSlot extends CustomerSlot {
  load: number
  capacity: number
}

export interface ShopSettings {
  accepting_orders: boolean
  slot_capacity: number
  open_minute: number
  close_minute: number
  min_lead_minutes: number
}

export interface CartLine {
  menu_item_id: number
  qty: number
  options: string[]
}

/** A cart suggested from the customer's chat message. Nothing is reserved. */
export interface Draft {
  id: string
  lines: CartLine[]
  note: string
  pickup_hint: string // "HH:MM" or ""
  expires_at: string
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

type HeaderSource = () => Promise<Record<string, string>>
let authHeaders: HeaderSource = async () => ({})

/** Set once at startup: LIFF bearer token, or X-Dev-User in dev mode. */
export function setAuthHeaders(fn: HeaderSource) {
  authHeaders = fn
}

async function request<T>(
  method: string,
  path: string,
  body?: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<T> {
  const res = await fetch(path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(await authHeaders()),
      ...extraHeaders,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    credentials: 'same-origin',
  })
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
  return res.json() as Promise<T>
}

export const api = {
  menu: () => request<{ items: MenuItem[] }>('GET', '/api/menu'),
  slots: () =>
    request<{
      accepting_orders: boolean
      open_minute: number
      close_minute: number
      slots: CustomerSlot[]
      payment_methods: PaymentMethod[]
      pay_within_secs: number
    }>('GET', '/api/slots'),
  createOrder: (
    items: CartLine[],
    note: string,
    pickupAt: string,
    payment: PaymentMethod,
    idempotencyKey: string,
  ) =>
    request<Order>(
      'POST',
      '/api/orders',
      { items, note, pickup_at: pickupAt, payment_method: payment },
      { 'Idempotency-Key': idempotencyKey },
    ),
  draft: (id: string) => request<Draft>('GET', `/api/drafts/${encodeURIComponent(id)}`),
  /** Dev only: type what a customer would send in LINE and read the bot's reply. */
  devChat: (text: string) => request<{ reply: string }>('POST', '/api/dev/chat', { text }),
  myOrders: () => request<{ orders: Order[] }>('GET', '/api/orders/mine'),
  cancelOrder: (id: string) => request<Order>('POST', `/api/orders/${id}/cancel`),

  shopLogin: (pin: string) => request<void>('POST', '/api/shop/login', { pin }),
  shopOrders: () => request<{ orders: Order[] }>('GET', '/api/shop/orders'),
  shopSetStatus: (id: string, status: Status) =>
    request<Order>('PATCH', `/api/shop/orders/${id}`, { status }),
  shopSettings: () => request<{ settings: ShopSettings; slots: ShopSlot[] }>('GET', '/api/shop/settings'),
  shopUpdateSettings: (patch: { accepting_orders?: boolean; slot_capacity?: number }) =>
    request<ShopSettings>('PATCH', '/api/shop/settings', patch),
  shopMenu: () => request<{ items: MenuItem[] }>('GET', '/api/shop/menu'),
  shopSetAvailable: (id: number, isAvailable: boolean) =>
    request<MenuItem>('PATCH', `/api/shop/menu/${id}`, { is_available: isAvailable }),
}

export const baht = (satang: number) =>
  (satang / 100).toLocaleString('th-TH', { maximumFractionDigits: 2 }) + ' ฿'

export const statusLabel: Record<Status, string> = {
  PENDING_PAYMENT: 'รอชำระเงิน',
  CONFIRMED: 'รับออเดอร์แล้ว',
  PREPARING: 'กำลังทำ',
  READY: 'พร้อมรับ',
  PICKED_UP: 'รับแล้ว',
  CANCELLED: 'ยกเลิก',
  EXPIRED: 'หมดเวลา',
}

/** "12:15" in the viewer's time zone. The shop and its customers share one. */
export const clock = (iso: string) =>
  new Date(iso).toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit', hour12: false })

/** 600 -> "10:00" */
export const minuteToClock = (m: number) =>
  `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`

export const timeOf = (iso: string) =>
  new Date(iso).toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit' })
