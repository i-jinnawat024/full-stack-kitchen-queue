// The Worker: HTTP, logins and input checks. The orders themselves live in the
// Shop object (shop.ts), which handles one request at a time.
import {
  clientKey, cookieOf, sameSecret, SESSION_TTL, sessionCookie, sessionLeft, signSession, type SessionKind,
} from './auth'
import { loadConfig, PAY_WITHIN_MS, type Config, type Env } from './config'
import { checkPhoto, DomainError, invalid, isStatus, MAX_PHOTO_BYTES, notFound, PERIODS, type CartLine, type MenuInput, type Settings } from './domain'
import { chatReply, reply, validSignature, verifyIdToken, type LineEvent, type LineUser } from './line'
import { isDevice, newPushKeys, send } from './push'
import type { Result, ShopMethod } from './shop'
import type { MyOrder, Order, Store } from './store'

export { Shop } from './shop'

interface Ctx {
  req: Request
  env: Env
  cfg: Config
  exec: ExecutionContext
  id: string // {id} from the path
  user: string // the customer's LINE user ID, on customer routes
  userName: string
  headers: Headers // sent with the answer
  epoch: string // part of the login keys: changes when the owner sets a new PIN
}
type Handler = (c: Ctx) => Promise<Response>

// ---- answers ----

const json = (body: unknown, status = 200) => Response.json(body, { status })
const noContent = () => new Response(null, { status: 204 })
const fail = (status: number, code: string, message: string) => new DomainError(status, code, message)
const badJson = () => fail(400, 'bad_json', 'ข้อมูลที่ส่งมาไม่ถูกต้อง')

const iso = (ms: number | null) => (ms === null ? undefined : new Date(ms).toISOString())
const orderJson = ({ line_user_id: _, idempotency_key: __, pay_qr: ___, ...o }: Omit<Order, 'ready_notice'>) => ({
  ...o,
  pay_by: iso(o.pay_by),
  paid_at: iso(o.paid_at),
  claimed_at: iso(o.claimed_at),
  denied_at: iso(o.denied_at),
  seen_at: iso(o.seen_at),
  pickup_at: iso(o.pickup_at),
  created_at: iso(o.created_at),
  updated_at: iso(o.updated_at),
})
/** The customer's own view: with the key of the cart it came from, and the PromptPay QR while it waits for payment. */
const customerJson = ({ ready_notice: _, ...o }: Omit<MyOrder, 'ahead'> & { ahead?: number }) => ({
  ...orderJson(o),
  idempotency_key: o.idempotency_key,
  pay_qr: o.pay_qr,
})

// ---- the shop object ----

const shopStub = (env: Env) => env.SHOP.getByName('shop', { locationHint: 'apac' })

/** Calls one method of the Store inside the shop object. A refusal is thrown here as the DomainError it was there. */
async function shop<M extends ShopMethod>(c: Ctx, method: M, ...args: Parameters<Store[M]>): Promise<ReturnType<Store[M]>> {
  const r = (await shopStub(c.env).call(method, args)) as Result
  if ('refused' in r) throw fail(r.refused.status, r.refused.code, r.refused.message)
  return r.ok as ReturnType<Store[M]>
}

// ---- input ----

const MAX_BACKUP_LINE = 16 * 1024 * 1024 // 200 orders, each as long as an order can be

async function readBody(req: Request, limit: number): Promise<Uint8Array> {
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of req.body ?? []) {
    size += chunk.byteLength
    if (size > limit) throw badJson()
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

type Check = (v: unknown) => boolean
const is = {
  string: (v: unknown) => typeof v === 'string',
  int: (v: unknown) => Number.isSafeInteger(v),
  time: (v: unknown) => typeof v === 'string' && /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(v) && !Number.isNaN(Date.parse(v)),
  bool: (v: unknown) => typeof v === 'boolean',
  strings: (v: unknown) => Array.isArray(v) && v.every(is.string),
  ints: (v: unknown) => Array.isArray(v) && v.every(is.int),
  objects: (shape: Record<string, Check>) => (v: unknown) => Array.isArray(v) && v.every((x) => fits(x, shape)),
}
/** Whether v has only these fields, each absent, null or right. Unknown ones are refused, so a typo shows up. */
const fits = (v: unknown, shape: Record<string, Check>): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) &&
  Object.entries(v).every(([k, x]) => Object.hasOwn(shape, k) && (x === null || shape[k](x)))

