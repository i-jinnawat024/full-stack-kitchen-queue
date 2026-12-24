// The shop: a single Durable Object holding the database, the connections of
// the kitchen screens, and an alarm that does whatever is due next.
import { DurableObject } from 'cloudflare:workers'
import { loadConfig, type Env } from './config'
import { DomainError } from './domain'
import { backoffMs, isReachable, isRetryable, push } from './line'
import { send, type Device, type PushKeys, type PushMessage } from './push'
import { Store, type Notification } from './store'

const MAX_ATTEMPTS = 5
const PUSHES_PER_ALARM = 20 // two requests each, and the free plan allows 50 per run; the rest go in the next one

/** What the Worker may ask for. */
export type ShopMethod =
  | 'createOrder' | 'transition' | 'markSeen' | 'getOrder' | 'ordersOf' | 'historyOf' | 'claimPaid' | 'denyPaid' | 'expiredOrders' | 'activeOrders'
  | 'sales' | 'shopStatus' | 'settings' | 'updateSettings'
  | 'menuForCustomers' | 'menuForShop' | 'setAvailable' | 'createMenuItem' | 'updateMenuItem' | 'setDeleted' | 'reorderMenu' | 'setPhoto' | 'photo'
  | 'backupStart' | 'backupPhoto' | 'backupOrders' | 'backupEnd' | 'backupAt' | 'restoreStart' | 'restoreLine'
  | 'firstWebhookEvent' | 'takeGuess' | 'refundGuess'
  | 'promptPayId' | 'pinRole' | 'sessionEpoch' | 'updateAccess'
  | 'pushKeys' | 'keepPushKeys' | 'pushDevices' | 'addPushDevice' | 'renewPushDevice' | 'pushDeviceGone' | 'removePushDevice'
// These change what the kitchen board shows.
const CHANGES_BOARD: ShopMethod[] = ['createOrder', 'transition', 'markSeen', 'claimPaid', 'denyPaid', 'updateSettings', 'updateAccess', 'restoreStart', 'restoreLine']

export type Result = { ok: unknown } | { refused: { status: number; code: string; message: string } }

export class Shop extends DurableObject<Env> {
  clock = () => Date.now() // tests set it
  readonly store: Store

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    this.store = new Store(ctx.storage, () => this.clock(), () => loadConfig(env).promptPayId)
    this.store.migrate()
    // Answered without waking the object, which keeps an idle kitchen screen free.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'))
  }

  async call(method: ShopMethod, args: unknown[]): Promise<Result> {
    let ok: unknown
    try {
      ok = (this.store[method] as (...a: unknown[]) => unknown)(...args)
    } catch (e) {
      if (e instanceof DomainError) return { refused: { status: e.status, code: e.code, message: e.message } }
      throw e
    }
    if (CHANGES_BOARD.includes(method)) this.tellScreens()
    // After every call, reads too: the kitchen screen asks every few seconds,
    // so even an alarm that got lost somehow is soon set again.
    await this.schedule()
    return { ok }
  }

  /** A kitchen screen connecting. The Worker has already checked its session. */
  async fetch(): Promise<Response> {
    const { 0: client, 1: server } = new WebSocketPair()
    this.ctx.acceptWebSocket(server) // lets the object sleep while the screen stays connected
    return new Response(null, { status: 101, webSocket: client })
  }

  webSocketMessage() {}
  webSocketClose(ws: WebSocket, code: number) {
    ws.close(code === 1005 || code === 1006 ? 1000 : code)
  }

  /** Only says "something changed"; the screen then loads the list, so a lost signal cannot lose an order. */
  private tellScreens() {
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send('changed')
      } catch {
        // already gone; it reconnects and reloads by itself
      }
    }
  }

  private async schedule() {
    const cfg = loadConfig(this.env)
    const due = this.store.nextDue(cfg.alertAfterMs, cfg.alertOwners.length > 0)
    if (due !== null && due !== (await this.ctx.storage.getAlarm())) await this.ctx.storage.setAlarm(due)
  }

  async alarm() {
    const cfg = loadConfig(this.env)
    const stale = this.store.staleOrders()
    for (const id of stale) this.store.transition(id, 'EXPIRED', { kind: 'system' })
    const missed = this.store.alertUnseen(cfg.alertAfterMs, cfg.alertOwners)
    if (missed) console.warn(`${missed} orders not acknowledged by the shop, owner alerted`)

    const messages = this.store.takeNotifications(PUSHES_PER_ALARM)
    const rings = this.store.takeRings()
    const devices = rings.length > 0 ? this.store.pushDevices() : []
    const keys = this.store.pushKeys()
    await Promise.all([
      ...messages.map((n) => this.deliver(n, cfg.accessToken)),
      ...devices.flatMap((d) => rings.map((r) => this.ring(d, keys, r))),
    ])
    if (stale.length > 0 || messages.length > 0) this.tellScreens() // expired orders, and whether a LINE message arrived
    await this.schedule()
  }

  /** Not tried again when it fails: the order rings again soon anyway. */
  private async ring(device: Device, keys: PushKeys | null, message: PushMessage) {
    try {
      if (keys && !(await send(device, keys, message))) this.store.pushDeviceGone(device.endpoint)
    } catch (e) {
      console.warn('notifying a device failed', new URL(device.endpoint).hostname, String(e))
    }
  }

  private async deliver(n: Notification, token: string) {
    try {
      if (token) await push(token, n.line_user_id, n.id, n.message)
      else console.log(`LINE message (no token, not sent) to ${n.line_user_id}: ${n.message}`)
      if (!token || (await isReachable(token, n.line_user_id))) this.store.notificationSent(n.id)
      else {
        console.warn(`push ${n.id} cannot arrive: blocked, or not a friend of the shop's LINE account`)
        this.store.notificationFailed(n.id, 'blocked or not a friend', null)
      }
    } catch (e) {
      const again = isRetryable(e) && n.attempts < MAX_ATTEMPTS
      console.warn(`push ${n.id} failed, attempt ${n.attempts}, will retry: ${again}`, String(e))
      this.store.notificationFailed(n.id, String(e), again ? this.clock() + backoffMs(n.attempts) : null)
    }
  }
}
