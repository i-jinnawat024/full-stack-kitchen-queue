// All reads and writes of the shop's SQLite database, which lives inside the
// Durable Object. SQL calls are synchronous and the object runs one piece of
// JavaScript at a time, so nothing can slip in between the statements of one
// method: 50 customers racing for the last 10 plates simply take turns.
// tx() adds "all or nothing" when a rule refuses half way through.
import { createHash, pbkdf2Sync, randomBytes } from 'node:crypto'
import { sameSecret } from './auth'
import {
  ACTIVE, addDays, canTransition, checkCart, checkNewPin, checkOptions, checkPickup, claimed, customerMayCancel, customerName, dateOf, hourSql, invalid, invalidTransition, MAX_UNPAID, MAX_WAITING, MINUTE,
  newOrderPush, noPromptPay, normalizeMenu, notEmpty, notFound, moneyNotFound, notificationFor, outOfHours, paused, periodOf, pickupUntil, priceChanged, READY_DELAY_MS, releasesStock, restoring, soldOut, startPush,
  loggedOut, tooLateToClaim, tooManyDevices, tooManyUnpaid, tooManyWaiting, unseenAlert, withinHours, wrongPin,
  type Actor, type CartLine, type MenuInput, type PaymentMethod, type Period, type Range, type Settings, type Status,
} from './domain'
import { promptPayPayload } from './promptpay'
import type { Device, PushKeys, PushMessage } from './push'
import { FORGOTTEN_MS, LOOK_BACK, readyWindow, type Finished } from './ready-time'

// Append only: each entry runs once per database, in order. Never edit one that has been deployed.
const MIGRATIONS = [
  `
  CREATE TABLE menu_items (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    name         TEXT    NOT NULL,
    price_satang INTEGER NOT NULL CHECK (price_satang >= 0),
    is_available INTEGER NOT NULL DEFAULT 1,
    daily_limit  INTEGER CHECK (daily_limit IS NULL OR daily_limit >= 0),
    options      TEXT    NOT NULL DEFAULT '[]', -- JSON array
    sort_order   INTEGER NOT NULL DEFAULT 0,
    deleted_at   INTEGER -- the row stays: old orders point at it, and it can be restored
  );
  CREATE TABLE menu_daily_sales (
    menu_item_id INTEGER NOT NULL REFERENCES menu_items (id),
    sale_date    TEXT    NOT NULL,
    sold         INTEGER NOT NULL CHECK (sold >= 0),
    PRIMARY KEY (menu_item_id, sale_date)
  ) WITHOUT ROWID;
  CREATE TABLE daily_counters (sale_date TEXT PRIMARY KEY, last_no INTEGER NOT NULL) WITHOUT ROWID;
  CREATE TABLE shop_settings (
    id               INTEGER PRIMARY KEY CHECK (id = 1),
    accepting_orders INTEGER NOT NULL DEFAULT 1,
    open_minute      INTEGER NOT NULL DEFAULT 600,
    close_minute     INTEGER NOT NULL DEFAULT 1200
  );
  INSERT INTO shop_settings (id) VALUES (1);
  CREATE TABLE orders (
    id              TEXT PRIMARY KEY,
    order_no        TEXT    NOT NULL,
    sale_date       TEXT    NOT NULL,
    line_user_id    TEXT    NOT NULL,
    status          TEXT    NOT NULL,
    total_satang    INTEGER NOT NULL,
    note            TEXT    NOT NULL,
    idempotency_key TEXT    NOT NULL,
    payment_method  TEXT    NOT NULL CHECK (payment_method IN ('cash', 'promptpay')),
    pay_by          INTEGER, -- a PromptPay order expires if still unpaid by then
    paid_at         INTEGER,
    seen_at         INTEGER, -- when the shop acknowledged it; NULL = the kitchen keeps ringing
    shop_alerted_at INTEGER, -- when the owner was messaged about it; at most once
    created_at      INTEGER NOT NULL,
    updated_at      INTEGER NOT NULL,
    UNIQUE (line_user_id, idempotency_key),
    UNIQUE (sale_date, order_no)
  );
  CREATE INDEX orders_status ON orders (status, created_at);
  CREATE INDEX orders_user ON orders (line_user_id, created_at);
  CREATE INDEX orders_unseen ON orders (created_at) WHERE seen_at IS NULL AND shop_alerted_at IS NULL;
  CREATE TABLE order_items (
    order_id     TEXT    NOT NULL REFERENCES orders (id),
    line_no      INTEGER NOT NULL,
    menu_item_id INTEGER NOT NULL REFERENCES menu_items (id),
    name         TEXT    NOT NULL, -- as it was when ordered
    price_satang INTEGER NOT NULL,
    qty          INTEGER NOT NULL CHECK (qty > 0),
    options      TEXT    NOT NULL,
    PRIMARY KEY (order_id, line_no)
  ) WITHOUT ROWID;
  -- Who moved which order to which status, and when.
  CREATE TABLE order_events (
    id INTEGER PRIMARY KEY, order_id TEXT NOT NULL REFERENCES orders (id),
    from_status TEXT, to_status TEXT NOT NULL, actor TEXT NOT NULL, at INTEGER NOT NULL
  );
  -- LINE messages to send. Written together with the change that causes them, sent by the alarm.
  CREATE TABLE notifications (
    id              TEXT PRIMARY KEY,
    order_id        TEXT,
    about           TEXT,    -- the status it tells about; NULL for an owner alert
    line_user_id    TEXT    NOT NULL,
    message         TEXT    NOT NULL,
    status          TEXT    NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'SENT', 'FAILED')),
    attempts        INTEGER NOT NULL DEFAULT 0,
    next_attempt_at INTEGER NOT NULL,
    last_error      TEXT,
    created_at      INTEGER NOT NULL
  );
  CREATE INDEX notifications_due ON notifications (next_attempt_at) WHERE status = 'PENDING';
  CREATE INDEX notifications_order ON notifications (order_id);
  -- LINE may deliver the same webhook event twice.
  CREATE TABLE webhook_events (event_id TEXT PRIMARY KEY, received_at INTEGER NOT NULL) WITHOUT ROWID;
  -- Wrong PIN guesses left per client address (see takeGuess).
  CREATE TABLE pin_fails (key TEXT PRIMARY KEY, tokens REAL NOT NULL, at INTEGER NOT NULL) WITHOUT ROWID;
  `,
  `
  -- A new photo gets a new id, so phones may keep each one forever. No photo: menu_items.photo is NULL.
  CREATE TABLE menu_photos (id TEXT PRIMARY KEY, data BLOB NOT NULL);
  ALTER TABLE menu_items ADD COLUMN photo TEXT REFERENCES menu_photos (id);
  `,
  `
  -- The customer's LINE name when they ordered. '' for older orders.
  ALTER TABLE orders ADD COLUMN customer_name TEXT NOT NULL DEFAULT '';
  `,
  `
  -- When the customer said "I have paid": from then on the order waits for the shop, not for a deadline.
  ALTER TABLE orders ADD COLUMN claimed_at INTEGER;
  -- When the shop last looked for that money and did not find it.
  ALTER TABLE orders ADD COLUMN denied_at INTEGER;
  `,
  `
  ALTER TABLE shop_settings ADD COLUMN backup_at INTEGER; -- when the owner last took a complete backup
  -- While a backup is being put back: the time that backup was made. The shop stays closed until it is done.
  ALTER TABLE shop_settings ADD COLUMN restoring INTEGER;
  `,
  `
  -- The estimate made when an order joined the kitchen's queue, to compare with ready_at. Nobody is shown it yet.
  ALTER TABLE orders ADD COLUMN queue_ahead INTEGER; -- orders in front of it at that moment
  ALTER TABLE orders ADD COLUMN ready_from INTEGER;  -- NULL: too little was known to say
  ALTER TABLE orders ADD COLUMN ready_by INTEGER;
  ALTER TABLE orders ADD COLUMN ready_at INTEGER;    -- when the kitchen finished it
  CREATE INDEX orders_ready ON orders (ready_at) WHERE ready_at IS NOT NULL;
  `,
  `
  ALTER TABLE orders ADD COLUMN pickup_at INTEGER; -- the time the customer chose; NULL = as soon as possible
  -- When the shop's devices are next notified about it: until someone reacts, and when a later pickup must be started.
  ALTER TABLE orders ADD COLUMN ring_at INTEGER;
  ALTER TABLE orders ADD COLUMN rings INTEGER NOT NULL DEFAULT 0; -- times notified that it is new
  CREATE INDEX orders_ring ON orders (ring_at) WHERE ring_at IS NOT NULL;
  -- Off at first: a kitchen board opened before this version shows no pickup times, so those are reloaded before it is switched on.
  ALTER TABLE shop_settings ADD COLUMN pickup_on INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE shop_settings ADD COLUMN pickup_lead INTEGER NOT NULL DEFAULT 20;
  -- What the owner set on the shop's page. NULL: the value it was deployed with counts.
  ALTER TABLE shop_settings ADD COLUMN promptpay_id TEXT; -- '' = switched off
  ALTER TABLE shop_settings ADD COLUMN shop_pin TEXT;     -- salted hashes
  ALTER TABLE shop_settings ADD COLUMN owner_pin TEXT;
  ALTER TABLE shop_settings ADD COLUMN owner_pin_over TEXT;  -- the deployed PIN it replaced: deploying another one takes over again
  ALTER TABLE shop_settings ADD COLUMN session_epoch TEXT NOT NULL DEFAULT ''; -- part of the login keys, new with every PIN
  ALTER TABLE shop_settings ADD COLUMN push_public TEXT;
  ALTER TABLE shop_settings ADD COLUMN push_private TEXT;
  CREATE TABLE push_devices (
    endpoint TEXT PRIMARY KEY, p256dh TEXT NOT NULL, auth TEXT NOT NULL, origin TEXT NOT NULL, added_at INTEGER NOT NULL,
    gone INTEGER NOT NULL DEFAULT 0 -- the push service says this address no longer works; kept to tell the device
  ) WITHOUT ROWID;
  -- "Time to start" on its way to a device: said once, so it is tried again until it is delivered.
  CREATE TABLE start_rings (
    endpoint TEXT NOT NULL, order_id TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL,
    PRIMARY KEY (endpoint, order_id)
  ) WITHOUT ROWID;
  `,
]