async function input<T>(req: Request, shape: Record<string, Check>): Promise<{ [K in keyof T]?: T[K] | null }> {
  let v: unknown
  try {
    v = JSON.parse(new TextDecoder().decode(await readBody(req, 64 * 1024)))
  } catch {
    throw badJson()
  }
  if (!fits(v, shape)) throw badJson()
  return v as { [K in keyof T]?: T[K] | null }
}

const menuInput = async (req: Request): Promise<MenuInput> => {
  const b = await input<MenuInput>(req, {
    name: is.string, price_satang: is.int, options: is.strings, daily_limit: is.int,
  })
  return {
    name: b.name ?? '', price_satang: b.price_satang ?? 0, options: b.options ?? [],
    daily_limit: b.daily_limit ?? null,
  }
}
const menuId = (c: Ctx) => {
  if (!/^\d{1,15}$/.test(c.id)) throw notFound()
  return Number(c.id)
}

// ---- who is asking ----

const customer = (h: Handler): Handler => async (c) => {
  const who = await customerOf(c)
  if (who) [c.user, c.userName] = [who.userId, who.name]
  if (!c.user) throw fail(401, 'unauthorized', 'กรุณาเปิดผ่าน LINE ใหม่อีกครั้ง')
  return h(c)
}
async function customerOf({ req, cfg }: Ctx): Promise<LineUser | null> {
  const devUser = req.headers.get('X-Dev-User')
  if (cfg.dev && devUser) return { userId: `dev:${devUser}`, name: devUser }
  const token = /^Bearer (.+)$/.exec(req.headers.get('Authorization') ?? '')?.[1]
  if (!token || !cfg.loginChannelId) return null
  try {
    return await verifyIdToken(token, cfg.loginChannelId)
  } catch (e) {
    // LINE is down, which says nothing about the customer. A 401 would tell them to log in again.
    console.error('verify LINE login', String(e))
    throw fail(503, 'line_unavailable', 'ติดต่อ LINE ไม่ได้ชั่วคราว ลองใหม่อีกครั้ง')
  }
}

const nowSec = () => Math.floor(Date.now() / 1000)
const keyOf = ({ cfg, epoch }: Ctx, kind: SessionKind) => cfg.sessionKeys[kind] + (epoch && `:${epoch}`)
const left = (c: Ctx, kind: SessionKind) =>
  sessionLeft(keyOf(c, kind), kind, cookieOf(c.req, `${kind}_session`), nowSec())
const startSession = (c: Ctx, kind: SessionKind) =>
  c.headers.append('Set-Cookie', sessionCookie(c.req, kind, signSession(keyOf(c, kind), kind, nowSec() + SESSION_TTL), SESSION_TTL))
const endSession = (c: Ctx, kind: SessionKind) => c.headers.append('Set-Cookie', sessionCookie(c.req, kind, '', 0))
const isOwner = (c: Ctx) => left(c, 'owner') > 0

const staff = (h: Handler): Handler => async (c) => {
  if (cookieOf(c.req, 'shop_session')) c.epoch = await shop(c, 'sessionEpoch')
  const secs = left(c, 'shop')
  if (!secs) throw fail(401, 'unauthorized', 'กรุณาใส่ PIN ร้าน')
  // The kitchen screen asks all day. Renew it past half its life: it must
  // never drop to the PIN page, silent, in the middle of a shift.
  if (secs < SESSION_TTL / 2) {
    startSession(c, 'shop')
    if (isOwner(c)) startSession(c, 'owner')
  }
  return h(c)
}
/** Only who logged in with the owner's PIN: staff should not change prices by accident. */
const owner = (h: Handler): Handler => staff(async (c) => {
  if (!isOwner(c)) throw fail(403, 'owner_required', 'ต้องเข้าด้วย PIN เจ้าของร้าน')
  return h(c)
})

const deployedPins = ({ cfg }: Ctx) => ({ shop: cfg.shopPin, owner: cfg.ownerPin })
/** Runs something that checks a PIN. A wrong one was one of this address's few guesses. */
async function guess<T>(c: Ctx, check: () => Promise<T>): Promise<T> {
  const key = `shop:${clientKey(c.req)}`
  if (!(await shop(c, 'takeGuess', key))) throw fail(429, 'rate_limited', 'ลองบ่อยเกินไป รอสักครู่')
  let wrong = false
  try {
    return await check()
  } catch (e) {
    wrong = e instanceof DomainError && e.code === 'wrong_pin'
    throw e
  } finally {
    if (!wrong) await shop(c, 'refundGuess', key)
  }
}

