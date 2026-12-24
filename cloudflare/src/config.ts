// With its extension, because scripts/deploy.mjs loads this file with plain Node.
import { promptPayPayload } from './promptpay.ts'
import type { SessionKind } from './auth'
import type { Shop } from './shop'

export interface Env {
  ASSETS: Fetcher
  SHOP: DurableObjectNamespace<Shop>
  // Secrets: secrets.env when deployed, .dev.vars on this computer. See secrets.example.env.
  DEV_AUTH?: string
  SHOP_PIN?: string
  OWNER_PIN?: string
  SESSION_SECRET?: string
  LINE_CHANNEL_SECRET?: string
  LINE_CHANNEL_ACCESS_TOKEN?: string
  LINE_LOGIN_CHANNEL_ID?: string
  LIFF_ID?: string
  PROMPTPAY_ID?: string
  BACKUP_KEY?: string
  SHOP_ALERT_LINE_USER_IDS?: string
  SHOP_ALERT_MINUTES?: string
}

export interface Config {
  dev: boolean // accepts X-Dev-User instead of a LINE login; only ever on localhost (see index.ts)
  shopPin: string // both PINs count until the owner changes them on the shop's page (store.ts)
  ownerPin: string // for changing the menu; staff only get the shop PIN
  backupKey: string // lets a script download backups, and nothing else; empty = only the owner's login does
  sessionKeys: Record<SessionKind, string> // sign the logins; each holds its PIN, so a new PIN logs everyone out
  channelSecret: string // proves a webhook came from LINE
  accessToken: string // for sending LINE messages; empty = only log them (dev)
  loginChannelId: string
  liffUrl: string
  promptPayId: string // until the owner sets another one on the shop's page (store.ts); empty turns PromptPay off
  alertOwners: string[] // LINE user IDs told about orders nobody acknowledged
  alertAfterMs: number
  problems: string[] // what is missing or wrong; the shop does not open until this is empty
}

/** How long a PromptPay order may wait for the transfer. */
export const PAY_WITHIN_MS = 15 * 60_000

/** Also run by the deploy script, so a wrong value is found before it can close the shop. */
export function loadConfig(raw: Env): Config {
  // Pasted values may carry a stray space.
  const env = Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, typeof v === 'string' ? v.trim() : v])) as Env
  const dev = env.DEV_AUTH === 'true'
  const minutes = Number(env.SHOP_ALERT_MINUTES || 3)
  const shopPin = env.SHOP_PIN || (dev ? '1234' : '')
  const ownerPin = env.OWNER_PIN || (dev ? '123456' : '')
  const secret = env.SESSION_SECRET || (dev ? 'local-development-only-not-a-secret' : '')
  const c: Config = {
    dev,
    shopPin,
    ownerPin,
    backupKey: env.BACKUP_KEY ?? '',
    sessionKeys: { shop: `${secret}:${shopPin}`, owner: `${secret}:${ownerPin}` },
    channelSecret: env.LINE_CHANNEL_SECRET ?? '',
    accessToken: env.LINE_CHANNEL_ACCESS_TOKEN ?? '',
    loginChannelId: env.LINE_LOGIN_CHANNEL_ID ?? '',
    liffUrl: `https://liff.line.me/${env.LIFF_ID ?? ''}`,
    promptPayId: env.PROMPTPAY_ID ?? '',
    alertOwners: [...new Set((env.SHOP_ALERT_LINE_USER_IDS ?? '').split(',').map((s) => s.trim()).filter(Boolean))],
    alertAfterMs: minutes * 60_000,
    problems: [],
  }
  const need = (ok: unknown, problem: string) => ok || c.problems.push(problem)

  need(!c.backupKey || c.backupKey.length >= 32, 'BACKUP_KEY (at least 32 characters, or empty)')
  need(minutes >= 1, 'SHOP_ALERT_MINUTES (a number, 1 or more)')
  need(c.alertOwners.every((id) => /^U[0-9a-f]{32}$/.test(id)), 'SHOP_ALERT_LINE_USER_IDS (U and 32 characters each, not an @name)')
  if (c.promptPayId) {
    try {
      promptPayPayload(c.promptPayId, 100)
    } catch {
      c.problems.push('PROMPTPAY_ID (10-digit mobile, 13-digit national/tax or 15-digit e-wallet number)')
    }
  }
  if (!dev) {
    need(c.channelSecret, 'LINE_CHANNEL_SECRET')
    need(c.accessToken, 'LINE_CHANNEL_ACCESS_TOKEN')
    need(c.loginChannelId, 'LINE_LOGIN_CHANNEL_ID')
    need(env.LIFF_ID, 'LIFF_ID')
    need(shopPin.length >= 8, 'SHOP_PIN (at least 8 characters: it can confirm payments)')
    need(ownerPin.length >= 6 && ownerPin !== shopPin, 'OWNER_PIN (at least 6 characters, different from SHOP_PIN)')
    need(secret.length >= 32, 'SESSION_SECRET (at least 32 characters)')
  }
  return c
}
