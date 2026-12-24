// Web Push: the notification that reaches a kitchen tablet while another app is
// open. The contents are encrypted for the device (RFC 8291, RFC 8188) and
// signed with the shop's own key (RFC 8292), so no account anywhere is needed.
import { hkdfSync } from 'node:crypto'

/** The shop's key pair, base64url. Made once and kept in the database. */
export interface PushKeys {
  publicKey: string // the raw point; also what a browser subscribes with
  privateKey: string // the "d" of a JWK
}
export interface Device {
  endpoint: string // the browser maker's address for this device
  p256dh: string
  auth: string
  origin: string // of the shop's page; tells the push service who to contact
}
export interface PushMessage {
  kind: 'new' | 'start' | 'test' // web/public/sw.js: what may take its place on the screen
  title: string
  body: string
}

const CURVE = { name: 'ECDH', namedCurve: 'P-256' }
// How long the push service keeps it for a device it cannot reach. A new order has rung again by then; "time to start" has not.
const TTL_S = { new: 120, test: 120, start: 15 * 60 }
const encoder = new TextEncoder()
const b64 = (data: ArrayBuffer | Uint8Array) => Buffer.from(data as Uint8Array).toString('base64url')
const bytes = (text: string) => new Uint8Array(Buffer.from(text, 'base64url'))

// The server sends requests to these addresses, so only to the services that browsers really use.
const SERVICES = /^(fcm\.googleapis\.com|([\w-]+\.)*push\.apple\.com|([\w-]+\.)*push\.services\.mozilla\.com|([\w-]+\.)*notify\.windows\.com)$/
export function isDevice(d: Pick<Device, 'endpoint' | 'p256dh' | 'auth'>): boolean {
  if (d.endpoint.length > 1000 || !URL.canParse(d.endpoint)) return false
  const url = new URL(d.endpoint)
  return url.protocol === 'https:' && url.port === '' && SERVICES.test(url.hostname) &&
    /^[\w-]{87}$/.test(d.p256dh) && /^[\w-]{22}$/.test(d.auth)
}

export async function newPushKeys(): Promise<PushKeys> {
  const pair = (await crypto.subtle.generateKey(CURVE, true, ['deriveBits'])) as CryptoKeyPair
  const { d } = (await crypto.subtle.exportKey('jwk', pair.privateKey)) as JsonWebKey
  return { publicKey: b64((await crypto.subtle.exportKey('raw', pair.publicKey)) as ArrayBuffer), privateKey: d! }
}

const privateJwk = ({ publicKey, privateKey }: PushKeys) => {
  const point = bytes(publicKey) // 4, x, y
  return { kty: 'EC', crv: 'P-256', x: b64(point.slice(1, 33)), y: b64(point.slice(33)), d: privateKey }
}

/** The body of a push. `once` and `salt` are new for every message; only the test gives them. */
export async function encrypt(
  text: string, device: Pick<Device, 'p256dh' | 'auth'>, once?: PushKeys, salt = crypto.getRandomValues(new Uint8Array(16)),
): Promise<Uint8Array> {
  const from = once ?? (await newPushKeys())
  const [ours, theirs] = [bytes(from.publicKey), bytes(device.p256dh)]
  const mine = await crypto.subtle.importKey('jwk', privateJwk(from), CURVE, false, ['deriveBits'])
  const other = await crypto.subtle.importKey('raw', theirs, CURVE, false, [])
  // Cloudflare's types call it $public; the standard, and the runtime, say public.
  const secret = await crypto.subtle.deriveBits({ name: 'ECDH', public: other } as never, mine, 256)

  const derive = (key: ArrayBuffer, salt: Uint8Array, info: Uint8Array | string, size: number) => hkdfSync('sha256', new Uint8Array(key), salt, info, size)
  const ikm = derive(secret, bytes(device.auth), Buffer.concat([encoder.encode('WebPush: info\0'), theirs, ours]), 32)
  const key = await crypto.subtle.importKey('raw', derive(ikm, salt, 'Content-Encoding: aes128gcm\0', 16), 'AES-GCM', false, ['encrypt'])
  const iv = derive(ikm, salt, 'Content-Encoding: nonce\0', 12)
  const sealed = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, Buffer.concat([encoder.encode(text), new Uint8Array([2])])) // 2: the last record

  const head = Buffer.alloc(21)
  head.set(salt)
  head.writeUInt32BE(4096, 16)
  head[20] = ours.length
  return new Uint8Array(Buffer.concat([head, ours, new Uint8Array(sealed)]))
}

/** Proves to the push service that the message comes from who the device subscribed to. */
export async function authorization(device: Pick<Device, 'endpoint' | 'origin'>, keys: PushKeys, now: number): Promise<string> {
  const part = (v: unknown) => b64(encoder.encode(JSON.stringify(v)))
  const claims = {
    aud: new URL(device.endpoint).origin,
    exp: Math.floor(now / 1000) + 12 * 3600,
    sub: device.origin.replace(/^http:/, 'https:'), // Apple refuses anything but https: and mailto:
  }
  const text = `${part({ typ: 'JWT', alg: 'ES256' })}.${part(claims)}`
  const key = await crypto.subtle.importKey('jwk', privateJwk(keys), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign'])
  const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, encoder.encode(text))
  return `vapid t=${text}.${b64(signature)}, k=${keys.publicKey}`
}

/** False when the device is gone for good: notifications switched off, or the app deleted. */
export async function send(device: Device, keys: PushKeys, message: PushMessage): Promise<boolean> {
  const res = await fetch(device.endpoint, {
    method: 'POST',
    headers: {
      Authorization: await authorization(device, keys, Date.now()),
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
      TTL: String(TTL_S[message.kind]),
      Urgency: 'high',
    },
    body: await encrypt(JSON.stringify(message), device),
    signal: AbortSignal.timeout(10_000),
  })
  const text = await res.text()
  if (res.status === 404 || res.status === 410) return false
  if (!res.ok) throw new Error(`push service ${res.status}: ${text.slice(0, 300)}`)
  return true
}