/** One login for everybody: the PIN says who it is. */
const login: Handler = async (c) => {
  const { pin } = await input<{ pin: string }>(c.req, { pin: is.string })
  const role = await guess(c, async () => {
    const role = await shop(c, 'pinRole', pin ?? '', deployedPins(c))
    if (!role) throw fail(401, 'wrong_pin', 'PIN ไม่ถูกต้อง')
    return role
  })
  c.epoch = await shop(c, 'sessionEpoch')
  startSession(c, 'shop')
  if (role === 'owner') startSession(c, 'owner')
  else endSession(c, 'owner') // staff taking over the owner's screen
  return noContent()
}
const logout: Handler = async (c) => {
  endSession(c, 'shop')
  endSession(c, 'owner')
  return noContent()
}
const shopStatus = async (c: Ctx) => {
  const s = await shop(c, 'shopStatus')
  return { ...s, pickup_until: iso(s.pickup_until) }
}
const shopSettings = async (c: Ctx) => json({
  ...(await shopStatus(c)), is_owner: isOwner(c),
  ...(isOwner(c) && { backup_at: iso(await shop(c, 'backupAt')), promptpay_id: await shop(c, 'promptPayId') }),
})

/** PINs and the PromptPay number, changed without a deploy. */
const updateAccess: Handler = async (c) => {
  const b = await input<{ owner_pin: string; new_shop_pin: string; new_owner_pin: string; promptpay_id: string }>(c.req, {
    owner_pin: is.string, new_shop_pin: is.string, new_owner_pin: is.string, promptpay_id: is.string,
  })
  const change = { newShopPin: b.new_shop_pin ?? undefined, newOwnerPin: b.new_owner_pin ?? undefined, promptPayId: b.promptpay_id ?? undefined }
  if (Object.values(change).every((v) => v === undefined)) throw invalid('nothing to change')
  const { loggedOut } = await guess(c, () => shop(c, 'updateAccess', { ownerPin: b.owner_pin ?? '', ...change }, deployedPins(c)))
  const res = await shopSettings(c) // still by the old login
  if (loggedOut) { // everyone but this screen
    c.epoch = await shop(c, 'sessionEpoch')
    startSession(c, 'shop')
    startSession(c, 'owner')
  }
  return res
}

// ---- notifications on the shop's devices ----

const pushKeys = async (c: Ctx) => (await shop(c, 'pushKeys')) ?? shop(c, 'keepPushKeys', await newPushKeys())
const addDevice: Handler = async (c) => {
  const b = await input<{ endpoint: string; p256dh: string; auth: string; only_if_room: boolean }>(c.req, {
    endpoint: is.string, p256dh: is.string, auth: is.string, only_if_room: is.bool,
  })
  const device = { endpoint: b.endpoint ?? '', p256dh: b.p256dh ?? '', auth: b.auth ?? '', origin: new URL(c.req.url).origin }
  if (!isDevice(device)) throw invalid('เบราว์เซอร์นี้รับแจ้งเตือนไม่ได้')
  await shop(c, 'addPushDevice', device, b.only_if_room ?? false)
  return noContent()
}
const endpointOf = async (c: Ctx) => (await input<{ endpoint: string }>(c.req, { endpoint: is.string })).endpoint ?? ''
const testDevice: Handler = async (c) => {
  const endpoint = await endpointOf(c)
  const device = (await shop(c, 'pushDevices')).find((d) => d.endpoint === endpoint)
  const failed = fail(502, 'push_failed', 'ส่งแจ้งเตือนไปเครื่องนี้ไม่ได้ ปิดสวิตช์แล้วเปิดใหม่อีกครั้ง')
  if (!device) throw failed
  let there = false
  try {
    there = await send(device, await pushKeys(c), { kind: 'test', title: 'แจ้งเตือนใช้ได้แล้ว', body: 'ออเดอร์ใหม่จะขึ้นแบบนี้ แม้เปิดแอปอื่นอยู่' })
  } catch (e) {
    console.warn('test notification failed', String(e))
    throw failed
  }
  if (!there) {
    await shop(c, 'pushDeviceGone', endpoint)
    throw failed
  }
  return noContent()
}

// ---- routes ----

