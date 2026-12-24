import { reset, runInDurableObject } from 'cloudflare:test'
import { env as rawEnv, exports } from 'cloudflare:workers'
import type { Env } from '../src/config'
import { DomainError, type CartLine, type MenuInput } from '../src/domain'
import type { Shop } from '../src/shop'
import type { CreateInput, Store } from '../src/store'

export const env = rawEnv as unknown as Env
const worker = (exports as unknown as { default: { fetch: typeof fetch } }).default

/** Milliseconds for h:m on the test day, shop time. The day is far ahead so alarms only run when a test runs them. */
export const at = (h: number, m = 0) => Date.UTC(2036, 11, 15, h - 7, m)
export const MINUTE = 60_000

export const shopStub = () => env.SHOP.getByName('shop')
export const inShop = <T>(fn: (s: Store, shop: Shop, state: DurableObjectState) => T | Promise<T>) =>
  runInDurableObject(shopStub(), (shop: Shop, state) => fn(shop.store, shop, state))

/** An empty shop at 11:00, open 10:00-20:00, where customers may choose a pickup time. */
export async function newShop() {
  await reset()
  await inShop((s, shop) => {
    shop.clock = () => at(11)
    s.updateSettings({ pickup_on: true })
  })
}

export const dish = (s: Store, over: Partial<MenuInput> = {}) =>
  s.createMenuItem({ name: 'กะเพรา', price_satang: 6000, options: ['ไม่เผ็ด'], daily_limit: null, ...over }).id

export const line = (id: number, qty: number, options: string[] = []): CartLine => ({ menu_item_id: id, qty, options })

/** One customer, one dish, paying at the shop. */
export const newOrder = (userId: string, key: string, lines: CartLine[], over: Partial<CreateInput> = {}): CreateInput => ({
  userId, key, lines, note: '', payment: 'cash', payWithinMs: 15 * MINUTE, ...over,
})

/** The refusal's code, 'ok', or the error itself when it is not a refusal. */
export function codeOf(fn: () => unknown): string {
  try {
    fn()
    return 'ok'
  } catch (e) {
    if (e instanceof DomainError) return e.code
    throw e
  }
}

export interface Req {
  method?: string
  body?: unknown
  user?: string
  cookie?: string
  ip?: string
  headers?: Record<string, string>
  origin?: string
}
export const api = (path: string, r: Req = {}) =>
  worker.fetch((r.origin ?? 'http://localhost') + path, {
    method: r.method ?? 'GET',
    body: r.body === undefined ? undefined : typeof r.body === 'string' || r.body instanceof Uint8Array ? (r.body as BodyInit) : JSON.stringify(r.body),
    headers: {
      ...(r.user && { 'X-Dev-User': r.user }),
      ...(r.cookie && { Cookie: r.cookie }),
      ...(r.ip && { 'CF-Connecting-IP': r.ip }),
      ...r.headers,
    },
  })
export const errorCode = async (res: Response) => ((await res.json()) as { error: { code: string } }).error.code
export const cookiesOf = (res: Response) => res.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ')