export interface OrderRow {
  id: string
  order_no: string
  line_user_id: string
  customer_name: string
  status: Status
  total_satang: number
  note: string
  idempotency_key: string
  payment_method: PaymentMethod
  pay_by: number | null
  paid_at: number | null
  claimed_at: number | null
  denied_at: number | null
  seen_at: number | null
  pickup_at: number | null // chosen by the customer; null = as soon as possible
  created_at: number
  updated_at: number
  ready_notice: 'PENDING' | 'SENT' | 'FAILED' | null // the LINE message that the food is ready
}
export interface OrderItem {
  menu_item_id: number
  name: string
  price_satang: number
  qty: number
  options: string[]
}
export type Order = OrderRow & { items: OrderItem[]; pay_qr?: string } // pay_qr: only while it waits for the transfer
export const HISTORY_PAGE = 20
const BACKUP_PAGE = 200 // orders per line of a backup
type Row = Record<string, SqlStorageValue>
/** One line of a backup file. "backup" comes first and "end" last, so a file that was cut off shows. */
type BackupLine =
  | { kind: 'backup'; version: number; at: number }
  | { kind: 'photo'; id: string; data: string } // base64
  | { kind: 'menu'; menu_items: Row[]; menu_daily_sales: Row[]; daily_counters: Row[] }
  | { kind: 'orders'; orders: { order: Row; items: Row[]; events: Row[] }[] }
  | { kind: 'end'; orders: number; settings: Settings }
export const MAX_DEVICES = 5 // each one costs a request per notification, and the free plan allows 50 at a time
/** Until the next notification about an order nobody has reacted to, or null to stop: after about 25 minutes. */
const nextRing = (rings: number) => (rings < 10 ? 30_000 : rings < 20 ? 2 * MINUTE : null)
const START_TRIES = 6
const START_AGAIN_MS = 30_000
const RINGING = `seen_at IS NULL AND status IN ('PENDING_PAYMENT', 'CONFIRMED')`
const REVIVE_MS = 24 * 3_600_000 // how long the shop can bring back an expired order
export interface Ring {
  device: Device
  message: PushMessage
  starts: string[] // orders it says to start on
}
export type MyOrder = Order & { ahead: number } // orders in front of it

export interface MenuItem {
  id: number
  name: string
  price_satang: number
  is_available: boolean
  daily_limit: number | null
  sold_today: number
  remaining: number | null // null = unlimited
  options: string[]
  sort_order: number
  photo: string | null // its id, for GET /api/photos/{id}
  deleted?: true
}

export interface CreateInput {
  userId: string
  userName?: string
  key: string // the same key again returns the first order (double tap, retry after a timeout)
  lines: CartLine[]
  note: string
  payment: PaymentMethod
  payWithinMs: number
  pickupAt?: number // when the customer wants to collect it; absent = as soon as possible
  expectedTotal?: number // satang the customer saw; refused if it differs
}

export interface Tally {
  orders: number
  satang: number
}
export interface Sales extends Range, Tally {
  period: Period
  today: string // the shop's day right now
  cash_satang: number
  promptpay_satang: number
  waiting: Tally // cash orders not handed over yet: not counted above
  previous: Range & Tally // all of the period before
  slots: (Tally & { slot: string })[] // hours ("9") of a day, otherwise days; no gaps
  dishes: { menu_item_id: number; name: string; qty: number; satang: number }[] // best seller first
}

export interface Notification {
  id: string
  line_user_id: string
  message: string
  attempts: number
}

const ORDER_COLUMNS = `id, order_no, line_user_id, customer_name, status, total_satang, note, idempotency_key, payment_method,
  pay_by, paid_at, claimed_at, denied_at, seen_at, pickup_at, created_at, updated_at,
  (SELECT n.status FROM notifications n WHERE n.order_id = orders.id AND n.about = 'READY'
   ORDER BY n.created_at DESC LIMIT 1) AS ready_notice`
// Money the shop has: cash changes hands with the food, a transfer when the shop has seen it.
// A cancelled order is not income, even if it was paid: the shop gives that back.
const EARNED = `(status = 'PICKED_UP' OR (paid_at IS NOT NULL AND status IN ('PREPARING', 'READY')))`
const line = (l: BackupLine) => `${JSON.stringify(l)}\n`

const hashPin = (pin: string, salt = randomBytes(16).toString('hex')) => `${salt}:${pbkdf2Sync(pin, salt, 20_000, 32, 'sha256').toString('hex')}`
const isPin = (pin: string, stored: string) => sameSecret(hashPin(pin, stored.split(':')[0]), stored)
const markOf = (pin: string) => createHash('sha256').update(`deployed:${pin}`).digest('hex')
/** The values the shop was deployed with. They count until the owner sets others on the shop's page. */
export interface DeployedPins {
  shop: string
  owner: string
}
export interface AccessInput {
  ownerPin: string // the one in use now
  newShopPin?: string
  newOwnerPin?: string
  promptPayId?: string // '' switches transfers off
}

const marks = (list: unknown[]) => list.map(() => '?').join(',')

