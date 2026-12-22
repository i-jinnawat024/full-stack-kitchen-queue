// Talking to LINE: webhook signatures, who a customer is, and sending messages.
import { createHmac, timingSafeEqual } from 'node:crypto'

const API = 'https://api.line.me'

/** A non-2xx answer from LINE. */
export class LineError extends Error {
  readonly status: number
  constructor(status: number, body: string) {
    super(`LINE API ${status}: ${body.slice(0, 500)}`)
    this.status = status
  }
}

/** Rate limits, LINE's own errors and network failures may pass; other 4xx (blocked user, bad token) will not. */
export const isRetryable = (e: unknown) => !(e instanceof LineError) || e.status === 429 || e.status >= 500

/** Wait before trying again: doubles each time (2s, 4s, 8s ... up to 5 min), with jitter. */
export function backoffMs(attempt: number): number {
  const full = Math.min(1000 * 2 ** Math.min(attempt, 10), 5 * 60_000)
  return full / 2 + (Math.random() * full) / 2
}

/** X-Line-Signature is base64(HMAC-SHA256(channel secret, body)). */
export function validSignature(secret: string, body: Uint8Array, signature: string): boolean {
  const want = createHmac('sha256', secret).update(body).digest()
  const got = Buffer.from(signature, 'base64')
  return got.length === want.length && timingSafeEqual(got, want)
}

async function post(token: string, path: string, body: unknown, retryKey?: string) {
  const res = await fetch(API + path, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      ...(retryKey && { 'X-Line-Retry-Key': retryKey }),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  })
  const text = await res.text()
  if (!res.ok) throw new LineError(res.status, text)
}

export const reply = (token: string, replyToken: string, text: string) =>
  post(token, '/v2/bot/message/reply', { replyToken, messages: [{ type: 'text', text }] })

/**
 * Sends a message at any time; counts against the monthly quota. Repeating the
 * same retryKey cannot message the customer twice: LINE answers 409.
 */
export async function push(token: string, to: string, retryKey: string, text: string) {
  try {
    await post(token, '/v2/bot/message/push', { to, messages: [{ type: 'text', text }] }, retryKey)
  } catch (e) {
    if (!(e instanceof LineError && e.status === 409)) throw e
  }
}

/**
 * Whether a message to this user arrives. A push to someone who blocked the
 * shop or never added it as a friend is answered 200 all the same; only the
 * profile request says 404 for them. Any other trouble proves nothing: true.
 */
export async function isReachable(token: string, userId: string): Promise<boolean> {
  try {
    const res = await fetch(`${API}/v2/bot/profile/${userId}`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(5_000),
    })
    await res.body?.cancel()
    return res.status !== 404
  } catch {
    return true
  }
}

export interface LineUser {
  userId: string
  name: string // as shown in LINE; '' if the LIFF app may not see it (scope "profile")
}
const verified = new Map<string, LineUser & { until: number }>()

/**
 * The LINE user an ID token belongs to, or null if LINE says it is not genuine.
 * Never trust a user ID sent by the browser. Remembered for a few minutes,
 * because a waiting customer's screen asks again and again.
 */
export async function verifyIdToken(idToken: string, loginChannelId: string): Promise<LineUser | null> {
  const hit = verified.get(idToken)
  if (hit && Date.now() < hit.until) return hit
  const res = await fetch(`${API}/oauth2/v2.1/verify`, {
    method: 'POST',
    body: new URLSearchParams({ id_token: idToken, client_id: loginChannelId }),
    signal: AbortSignal.timeout(10_000),
  })
  if (res.status === 400) return null
  if (!res.ok) throw new LineError(res.status, await res.text())
  const { sub, exp, name } = (await res.json()) as { sub?: string; exp?: number; name?: string }
  if (!sub || !exp) return null
  if (verified.size >= 1000) verified.clear()
  const user = { userId: sub, name: name ?? '' }
  verified.set(idToken, { ...user, until: Math.min(Date.now() + 5 * 60_000, exp * 1000) })
  return user
}

export interface LineEvent {
  type: string
  webhookEventId?: string
  replyToken?: string
  message?: { type: string }
}

/** What the bot answers in the chat, or '' for nothing. Ordering only happens on the LIFF page. */
export function chatReply(ev: LineEvent, liffUrl: string): string {
  // Answers to a message are free, so this is the cheapest way to tell someone where their order is.
  const link = `สั่งอาหารได้ที่นี่เลยครับ 👉 ${liffUrl}\nดูสถานะและประวัติการสั่ง 👉 ${liffUrl}?view=orders`
  if (ev.type === 'follow') return `ขอบคุณที่เพิ่มเพื่อนครับ 🙏\n${link}`
  if (ev.type !== 'message') return ''
  // Customers used to order by typing. Without this line they could believe
  // the bot's answer means the order was taken.
  return ev.message?.type === 'text' ? `ข้อความในแชทยังไม่ใช่การสั่งอาหารนะครับ\n${link}` : link
}