const createOrder: Handler = async (c) => {
  // The page makes one key per cart. Sending it again (double tap, retry after
  // a timeout) returns the first order instead of making another.
  const key = c.req.headers.get('Idempotency-Key') ?? ''
  if (key.length < 8 || key.length > 100) {
    throw fail(400, 'idempotency_key', 'missing or bad Idempotency-Key header')
  }
  const b = await input<{
    items: Partial<CartLine>[]; note: string; payment_method: string; expected_total_satang: number; pickup_at: string
  }>(c.req, {
    items: is.objects({ menu_item_id: is.int, qty: is.int, options: is.strings }),
    note: is.string, payment_method: is.string, expected_total_satang: is.int,
    pickup_at: is.time,
  })
  const payment = b.payment_method || 'cash'
  if (payment !== 'cash' && payment !== 'promptpay') throw invalid('วิธีชำระเงินไม่ถูกต้อง')

  const { order, created } = await shop(c, 'createOrder', {
    userId: c.user, userName: c.userName, key, note: b.note ?? '', payment, payWithinMs: PAY_WITHIN_MS,
    lines: (b.items ?? []).map((l) => ({ menu_item_id: l.menu_item_id ?? 0, qty: l.qty ?? 0, options: l.options ?? [] })),
    expectedTotal: b.expected_total_satang ?? undefined,
    pickupAt: b.pickup_at ? Date.parse(b.pickup_at) : undefined,
  })
  return json(customerJson(order), created ? 201 : 200)
}

/** The whole shop as one file, a JSON object per line. Sent as it is read, so its size does not matter. */
async function* backupLines(c: Ctx): AsyncGenerator<string> {
  const { header, menu, photos, until } = await shop(c, 'backupStart')
  yield header
  for (const id of photos) yield await shop(c, 'backupPhoto', id) // before the dishes that point at them
  yield menu
  let count = 0
  for (let after = 0; ;) {
    const page = await shop(c, 'backupOrders', after, until)
    if (page.count === 0) break
    yield page.text
    count += page.count
    after = page.last
  }
  yield await shop(c, 'backupEnd', count)
}
const backup: Handler = async (c) => {
  const lines = backupLines(c)
  const first = await lines.next() // a refusal must still be an error answer, not a broken file
  const encoder = new TextEncoder()
  const body = new ReadableStream<Uint8Array>({
    start: (out) => out.enqueue(encoder.encode(first.value as string)),
    async pull(out) {
      const { value, done } = await lines.next()
      if (done) out.close()
      else out.enqueue(encoder.encode(value))
    },
  })
  const day = new Date(Date.now() + 7 * 3_600_000).toISOString().slice(0, 10)
  return new Response(body, {
    headers: { 'Content-Type': 'application/jsonl', 'Content-Disposition': `attachment; filename="shop-backup-${day}.jsonl"` },
  })
}

const webhook: Handler = async (c) => {
  if (!c.cfg.channelSecret) throw fail(503, 'not_configured', 'LINE_CHANNEL_SECRET is not set')
  const body = await readBody(c.req, 1024 * 1024)
  if (!validSignature(c.cfg.channelSecret, body, c.req.headers.get('X-Line-Signature') ?? '')) {
    throw fail(401, 'bad_signature', 'invalid signature')
  }
  let events: LineEvent[]
  try {
    events = (JSON.parse(new TextDecoder().decode(body)) as { events?: LineEvent[] }).events ?? []
  } catch {
    throw badJson()
  }
  // LINE gets its 200 at once; the answers go out afterwards.
  c.exec.waitUntil(Promise.all(events.map((ev) => answerChat(c, ev))))
  return new Response(null, { status: 200 })
}
async function answerChat(c: Ctx, ev: LineEvent) {
  const text = chatReply(ev, c.cfg.liffUrl)
  if (!text || !ev.replyToken) return
  try {
    // Remember the event first: a missed answer is better than a double one.
    if (ev.webhookEventId && !(await shop(c, 'firstWebhookEvent', ev.webhookEventId))) return
    if (c.cfg.accessToken) await reply(c.cfg.accessToken, ev.replyToken, text)
    else console.log(`LINE reply (no token, not sent): ${text}`)
  } catch (e) {
    console.warn('LINE reply failed', String(e))
  }
}