export class Store {
  private readonly storage: DurableObjectStorage
  private readonly now: () => number
  private readonly deployedPromptPay: () => string

  constructor(storage: DurableObjectStorage, now: () => number, deployedPromptPay: () => string) {
    this.storage = storage
    this.now = now
    this.deployedPromptPay = deployedPromptPay
  }

  private rows<T>(sql: string, ...args: SqlStorageValue[]): T[] {
    return this.storage.sql.exec(sql, ...args).toArray() as T[]
  }
  private run(sql: string, ...args: SqlStorageValue[]) {
    this.storage.sql.exec(sql, ...args)
  }
  /** Everything fn writes is kept, or (when it throws) nothing is. */
  private tx<T>(fn: () => T): T {
    return this.storage.transactionSync(fn)
  }

  migrate() {
    this.run('CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)')
    const done = this.rows<{ v: number }>('SELECT COALESCE(MAX(version), 0) AS v FROM schema_version')[0].v
    for (let v = done; v < MIGRATIONS.length; v++) {
      this.tx(() => {
        this.run(MIGRATIONS[v])
        this.run('INSERT INTO schema_version (version) VALUES (?)', v + 1)
      })
    }
  }

  // ---- orders ----

  createOrder(input: CreateInput): { order: Order; created: boolean } {
    // First of all: a key that already made an order gets that order back, whatever else is sent now.
    const [seen] = this.rows<{ id: string }>(
      'SELECT id FROM orders WHERE line_user_id = ? AND idempotency_key = ?', input.userId, input.key)
    if (seen) return { order: this.getOrder(seen.id), created: false }
    checkCart(input.lines, input.note)
    const id = this.tx(() => this.insertOrder(input))
    return { order: this.getOrder(id), created: true }
  }

