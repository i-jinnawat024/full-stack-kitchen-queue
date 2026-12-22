import { createHash, createHmac, timingSafeEqual } from 'node:crypto'

// Kinds are part of the signature, so a shop session can never pass as an owner session.
export type SessionKind = 'shop' | 'owner'

export const SHOP_TTL = 12 * 3600 // seconds
export const OWNER_TTL = 15 * 60 // the kitchen tablet is shared, so owner rights on it end soon by themselves

const mac = (secret: string, kind: SessionKind, exp: string) =>
  createHmac('sha256', secret).update(`${kind}:${exp}`).digest('hex')
const sha256 = (s: string) => createHash('sha256').update(s).digest()

/** Same time whatever the input and its length, so it says nothing about the secret. */
export const sameSecret = (a: string, b: string) => timingSafeEqual(sha256(a), sha256(b))

/** "<expiry>.<signature>": nothing to store, the signature proves we issued it. */
export function signSession(secret: string, kind: SessionKind, exp: number): string {
  return `${exp}.${mac(secret, kind, String(exp))}`
}

/** Seconds the session has left; 0 when it is missing, forged or over. */
export function sessionLeft(secret: string, kind: SessionKind, value: string | undefined, nowSec: number): number {
  const [exp, sig] = (value ?? '').split('.')
  if (!sig || !sameSecret(sig, mac(secret, kind, exp))) return 0
  return Math.max(Number(exp) - nowSec, 0) || 0
}

export function cookieOf(req: Request, name: string): string | undefined {
  for (const part of (req.headers.get('Cookie') ?? '').split(';')) {
    const [k, v] = part.trim().split('=', 2)
    if (k === name) return v
  }
}

/** HttpOnly: scripts on the page cannot read it. */
export const sessionCookie = (req: Request, kind: SessionKind, value: string, maxAge: number) =>
  `${kind}_session=${value}; Path=/api/shop; Max-Age=${maxAge}; HttpOnly; SameSite=Lax` +
  (new URL(req.url).protocol === 'https:' ? '; Secure' : '')

/**
 * Who a wrong PIN is charged to. Cloudflare sets CF-Connecting-IP itself, so a
 * client cannot forge it. One IPv6 customer owns a whole /64 and can switch
 * addresses in it for free, so those count together.
 */
export function clientKey(req: Request): string {
  const ip = req.headers.get('CF-Connecting-IP') ?? 'unknown'
  if (!ip.includes(':')) return ip
  const v4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip)
  if (v4) return v4[1]
  const [head, tail] = ip.toLowerCase().split('::')
  const left = head ? head.split(':') : []
  const right = tail ? tail.split(':') : []
  const groups = tail === undefined ? left : [...left, ...Array(Math.max(8 - left.length - right.length, 0)).fill('0'), ...right]
  return groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(':') + '::/64'
}