const routes: Record<string, Handler> = {
  'GET /healthz': async (c) => {
    await shop(c, 'settings') // proves the database answers
    return json({ status: 'ok' })
  },
  'POST /webhook/line': webhook,

  // Customers (LIFF page)
  'GET /api/menu': async (c) => json({ items: await shop(c, 'menuForCustomers') }),
  'GET /api/photos/{id}': async (c) => {
    const data = await shop(c, 'photo', c.id)
    // Kept by the phone for good, so each customer asks for each photo once: every request counts against the free plan.
    c.headers.set('Cache-Control', 'public, max-age=31536000, immutable')
    return new Response(data, { headers: { 'Content-Type': 'image/jpeg', 'X-Content-Type-Options': 'nosniff' } })
  },
  'GET /api/status': async (c) => json({
    ...(await shopStatus(c)),
    pay_within_secs: PAY_WITHIN_MS / 1000,
  }),
  'POST /api/orders': customer(createOrder),
  'GET /api/orders/mine': customer(async (c) =>
    json({ orders: (await shop(c, 'ordersOf', c.user)).map((o) => customerJson(o)) })),
  'GET /api/orders/history': customer(async (c) => {
    const before = new URL(c.req.url).searchParams.get('before') || undefined
    const { orders, more } = await shop(c, 'historyOf', c.user, before)
    return json({ orders: orders.map((o) => customerJson(o)), more })
  }),
  'GET /api/orders/{id}': customer(async (c) => {
    const o = await shop(c, 'getOrder', c.id)
    if (o.line_user_id !== c.user) throw notFound() // looks exactly like a missing order
    return json(customerJson(o))
  }),
  'POST /api/orders/{id}/cancel': customer(async (c) =>
    json(customerJson(await shop(c, 'transition', c.id, 'CANCELLED', { kind: 'customer', userId: c.user })))),

  'POST /api/orders/{id}/paid': customer(async (c) =>
    json(customerJson(await shop(c, 'claimPaid', c.id, c.user)))),

  // Kitchen screen
  'POST /api/shop/login': login,
  'DELETE /api/shop/login': logout,
  'GET /api/shop/stream': staff(async (c) => {
    if (c.req.headers.get('Upgrade') !== 'websocket') throw fail(426, 'websocket_only', 'expected a WebSocket')
    return shopStub(c.env).fetch(c.req)
  }),
  'GET /api/shop/orders': staff(async (c) => json({ orders: (await shop(c, 'activeOrders')).map(orderJson) })),
  'GET /api/shop/orders/expired': staff(async (c) => json({ orders: (await shop(c, 'expiredOrders')).map(orderJson) })),
  'POST /api/shop/orders/{id}/not-paid': staff(async (c) => json(orderJson(await shop(c, 'denyPaid', c.id, PAY_WITHIN_MS)))),
  'PATCH /api/shop/orders/{id}': staff(async (c) => {
    const { status } = await input<{ status: string }>(c.req, { status: is.string })
    if (!status || !isStatus(status)) throw fail(409, 'invalid_transition', 'ไม่รู้จักสถานะนี้')
    return json(orderJson(await shop(c, 'transition', c.id, status, { kind: 'shop' })))
  }),
  'POST /api/shop/orders/{id}/seen': staff(async (c) => json(orderJson(await shop(c, 'markSeen', c.id)))),
  'GET /api/shop/settings': staff(shopSettings),
  'PATCH /api/shop/settings': staff(async (c) => {
    const b = await input<Settings>(c.req, { accepting_orders: is.bool, open_minute: is.int, close_minute: is.int, pickup_on: is.bool, pickup_lead: is.int })
    const patch = Object.fromEntries(Object.entries(b).filter(([, v]) => v !== null)) as Partial<Settings>
    if (Object.keys(patch).length === 0) throw invalid('nothing to change')
    await shop(c, 'updateSettings', patch)
    return shopSettings(c)
  }),
  'GET /api/shop/push': staff(async (c) => json({ public_key: (await pushKeys(c)).publicKey })),
  'PUT /api/shop/push': staff(addDevice),
  'DELETE /api/shop/push': staff(async (c) => {
    await shop(c, 'removePushDevice', await endpointOf(c))
    return noContent()
  }),
  'POST /api/shop/push/renew': staff(async (c) => json({ device: await shop(c, 'renewPushDevice', await endpointOf(c)) })),
  'POST /api/shop/push/test': staff(testDevice),
  'GET /api/shop/menu': staff(async (c) =>
    json({ items: await shop(c, 'menuForShop'), is_owner: isOwner(c) })),
  'PATCH /api/shop/menu/{id}': staff(async (c) => {
    const { is_available } = await input<{ is_available: boolean }>(c.req, { is_available: is.bool })
    if (typeof is_available !== 'boolean') throw invalid('is_available is required')
    return json(await shop(c, 'setAvailable', menuId(c), is_available))
  }),

  // Owner
  'PATCH /api/shop/access': owner(updateAccess),
  'GET /api/shop/sales': owner(async (c) => {
    const q = new URL(c.req.url).searchParams
    const period = PERIODS.find((p) => p === (q.get('period') ?? 'day'))
    if (!period) throw invalid('period must be day, week or month')
    return json(await shop(c, 'sales', period, q.get('date') ?? undefined))
  }),
  'GET /api/shop/backup': async (c) => {
    const key = /^Bearer (.+)$/.exec(c.req.headers.get('Authorization') ?? '')?.[1]
    return (key && c.cfg.backupKey && sameSecret(key, c.cfg.backupKey) ? backup : owner(backup))(c)
  },
  'POST /api/shop/restore': owner(async (c) => {
    const b = await input<{ version: number; at: number; replace: boolean }>(c.req, { version: is.int, at: is.int, replace: is.bool })
    if (!b.version || !b.at) throw badJson()
    return json(await shop(c, 'restoreStart', b.version, b.at, b.replace ?? false))
  }),
  'POST /api/shop/restore/line': owner(async (c) => {
    await shop(c, 'restoreLine', new TextDecoder().decode(await readBody(c.req, MAX_BACKUP_LINE)))
    return noContent()
  }),
  'POST /api/shop/menu': owner(async (c) => json(await shop(c, 'createMenuItem', await menuInput(c.req)), 201)),
  'PUT /api/shop/menu/{id}': owner(async (c) =>
    json(await shop(c, 'updateMenuItem', menuId(c), await menuInput(c.req)))),
  'DELETE /api/shop/menu/{id}': owner(async (c) => json(await shop(c, 'setDeleted', menuId(c), true))),
  'POST /api/shop/menu/{id}/restore': owner(async (c) => json(await shop(c, 'setDeleted', menuId(c), false))),
  'PUT /api/shop/menu/{id}/photo': owner(async (c) => {
    const data = await readBody(c.req, MAX_PHOTO_BYTES)
    checkPhoto(data)
    return json(await shop(c, 'setPhoto', menuId(c), new Uint8Array(data).buffer))
  }),
  'DELETE /api/shop/menu/{id}/photo': owner(async (c) => json(await shop(c, 'setPhoto', menuId(c), null))),
  'PUT /api/shop/menu-order': owner(async (c) => {
    const { ids } = await input<{ ids: number[] }>(c.req, { ids: is.ints })
    await shop(c, 'reorderMenu', ids ?? [])
    return noContent()
  }),
}