  private insertOrder(input: CreateInput): string {
    const now = this.now()
    const date = dateOf(now)
    const settings = this.settings()
    if (!settings.accepting_orders) throw paused()
    if (!withinHours(settings, now)) throw outOfHours(settings)

    const promptPay = input.payment === 'promptpay'
    if (promptPay && !this.promptPayId()) throw noPromptPay()
    const pickup = input.pickupAt ?? null
    if (pickup !== null) checkPickup(settings, pickup, now)
    if (promptPay && !(input.payWithinMs > 0)) throw new Error('PromptPay order without a payment deadline')
    const [{ n }] = this.rows<{ n: number }>(
      'SELECT COUNT(*) AS n FROM orders WHERE line_user_id = ? AND status = ?',
      input.userId, promptPay ? 'PENDING_PAYMENT' : 'CONFIRMED')
    if (promptPay && n >= MAX_UNPAID) throw tooManyUnpaid()
    if (!promptPay && n >= MAX_WAITING) throw tooManyWaiting()

    // Prices come from the database, never from the client.
    const ids = [...new Set(input.lines.map((l) => l.menu_item_id))]
    const menu = new Map(this.menuRows(`WHERE m.id IN (${marks(ids)})`, ...ids).map((m) => [m.id, m]))
    const qty = new Map<number, number>()
    let total = 0
    const items = input.lines.map((l): OrderItem => {
      const m = menu.get(l.menu_item_id)
      if (!m) throw invalid('ไม่พบเมนูที่เลือก')
      if (!m.is_available || m.deleted) throw soldOut(m.name)
      const options = checkOptions(l.options, m.options, m.name)
      qty.set(m.id, (qty.get(m.id) ?? 0) + l.qty)
      total += m.price_satang * l.qty
      return { menu_item_id: m.id, name: m.name, price_satang: m.price_satang, qty: l.qty, options }
    })
    if (input.expectedTotal !== undefined && input.expectedTotal !== total) throw priceChanged()

    for (const [id, n] of qty) {
      const m = menu.get(id)!
      if (m.remaining !== null && n > m.remaining) throw soldOut(m.name)
      // Counted without a limit too, so a limit set at noon already knows the morning's sales.
      this.run(
        `INSERT INTO menu_daily_sales (menu_item_id, sale_date, sold) VALUES (?, ?, ?)
         ON CONFLICT DO UPDATE SET sold = sold + excluded.sold`, id, date, n)
    }

    const [{ last_no }] = this.rows<{ last_no: number }>(
      `INSERT INTO daily_counters (sale_date, last_no) VALUES (?, 1)
       ON CONFLICT DO UPDATE SET last_no = last_no + 1 RETURNING last_no`, date)
    if (last_no === 1) this.cleanUp() // once a day is plenty
    const id = crypto.randomUUID()
    const status: Status = promptPay ? 'PENDING_PAYMENT' : 'CONFIRMED'
    this.run(
      `INSERT INTO orders (id, order_no, sale_date, line_user_id, customer_name, status, total_satang, note, idempotency_key,
                           payment_method, pay_by, pickup_at, ring_at, queue_ahead, ready_from, ready_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, String(last_no).padStart(3, '0'), date, input.userId, customerName(input.userName ?? ''), status, total, input.note, input.key,
      input.payment, promptPay ? now + input.payWithinMs : null, pickup, now,
      ...(promptPay || pickup !== null ? [null, null, null] : this.estimate()), now, now)
    items.forEach((it, i) =>
      this.run(
        `INSERT INTO order_items (order_id, line_no, menu_item_id, name, price_satang, qty, options)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        id, i + 1, it.menu_item_id, it.name, it.price_satang, it.qty, JSON.stringify(it.options)))
    this.logEvent(id, null, status, 'customer')
    return id
  }

  private logEvent(id: string, from: Status | null, to: Status, actor: string) {
    this.run('INSERT INTO order_events (order_id, from_status, to_status, actor, at) VALUES (?, ?, ?, ?, ?)',
      id, from, to, actor, this.now())
  }

  /** Moves an order to a new status, with its stock release and LINE message, if this actor may do that. */
  transition(id: string, to: Status, actor: Actor): Order {
    this.tx(() => {
      const [o] = this.orders('WHERE id = ?', id)
      if (!o) throw notFound()
      if (actor.kind === 'customer') {
        if (actor.userId !== o.line_user_id) throw notFound() // do not reveal that someone else's order exists
        if (to !== 'CANCELLED' || !customerMayCancel(o.status)) throw invalidTransition()
        if (o.claimed_at !== null) throw claimed() // the shop may be holding their money
      }
      if (!canTransition(o.status, to)) throw invalidTransition()

      const now = this.now()
      const revived = o.status === 'EXPIRED'
      if (revived && o.created_at < now - REVIVE_MS) throw invalidTransition()
      const paid = (o.status === 'PENDING_PAYMENT' || revived) && to === 'PREPARING' // the shop saw the money
      const seen = actor.kind === 'shop' // a shop that acts on an order has clearly seen it
      const start = o.pickup_at === null ? 0 : o.pickup_at - this.settings().pickup_lead * MINUTE
      this.run(
        `UPDATE orders SET status = ?, updated_at = ?, pay_by = NULL, ring_at = ?,
           paid_at = COALESCE(paid_at, ?), seen_at = COALESCE(seen_at, ?) WHERE id = ?`,
        to, now, to === 'PREPARING' && start > now ? start : null, paid ? now : null, seen ? now : null, id)
      if (paid && o.pickup_at === null) this.run('UPDATE orders SET queue_ahead = ?, ready_from = ?, ready_by = ? WHERE id = ?', ...this.estimate(id), id)
      if (to === 'READY' || o.status === 'READY' && to === 'PREPARING') { // done, or "done" taken back
        this.run('UPDATE orders SET ready_at = ? WHERE id = ?', to === 'READY' ? now : null, id)
      }
      this.logEvent(id, o.status, to, actor.kind)
      // An order that comes back takes its dishes again, even past the limit: they are paid for.
      if (releasesStock(to) || revived) {
        this.run(
          `UPDATE menu_daily_sales SET sold = MAX(sold + ? * x.qty, 0)
           FROM (SELECT menu_item_id AS item, SUM(qty) AS qty FROM order_items WHERE order_id = ? GROUP BY 1) AS x
           WHERE menu_item_id = x.item AND sale_date = (SELECT sale_date FROM orders WHERE id = ?)`, revived ? 1 : -1, id, id)
      }
      if (revived) this.run(`DELETE FROM notifications WHERE order_id = ? AND about = 'EXPIRED' AND status = 'PENDING'`, id)
      if (o.status === 'READY') { // taken back, or already at the counter
        this.run(`DELETE FROM notifications WHERE order_id = ? AND about = 'READY' AND status = 'PENDING'`, id)
      }
      const msg = notificationFor(o, to, actor.kind)
      if (msg) this.notify(o.line_user_id, msg, { id, about: to }, to === 'READY' ? READY_DELAY_MS : 0)
    })
    return this.getOrder(id)
  }

  /**
   * The customer says the transfer is made. The order no longer expires, and it
   * counts as unseen again: the kitchen rings, and the owner is told if nobody looks.
   */
  claimPaid(id: string, userId: string): Order {
    const o = this.getOrder(id)
    if (o.line_user_id !== userId) throw notFound()
    if (o.claimed_at !== null || o.paid_at !== null) return o // tapped twice, or the shop was faster
    if (o.status !== 'PENDING_PAYMENT') throw tooLateToClaim()
    this.run('UPDATE orders SET claimed_at = ?, updated_at = ?, pay_by = NULL, seen_at = NULL, shop_alerted_at = NULL, ring_at = ?, rings = 0 WHERE id = ?',
      this.now(), this.now(), this.now(), id)
    return this.getOrder(id)
  }
  /** The shop finds no such money. The customer hears so and gets the full time again, to pay or to send the slip. */
  denyPaid(id: string, payWithinMs: number): Order {
    this.tx(() => {
      const o = this.getOrder(id)
      if (o.status !== 'PENDING_PAYMENT' || o.claimed_at === null) throw invalidTransition()
      const now = this.now()
      this.run('UPDATE orders SET claimed_at = NULL, denied_at = ?, updated_at = ?, seen_at = ?, pay_by = ?, ring_at = NULL WHERE id = ?',
        now, now, now, now + payWithinMs, id)
      this.notify(o.line_user_id, moneyNotFound(o.order_no, Math.round(payWithinMs / 60_000)), { id, about: 'DENIED' })
    })
    return this.getOrder(id)
  }
  /** Orders that ran out of time but can still be brought back, latest first. */
  expiredOrders(): Order[] {
    return this.orders(`WHERE status = 'EXPIRED' AND created_at >= ? ORDER BY created_at DESC LIMIT 50`, this.now() - REVIVE_MS)
  }

  /** The shop acknowledged an order. Repeating it keeps the first time. */
  markSeen(id: string): Order {
    this.run('UPDATE orders SET seen_at = ?, ring_at = NULL WHERE id = ? AND seen_at IS NULL', this.now(), id)
    return this.getOrder(id)
  }

  getOrder(id: string): Order {
    const [o] = this.orders('WHERE id = ?', id)
    if (!o) throw notFound()
    return o
  }
  /** The customer's latest orders, and every one that is still open. */
  ordersOf(userId: string): MyOrder[] {
    const soon = this.now() + this.settings().pickup_lead * MINUTE
    const inQueue = (o: Order) => ['CONFIRMED', 'PREPARING'].includes(o.status) && (o.pickup_at === null || o.pickup_at <= soon)
    return this.orders(
      `WHERE line_user_id = ? AND (status IN (${marks(ACTIVE)}) OR id IN (
         SELECT id FROM orders WHERE line_user_id = ? ORDER BY created_at DESC, order_no DESC LIMIT 10))
       ORDER BY created_at DESC, order_no DESC`, userId, ...ACTIVE, userId,
    ).map((o) => ({ ...o, ahead: inQueue(o) ? this.queue(o.created_at) : 0 }))
  }
  /** The customer's orders that are over, newest first, a page at a time: those older than the order `before`. */
  historyOf(userId: string, before?: string): { orders: Order[]; more: boolean } {
    const orders = this.orders(
      `WHERE line_user_id = ? AND status IN ('PICKED_UP', 'CANCELLED', 'EXPIRED')
       ${before ? 'AND (created_at, order_no) < (SELECT created_at, order_no FROM orders WHERE id = ? AND line_user_id = ?)' : ''}
       ORDER BY created_at DESC, order_no DESC LIMIT ?`,
      userId, ...(before ? [before, userId] : []), HISTORY_PAGE + 1)
    return { orders: orders.slice(0, HISTORY_PAGE), more: orders.length > HISTORY_PAGE }
  }
  /** Leaves out orders for a later pickup that the kitchen does not start on yet. */
  private readonly due = '(pickup_at IS NULL OR pickup_at <= ?)'
  private dueBy = () => this.now() + this.settings().pickup_lead * MINUTE
  /** Orders the kitchen still has to finish, or only those placed before a moment. */
  private queue(before = Number.MAX_SAFE_INTEGER): number {
    return this.rows<{ n: number }>(
      `SELECT COUNT(*) AS n FROM orders WHERE status IN ('CONFIRMED', 'PREPARING') AND created_at < ? AND ${this.due}`, before, this.dueBy())[0].n
  }
  /** For an order that joins the kitchen's queue now: orders in front of it, and the window it should be ready in. */
  private estimate(id = ''): [ahead: number | null, from: number | null, by: number | null] {
    try {
      const now = this.now()
      // All that joined before it. queue() goes by when they were placed, and so misses some when money is confirmed out of turn.
      const [{ n }] = this.rows<{ n: number }>(
        `SELECT COUNT(*) AS n FROM orders
         WHERE status IN ('CONFIRMED', 'PREPARING') AND COALESCE(paid_at, created_at) > ? AND id <> ? AND ${this.due}`, now - FORGOTTEN_MS, id, this.dueBy())
      const finished = this.rows<Finished>(
        `SELECT COALESCE(paid_at, created_at) AS joined, ready_at AS ready, queue_ahead AS ahead FROM orders
         WHERE ready_at IS NOT NULL AND queue_ahead IS NOT NULL AND ready_at - COALESCE(paid_at, created_at) < ?
         ORDER BY ready_at DESC LIMIT ?`, FORGOTTEN_MS, LOOK_BACK)
      const w = readyWindow(finished, now, n)
      return [n, w?.from ?? null, w?.by ?? null]
    } catch (e) {
      console.error('no estimate:', e) // the order matters more
      return [null, null, null]
    }
  }
  /** What the kitchen board shows, first come first. */
  activeOrders(): Order[] {
    return this.orders(`WHERE status IN (${marks(ACTIVE)}) ORDER BY created_at, order_no`, ...ACTIVE)
  }

  private orders(where: string, ...args: SqlStorageValue[]): Order[] {
    const account = this.promptPayId()
    return this.rows<OrderRow>(`SELECT ${ORDER_COLUMNS} FROM orders ${where}`, ...args).map((o) => ({
      ...o,
      items: this.rows<Omit<OrderItem, 'options'> & { options: string }>(
        `SELECT menu_item_id, name, price_satang, qty, options FROM order_items WHERE order_id = ? ORDER BY line_no`, o.id,
      ).map((it) => ({ ...it, options: JSON.parse(it.options) as string[] })),
      ...(o.status === 'PENDING_PAYMENT' && account && { pay_qr: promptPayPayload(account, o.total_satang) }),
    }))
  }

  // ---- sales ----

  /** What the shop earned in the day, week or month around a date (default: today). */
  sales(period: Period, date?: string): Sales {
    const today = dateOf(this.now())
    const { from, to } = periodOf(period, date ?? today)
    const tally = (r: Range, where: string) => this.rows<Tally>(
      `SELECT COUNT(*) AS orders, COALESCE(SUM(total_satang), 0) AS satang FROM orders
       WHERE sale_date BETWEEN ? AND ? AND ${where}`, r.from, r.to)[0]

    const total = tally({ from, to }, EARNED)
    const before = periodOf(period, addDays(from, -1))
    const cash = tally({ from, to }, `${EARNED} AND payment_method = 'cash'`).satang
    return {
      period, from, to, today, ...total,
      cash_satang: cash,
      promptpay_satang: total.satang - cash,
      waiting: tally({ from, to }, `payment_method = 'cash' AND status IN ('CONFIRMED', 'PREPARING', 'READY')`),
      previous: { ...before, ...tally(before, EARNED) },
      slots: this.salesSlots(period, { from, to }),
      dishes: this.rows(
        `SELECT i.menu_item_id, m.name, SUM(i.qty) AS qty, SUM(i.qty * i.price_satang) AS satang
         FROM orders JOIN order_items i ON i.order_id = orders.id JOIN menu_items m ON m.id = i.menu_item_id
         WHERE sale_date BETWEEN ? AND ? AND ${EARNED}
         GROUP BY i.menu_item_id ORDER BY qty DESC, satang DESC, m.name`, from, to),
    }
  }

  private salesSlots(period: Period, { from, to }: Range): Sales['slots'] {
    const found = new Map(this.rows<Tally & { slot: string }>(
      `SELECT CAST(${period === 'day' ? hourSql('created_at') : 'sale_date'} AS TEXT) AS slot,
              COUNT(*) AS orders, SUM(total_satang) AS satang
       FROM orders WHERE sale_date BETWEEN ? AND ? AND ${EARNED} GROUP BY 1`, from, to).map((s) => [s.slot, s]))
    const all: string[] = []
    if (period === 'day') {
      for (let h = 5; h < 29; h++) all.push(String(h % 24)) // in the order of a shop day, which turns over at 5
      while (all.length && !found.has(all[0])) all.shift()
      while (all.length && !found.has(all[all.length - 1])) all.pop()
    } else {
      for (let d = from; d <= to; d = addDays(d, 1)) all.push(d)
    }
    return all.map((slot) => found.get(slot) ?? { slot, orders: 0, satang: 0 })
  }

  // ---- settings ----

  settings(): Settings {
    const [s] = this.rows<Omit<Settings, 'accepting_orders' | 'pickup_on'> & { accepting_orders: number; pickup_on: number }>(
      'SELECT accepting_orders, open_minute, close_minute, pickup_on, pickup_lead FROM shop_settings')
    return { ...s, accepting_orders: s.accepting_orders === 1, pickup_on: s.pickup_on === 1 }
  }

  updateSettings(patch: Partial<Settings>): Settings {
    if (this.restoringFrom() !== null) throw restoring()
    const old = this.settings()
    const s = { ...old, ...patch }
    if ([s.open_minute, s.close_minute].some((m) => m < 0 || m >= 24 * 60)) throw invalid('เวลาเปิดปิดไม่ถูกต้อง')
    if (s.pickup_lead < 5 || s.pickup_lead > 180) throw invalid('เวลาเตรียมอาหารต้องอยู่ระหว่าง 5-180 นาที')
    this.run('UPDATE shop_settings SET accepting_orders = ?, open_minute = ?, close_minute = ?, pickup_on = ?, pickup_lead = ?',
      Number(s.accepting_orders), s.open_minute, s.close_minute, Number(s.pickup_on), s.pickup_lead)
    if (s.pickup_lead !== old.pickup_lead) this.moveStarts(s.pickup_lead * MINUTE)
    return s
  }

  /** The kitchen needs more or less time now, so accepted orders for later are started at another moment. */
  private moveStarts(lead: number) {
    const now = this.now()
    // One that should have been started by now rings at once, unless it already has.
    this.run(
      `UPDATE orders SET ring_at = CASE WHEN pickup_at - ? > ? THEN pickup_at - ? WHEN ring_at IS NOT NULL THEN ? END
       WHERE status = 'PREPARING' AND pickup_at IS NOT NULL`, lead, now, lead, now)
    this.run('DELETE FROM start_rings WHERE order_id IN (SELECT id FROM orders WHERE ring_at IS NOT NULL)') // told again then
  }

  /** What a customer needs to know before ordering. */
  shopStatus(): Settings & { open: boolean; queue: number; pickup_until: number | null; payment_methods: PaymentMethod[] } {
    const s = this.settings()
    return {
      ...s, open: s.accepting_orders && withinHours(s, this.now()), queue: this.queue(),
      pickup_until: pickupUntil(s, this.now()),
      payment_methods: this.promptPayId() ? ['cash', 'promptpay'] : ['cash'],
    }
  }

  // ---- PINs and PromptPay ----
  // Not in a backup: putting an old one back must not bring back an old PIN, or send money to an old account.

  private setting(column: 'promptpay_id' | 'shop_pin' | 'owner_pin' | 'owner_pin_over' | 'session_epoch' | 'push_public' | 'push_private'): string | null {
    return this.rows<{ v: string | null }>(`SELECT ${column} AS v FROM shop_settings`)[0].v
  }
  /** Where transfers go; '' when the shop takes none. */
  promptPayId(): string {
    return this.setting('promptpay_id') ?? this.deployedPromptPay()
  }
  sessionEpoch(): string {
    return this.setting('session_epoch')!
  }
  /**
   * Whose PIN it is, or null for nobody's. One that is both, which only a deploy can cause, is
   * the staff's: they all know it, so it must not open what only the owner may do.
   */
  pinRole(pin: string, deployed: DeployedPins): 'owner' | 'shop' | null {
    if (this.isShopPin(pin, deployed)) return 'shop'
    return this.isOwnerPin(pin, deployed) ? 'owner' : null
  }
  /** Whose PIN it is and what its login is made of, in one go: a PIN changed in between must not leave the old one logged in. */
  login(pin: string, deployed: DeployedPins): { role: 'owner' | 'shop'; epoch: string } | null {
    const role = this.pinRole(pin, deployed)
    return role && { role, epoch: this.sessionEpoch() }
  }
  private isShopPin(pin: string, deployed: DeployedPins): boolean {
    const shop = this.setting('shop_pin')
    return shop !== null ? isPin(pin, shop) : sameSecret(pin, deployed.shop)
  }
  private isOwnerPin(pin: string, deployed: DeployedPins): boolean {
    const owner = this.setting('owner_pin')
    // Someone who forgot the owner's PIN deploys a new one, and that counts from then on.
    const kept = owner !== null && this.setting('owner_pin_over') === markOf(deployed.owner)
    return kept ? isPin(pin, owner) : sameSecret(pin, deployed.owner)
  }
  /**
   * Changes PINs and the PromptPay number, for someone who knows the owner's PIN: being logged in is not
   * enough, because a tablet stays logged in all day. A new PIN logs every screen out.
   */
  updateAccess(input: AccessInput, deployed: DeployedPins): { newEpoch: string | null } {
    if (this.pinRole(input.ownerPin, deployed) !== 'owner') throw wrongPin()
    const { newShopPin, newOwnerPin, promptPayId } = input
    return this.tx(() => {
      if (promptPayId !== undefined) {
        const id = promptPayId.replace(/[- ]/g, '')
        try {
          if (id) promptPayPayload(id, 100)
        } catch {
          throw invalid('พร้อมเพย์ต้องเป็นเบอร์มือถือ 10 หลัก เลขบัตรหรือเลขผู้เสียภาษี 13 หลัก หรือ e-wallet 15 หลัก')
        }
        this.run('UPDATE shop_settings SET promptpay_id = ?', id)
      }
      if (newOwnerPin === undefined && newShopPin === undefined) return { newEpoch: null }
      if (newOwnerPin !== undefined) {
        checkNewPin(newOwnerPin)
        this.run('UPDATE shop_settings SET owner_pin = ?, owner_pin_over = ?', hashPin(newOwnerPin), markOf(deployed.owner))
      }
      if (newShopPin !== undefined) {
        checkNewPin(newShopPin)
        this.run('UPDATE shop_settings SET shop_pin = ?', hashPin(newShopPin))
      }
      // The PIN says who it is, so it cannot belong to both.
      const same = (newShopPin !== undefined && this.isOwnerPin(newShopPin, deployed)) ||
        (newOwnerPin !== undefined && this.isShopPin(newOwnerPin, deployed))
      if (same) throw invalid('PIN พนักงานกับ PIN เจ้าของต้องไม่เหมือนกัน')
      const newEpoch = randomBytes(16).toString('hex')
      this.run('UPDATE shop_settings SET session_epoch = ?', newEpoch)
      this.run('DELETE FROM push_devices') // they come back when someone logs in there again
      return { newEpoch }
    })
  }

  // ---- notifications on the shop's devices ----

  pushKeys(): PushKeys | null {
    const [publicKey, privateKey] = [this.setting('push_public'), this.setting('push_private')]
    return publicKey && privateKey ? { publicKey, privateKey } : null
  }
  /** Keeps the first pair it is ever given: every device has subscribed with that one. */
  keepPushKeys(k: PushKeys): PushKeys {
    this.run('UPDATE shop_settings SET push_public = ?, push_private = ? WHERE push_public IS NULL', k.publicKey, k.privateKey)
    return this.pushKeys()!
  }
  pushDevices(): Device[] {
    return this.rows('SELECT endpoint, p256dh, auth, origin FROM push_devices WHERE gone = 0')
  }
  /** A device that comes back by itself takes no other one's place: with one too many they would push each other out all day. */
  addPushDevice(d: Device, onlyIfRoom = false, epoch = this.sessionEpoch()) {
    if (epoch !== this.sessionEpoch()) throw loggedOut() // by a new PIN, while this was on its way
    if (onlyIfRoom && this.pushDevices().filter((x) => x.endpoint !== d.endpoint).length >= MAX_DEVICES) throw tooManyDevices()
    this.run('INSERT OR REPLACE INTO push_devices (endpoint, p256dh, auth, origin, added_at) VALUES (?, ?, ?, ?, ?)',
      d.endpoint, d.p256dh, d.auth, d.origin, this.now())
    // The latest ones stay. A device in use reports itself each time its page opens.
    this.run('DELETE FROM push_devices WHERE gone = 0 AND endpoint NOT IN (SELECT endpoint FROM push_devices WHERE gone = 0 ORDER BY added_at DESC, endpoint = ? DESC LIMIT ?)',
      d.endpoint, MAX_DEVICES)
  }
  /** Whether the shop still notifies this device; 'gone' when it needs a new address for that. Asking keeps it among the latest. */
  renewPushDevice(endpoint: string): 'known' | 'unknown' | 'gone' {
    const [d] = this.rows<{ gone: number }>('UPDATE push_devices SET added_at = ? WHERE endpoint = ? RETURNING gone', this.now(), endpoint)
    return !d ? 'unknown' : d.gone ? 'gone' : 'known'
  }
  pushDeviceGone(endpoint: string) {
    this.run('UPDATE push_devices SET gone = 1 WHERE endpoint = ?', endpoint)
  }
  removePushDevice(endpoint: string) {
    this.run('DELETE FROM push_devices WHERE endpoint = ?', endpoint)
  }
  /** What to tell which device now. An order nobody reacts to is told again and again. */
  takeRings(): Ring[] {
    return this.tx(() => {
      const now = this.now()
      const devices = this.pushDevices()
      const out: Ring[] = []
      if (devices.length > 0) {
        // All of them together, so that several orders do not each ring in their own rhythm.
        const [{ n }] = this.rows<{ n: number }>(`SELECT COUNT(*) AS n FROM orders WHERE ${RINGING} AND ring_at <= ?`, now)
        if (n > 0) {
          const fresh = this.orders(`WHERE ${RINGING} AND ring_at IS NOT NULL ORDER BY created_at, order_no`)
          const message = newOrderPush(fresh)
          out.push(...devices.map((device) => ({ device, message, starts: [] })))
          for (const { id } of fresh) {
            const [{ rings }] = this.rows<{ rings: number }>('UPDATE orders SET rings = rings + 1 WHERE id = ? RETURNING rings', id)
            const wait = nextRing(rings)
            this.run('UPDATE orders SET ring_at = ? WHERE id = ?', wait && now + wait, id)
          }
        }
        this.run(
          `INSERT OR REPLACE INTO start_rings (endpoint, order_id, next_at)
           SELECT d.endpoint, o.id, ? FROM orders o, push_devices d WHERE o.status = 'PREPARING' AND o.ring_at <= ? AND d.gone = 0`, now, now)
        this.run('UPDATE orders SET ring_at = NULL WHERE ring_at <= ?', now)
      }
      // Whatever is due here is counted or dropped: a row left as it was would wake the shop without end.
      this.run(
        `DELETE FROM start_rings WHERE attempts >= ? AND next_at <= ? OR endpoint NOT IN (SELECT endpoint FROM push_devices WHERE gone = 0)
         OR order_id NOT IN (SELECT id FROM orders WHERE status = 'PREPARING' AND pickup_at > ?)`, START_TRIES, now, now)
      for (const device of devices) {
        const starts = this.rows<{ order_id: string }>(
          'UPDATE start_rings SET attempts = attempts + 1, next_at = ? WHERE endpoint = ? AND next_at <= ? RETURNING order_id',
          now + START_AGAIN_MS, device.endpoint, now).map((r) => r.order_id)
        if (starts.length > 0) {
          out.push({ device, message: startPush(this.orders(`WHERE id IN (${marks(starts)}) ORDER BY pickup_at, order_no`, ...starts)), starts })
        }
      }
      return out
    })
  }
  /** It arrived there. */
  startsTold({ device, starts }: Ring) {
    for (const id of starts) this.run('DELETE FROM start_rings WHERE endpoint = ? AND order_id = ?', device.endpoint, id)
  }

  // ---- menu ----

  private menuRows(where: string, ...args: SqlStorageValue[]): MenuItem[] {
    interface Row {
      id: number; name: string; price_satang: number; is_available: number; daily_limit: number | null; options: string; sort_order: number; photo: string | null; sold: number; deleted_at: number | null
    }
    return this.rows<Row>(
      `SELECT m.*, COALESCE(d.sold, 0) AS sold FROM menu_items m
       LEFT JOIN menu_daily_sales d ON d.menu_item_id = m.id AND d.sale_date = ?
       ${where} ORDER BY m.sort_order, m.id`, dateOf(this.now()), ...args,
    ).map((r) => ({
      id: r.id, name: r.name, price_satang: r.price_satang, is_available: r.is_available === 1,
      daily_limit: r.daily_limit, sold_today: r.sold,
      remaining: r.daily_limit === null ? null : Math.max(r.daily_limit - r.sold, 0),
      options: JSON.parse(r.options) as string[], sort_order: r.sort_order, photo: r.photo,
      ...(r.deleted_at !== null && { deleted: true as const }),
    }))
  }

  menuForCustomers = () => this.menuRows('WHERE m.is_available = 1 AND m.deleted_at IS NULL')
  menuForShop = () => this.menuRows('')

  private menuItem(id: number): MenuItem {
    const [m] = this.menuRows('WHERE m.id = ?', id)
    if (!m) throw notFound()
    return m
  }
  private liveMenuItem(id: number): MenuItem {
    const m = this.menuItem(id)
    if (m.deleted) throw notFound()
    return m
  }

  setAvailable(id: number, available: boolean): MenuItem {
    this.liveMenuItem(id)
    this.run('UPDATE menu_items SET is_available = ? WHERE id = ?', Number(available), id)
    return this.menuItem(id)
  }

  /** Adds a dish at the end of the menu, on sale at once. */
  createMenuItem(input: MenuInput): MenuItem {
    const m = normalizeMenu(input)
    const [{ id }] = this.rows<{ id: number }>(
      `INSERT INTO menu_items (name, price_satang, options, daily_limit, sort_order)
       VALUES (?, ?, ?, ?, (SELECT COALESCE(MAX(sort_order), 0) + 1 FROM menu_items)) RETURNING id`,
      m.name, m.price_satang, JSON.stringify(m.options), m.daily_limit)
    return this.menuItem(id)
  }

  /**
   * Changes a dish. Orders already placed keep the name and price they were
   * made with. It leaves is_available alone, so saving an open form cannot
   * undo "sold out" pressed in the kitchen.
   */
  updateMenuItem(id: number, input: MenuInput): MenuItem {
    const m = normalizeMenu(input)
    this.liveMenuItem(id)
    this.run('UPDATE menu_items SET name = ?, price_satang = ?, options = ?, daily_limit = ? WHERE id = ?',
      m.name, m.price_satang, JSON.stringify(m.options), m.daily_limit, id)
    return this.menuItem(id)
  }

  setDeleted(id: number, deleted: boolean): MenuItem {
    this.menuItem(id)
    this.run('UPDATE menu_items SET deleted_at = ? WHERE id = ?', deleted ? this.now() : null, id)
    return this.menuItem(id)
  }

  /** Replaces the dish's photo, or takes it away when data is null. */
  setPhoto(id: number, data: ArrayBuffer | null): MenuItem {
    const old = this.liveMenuItem(id).photo
    this.tx(() => {
      const photo = data && crypto.randomUUID()
      if (photo) this.run('INSERT INTO menu_photos (id, data) VALUES (?, ?)', photo, data)
      this.run('UPDATE menu_items SET photo = ? WHERE id = ?', photo, id)
      if (old) this.run('DELETE FROM menu_photos WHERE id = ?', old)
    })
    return this.menuItem(id)
  }
  photo(id: string): ArrayBuffer {
    const [p] = this.rows<{ data: ArrayBuffer }>('SELECT data FROM menu_photos WHERE id = ?', id)
    if (!p) throw notFound()
    return p.data
  }

  reorderMenu(ids: number[]) {
    this.tx(() => ids.forEach((id, i) => this.run('UPDATE menu_items SET sort_order = ? WHERE id = ?', i + 1, id)))
  }

  // ---- backup ----
  // Everything but LINE messages, webhook events and PIN guesses: old messages must not be sent again.

  /** What the backup starts with, and what to ask for next. Orders placed from now on are left out of it. */
  backupStart(): { header: string; menu: string; photos: string[]; until: number } {
    const items = this.rows<Row>('SELECT * FROM menu_items')
    return {
      header: line({ kind: 'backup', version: MIGRATIONS.length, at: this.now() }),
      menu: line({
        kind: 'menu', menu_items: items,
        menu_daily_sales: this.rows('SELECT * FROM menu_daily_sales'),
        daily_counters: this.rows('SELECT * FROM daily_counters'),
      }),
      photos: items.map((m) => m.photo as string | null).filter((p) => p !== null),
      until: this.rows<{ n: number }>('SELECT COALESCE(MAX(rowid), 0) AS n FROM orders')[0].n,
    }
  }
  backupPhoto(id: string): string {
    return line({ kind: 'photo', id, data: Buffer.from(this.photo(id)).toString('base64') })
  }
  /** The next orders after row `after`; an empty text when there are none left. */
  backupOrders(after: number, until: number): { text: string; count: number; last: number } {
    const page = this.rows<Row & { rowid: number }>(
      'SELECT rowid, * FROM orders WHERE rowid > ? AND rowid <= ? ORDER BY rowid LIMIT ?', after, until, BACKUP_PAGE)
    if (page.length === 0) return { text: '', count: 0, last: after }
    const orders = page.map(({ rowid: _, ...order }) => ({
      order: order as Row,
      items: this.rows<Row>('SELECT * FROM order_items WHERE order_id = ?', order.id),
      events: this.rows<Row>('SELECT * FROM order_events WHERE order_id = ?', order.id),
    }))
    return { text: line({ kind: 'orders', orders }), count: page.length, last: page[page.length - 1].rowid }
  }
  /** The last line. Asked for only when all the others went out, so this backup counts as taken. */
  backupEnd(orders: number): string {
    this.run('UPDATE shop_settings SET backup_at = ?', this.now())
    return line({ kind: 'end', orders, settings: this.settings() })
  }
  backupAt(): number | null {
    return this.rows<{ t: number | null }>('SELECT backup_at AS t FROM shop_settings')[0].t
  }
  private restoringFrom(): number | null {
    return this.rows<{ t: number | null }>('SELECT restoring AS t FROM shop_settings')[0].t
  }

  /**
   * Closes the shop to put a backup back, line by line. With `replace` everything here is deleted first;
   * without it, a shop that has anything refuses. The same backup again goes on where it stopped.
   */
  restoreStart(version: number, at: number, replace: boolean): { resumed: boolean } {
    if (version > MIGRATIONS.length) throw invalid('ไฟล์สำรองมาจากระบบรุ่นใหม่กว่า deploy รุ่นล่าสุดก่อนแล้วกู้อีกครั้ง')
    if (this.restoringFrom() === at) return { resumed: true }
    this.tx(() => {
      const [{ n }] = this.rows<{ n: number }>('SELECT (SELECT COUNT(*) FROM orders) + (SELECT COUNT(*) FROM menu_items) AS n')
      if (n > 0 && !replace) throw notEmpty()
      for (const t of ['order_events', 'order_items', 'notifications', 'orders', 'menu_daily_sales', 'daily_counters', 'menu_items', 'menu_photos']) {
        this.run(`DELETE FROM ${t}`)
      }
      this.run('UPDATE shop_settings SET accepting_orders = 0, restoring = ?', at)
    })
    return { resumed: false }
  }
  /** Puts one line of a backup back. Lines already here change nothing. The last one opens the shop again. */
  restoreLine(text: string) {
    if (this.restoringFrom() === null) throw invalid('ยังไม่ได้เริ่มกู้คืน')
    let l: BackupLine
    try {
      l = JSON.parse(text)
    } catch {
      throw invalid('ไฟล์สำรองเสียหาย')
    }
    this.tx(() => {
      switch (l.kind) {
        case 'photo':
          this.run('INSERT INTO menu_photos (id, data) VALUES (?, ?) ON CONFLICT DO NOTHING', l.id, new Uint8Array(Buffer.from(l.data, 'base64')).buffer)
          break
        case 'menu':
          this.putBack('menu_items', l.menu_items)
          this.putBack('menu_daily_sales', l.menu_daily_sales)
          this.putBack('daily_counters', l.daily_counters)
          break
        case 'orders': {
          // Nobody gets a LINE message now about something that happened back then.
          const now = this.now()
          this.putBack('orders', l.orders.map(({ order: o }) => ({
            ...o,
            ...(o.status === 'PENDING_PAYMENT' && o.pay_by !== null && Number(o.pay_by) <= now && { status: 'EXPIRED', pay_by: null }),
            shop_alerted_at: o.shop_alerted_at ?? now,
            ...(o.status !== 'PREPARING' && { ring_at: null }),
          })))
          this.putBack('order_items', l.orders.flatMap((o) => o.items))
          this.putBack('order_events', l.orders.flatMap((o) => o.events))
          break
        }
        case 'end': {
          const [{ n }] = this.rows<{ n: number }>('SELECT COUNT(*) AS n FROM orders')
          if (n !== l.orders) throw invalid(`กู้ออเดอร์ได้ ${n} จาก ${l.orders} รายการ ยังไม่ครบ`)
          this.run('UPDATE shop_settings SET restoring = NULL')
          this.updateSettings(l.settings)
          break
        }
        default:
          throw invalid('ไฟล์สำรองเสียหาย')
      }
    })
  }
  private putBack(table: string, rows: Row[]) {
    const known = new Set(this.rows<{ name: string }>(`PRAGMA table_info(${table})`).map((c) => c.name))
    for (const row of rows) {
      const cols = Object.keys(row)
      // Column names go into the SQL, so only this table's own. One that an older backup lacks gets its default.
      if (!cols.every((c) => known.has(c))) throw invalid('ไฟล์สำรองเสียหาย')
      this.run(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${marks(cols)}) ON CONFLICT DO NOTHING`, ...Object.values(row))
    }
  }

  // ---- background work ----

  /** PromptPay orders still unpaid after their deadline. */
  staleOrders(): string[] {
    return this.rows<{ id: string }>(
      `SELECT id FROM orders WHERE status = 'PENDING_PAYMENT' AND pay_by <= ? ORDER BY pay_by LIMIT 100`, this.now(),
    ).map((r) => r.id)
  }

  /** Queues one message per owner about open orders nobody acknowledged in time. Each order counts once. */
  alertUnseen(afterMs: number, owners: string[]): number {
    if (owners.length === 0) return 0
    return this.tx(() => {
      const missed = this.rows<{ id: string; order_no: string; created_at: number; claimed_at: number | null }>(
        `SELECT id, order_no, created_at, claimed_at FROM orders
         WHERE seen_at IS NULL AND shop_alerted_at IS NULL AND status IN ('PENDING_PAYMENT', 'CONFIRMED') AND COALESCE(claimed_at, created_at) <= ?
         ORDER BY created_at`, this.now() - afterMs)
      if (missed.length === 0) return 0
      for (const o of missed) this.run('UPDATE orders SET shop_alerted_at = ? WHERE id = ?', this.now(), o.id)
      const msg = unseenAlert(missed)
      for (const owner of owners) this.notify(owner, msg)
      return missed.length
    })
  }

  private notify(userId: string, message: string, order?: { id: string; about: Status | 'DENIED' }, delayMs = 0) {
    this.run(
      `INSERT INTO notifications (id, order_id, about, line_user_id, message, next_attempt_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      crypto.randomUUID(), order?.id ?? null, order?.about ?? null, userId, message, this.now() + delayMs, this.now())
  }

  /** Messages due now. The attempt is counted before sending, so a crash cannot retry forever. */
  takeNotifications(limit: number): Notification[] {
    const due = this.rows<{ id: string }>(
      `SELECT id FROM notifications WHERE status = 'PENDING' AND next_attempt_at <= ? ORDER BY next_attempt_at LIMIT ?`,
      this.now(), limit)
    return due.map(({ id }) => this.rows<Notification>(
      `UPDATE notifications SET attempts = attempts + 1, next_attempt_at = ? WHERE id = ?
       RETURNING id, line_user_id, message, attempts`, this.now() + 60_000, id)[0])
  }
  notificationSent(id: string) {
    this.run(`UPDATE notifications SET status = 'SENT', last_error = NULL WHERE id = ?`, id)
  }
  /** Tries again at retryAt, or gives up when it is null. */
  notificationFailed(id: string, error: string, retryAt: number | null) {
    this.run(`UPDATE notifications SET status = ?, last_error = ?, next_attempt_at = COALESCE(?, next_attempt_at) WHERE id = ?`,
      retryAt === null ? 'FAILED' : 'PENDING', error, retryAt, id)
  }

  /** When the next piece of background work is due, or null for none. */
  nextDue(alertAfterMs: number, alerts: boolean): number | null {
    const min = (sql: string) => this.rows<{ t: number | null }>(sql)[0].t
    const unseen = alerts
      ? min(`SELECT MIN(COALESCE(claimed_at, created_at)) AS t FROM orders
             WHERE seen_at IS NULL AND shop_alerted_at IS NULL AND status IN ('PENDING_PAYMENT', 'CONFIRMED')`)
      : null
    const due = [
      min(`SELECT MIN(pay_by) AS t FROM orders WHERE status = 'PENDING_PAYMENT'`),
      unseen === null ? null : unseen + alertAfterMs,
      min(`SELECT MIN(next_attempt_at) AS t FROM notifications WHERE status = 'PENDING'`),
      min('SELECT MIN(ring_at) AS t FROM orders WHERE ring_at IS NOT NULL AND EXISTS (SELECT 1 FROM push_devices WHERE gone = 0)'), // the same devices as takeRings
      min('SELECT MIN(next_at) AS t FROM start_rings'),
    ].filter((t) => t !== null)
    return due.length ? Math.min(...due) : null
  }

  /** False when LINE delivered this event before. */
  firstWebhookEvent(id: string): boolean {
    return this.rows('INSERT INTO webhook_events (event_id, received_at) VALUES (?, ?) ON CONFLICT DO NOTHING RETURNING event_id',
      id, this.now()).length === 1
  }

  /** Drops bookkeeping nobody will look at again. Orders are kept. */
  private cleanUp() {
    const day = 86_400_000
    this.run('DELETE FROM webhook_events WHERE received_at < ?', this.now() - 7 * day)
    this.run(`DELETE FROM notifications WHERE status = 'SENT' AND created_at < ?`, this.now() - 30 * day)
    this.run('DELETE FROM pin_fails WHERE at < ?', this.now() - day)
    this.run('DELETE FROM push_devices WHERE gone = 1 AND added_at < ?', this.now() - 30 * day)
  }

  // ---- PIN guesses ----

  /**
   * Takes one guess from this address's budget before the PIN is checked, so
   * many requests at once cannot slip through. False when it is used up: 5
   * wrong guesses, then one more every 12 seconds. A right PIN is refunded, so
   * someone guessing from another address never locks the shop out. It is
   * stored, because the object can be put to sleep at any time.
   */
  takeGuess(key: string): boolean {
    const left = this.guessesLeft(key)
    if (left < 1) return false
    this.saveGuesses(key, left - 1)
    return true
  }
  refundGuess(key: string) {
    this.saveGuesses(key, Math.min(this.guessesLeft(key) + 1, 5))
  }
  private guessesLeft(key: string): number {
    const [f] = this.rows<{ tokens: number; at: number }>('SELECT tokens, at FROM pin_fails WHERE key = ?', key)
    return f ? Math.min(5, f.tokens + (this.now() - f.at) / 12_000) : 5
  }
  private saveGuesses(key: string, left: number) {
    if (left >= 5) this.run('DELETE FROM pin_fails WHERE key = ?', key)
    else this.run('INSERT OR REPLACE INTO pin_fails (key, tokens, at) VALUES (?, ?, ?)', key, left, this.now())
  }
}