/** Finds the route. An {id} is always the path's third part for customers, the fourth for the shop. */
function match(method: string, path: string): { handler?: Handler; id: string } {
  const exact = routes[`${method} ${path}`]
  if (exact) return { handler: exact, id: '' }
  const parts = path.split('/')
  const at = parts[2] === 'shop' ? 4 : 3
  const id = parts[at] ?? ''
  if (!/^[\w-]{1,64}$/.test(id)) return { id }
  parts[at] = '{id}'
  return { handler: routes[`${method} ${parts.join('/')}`], id }
}

const isLocal = (host: string) => host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host.endsWith('.localhost')

export default {
  async fetch(req, env, exec): Promise<Response> {
    const url = new URL(req.url)
    const headers = new Headers({ 'Cache-Control': 'no-store' })
    let res: Response
    try {
      const { handler, id } = match(req.method, url.pathname)
      if (!handler) throw fail(404, 'not_found', 'no such endpoint')
      const cfg = loadConfig(env)
      // Dev mode lets anyone be any customer. Even if it is switched on by
      // mistake, a public address refuses to work rather than accept that.
      if (cfg.dev && !isLocal(url.hostname)) cfg.problems.push('DEV_AUTH (must not be set on a public address)')
      if (cfg.problems.length) {
        throw fail(503, 'not_configured', `Fix these in secrets.env and deploy again: ${cfg.problems.join(', ')}`)
      }
      res = await handler({ req, env, cfg, exec, id, user: '', userName: '', headers, epoch: '' })
    } catch (e) {
      if (e instanceof DomainError) {
        res = json({ error: { code: e.code, message: e.message } }, e.status)
      } else {
        console.error(req.method, url.pathname, e)
        res = json({ error: { code: 'internal', message: 'เกิดข้อผิดพลาด ลองใหม่อีกครั้ง' } }, 500)
      }
    }
    if (res.status === 101) return res // a WebSocket's headers are already on their way
    for (const [k, v] of headers) res.headers.append(k, v)
    return res
  },
} satisfies ExportedHandler<Env>
