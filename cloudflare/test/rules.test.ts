import { describe, expect, it } from 'vitest'
import { clientKey, sessionLeft, signSession } from '../src/auth'
import { loadConfig, type Env } from '../src/config'
import {
  canTransition, checkCart, checkOptions, customerMayCancel, dateOf, MAX_LINES, MAX_NOTE, MAX_QTY, normalizeMenu,
  notificationFor, unseenAlert, withinHours, type Status,
} from '../src/domain'
import { backoffMs, chatReply, isRetryable, LineError, validSignature } from '../src/line'
import { crc16, promptPayPayload } from '../src/promptpay'
import { at, codeOf, line } from './helpers'

describe('statuses', () => {
  it('allows exactly these moves', () => {
    const all: Status[] = ['PENDING_PAYMENT', 'CONFIRMED', 'PREPARING', 'READY', 'PICKED_UP', 'CANCELLED', 'EXPIRED']
    const allowed = all.flatMap((from) => all.filter((to) => canTransition(from, to)).map((to) => `${from}>${to}`))
    expect(allowed.sort()).toEqual([
      'CONFIRMED>CANCELLED', 'CONFIRMED>PREPARING', 'PENDING_PAYMENT>CANCELLED', 'PENDING_PAYMENT>EXPIRED',
      'PENDING_PAYMENT>PREPARING', 'PREPARING>CANCELLED', 'PREPARING>READY', 'READY>PICKED_UP', 'READY>PREPARING',
    ])
  })
  it('lets customers cancel until the shop accepts', () => {
    const all: Status[] = ['PENDING_PAYMENT', 'CONFIRMED', 'PREPARING', 'READY', 'PICKED_UP']
    expect(all.map(customerMayCancel)).toEqual([true, true, false, false, false])
  })
  it('messages customers only about what they are waiting for', () => {
    const o = (status: Status, payment_method: 'cash' | 'promptpay' = 'cash') => ({ order_no: '007', status, total_satang: 12050, payment_method })
    const ready = notificationFor(o('PREPARING'), 'READY', 'shop')
    expect(ready).toContain('#007')
    expect(ready).toContain('จ่ายที่ร้าน 120.5 บาท')
    expect(notificationFor(o('PREPARING', 'promptpay'), 'READY', 'shop')).not.toContain('จ่าย') // already paid
    expect(notificationFor(o('PENDING_PAYMENT', 'promptpay'), 'PREPARING', 'shop')).toContain('ได้รับเงิน')
    expect(notificationFor(o('PENDING_PAYMENT', 'promptpay'), 'EXPIRED', 'system')).toContain('หมดเวลา')
    expect(notificationFor(o('PREPARING'), 'CANCELLED', 'shop')).toContain('ยกเลิก')
    expect(notificationFor(o('CONFIRMED'), 'CANCELLED', 'customer')).toBe('')
    expect(notificationFor(o('CONFIRMED'), 'PREPARING', 'shop')).toBe('') // saves LINE quota
  })
})

describe('cart', () => {
  it.each([
    ['valid', [line(1, 2)], 'ไม่เผ็ด', 'ok'],
    ['empty', [], '', 'invalid'],
    ['zero qty', [line(1, 0)], '', 'invalid'],
    ['negative qty', [line(1, -3)], '', 'invalid'],
    ['qty too big', [line(1, MAX_QTY + 1)], '', 'invalid'],
    ['too many lines', Array(MAX_LINES + 1).fill(line(1, 1)), '', 'invalid'],
    ['note at the limit', [line(1, 1)], 'ก'.repeat(MAX_NOTE), 'ok'],
    ['note too long', [line(1, 1)], 'ก'.repeat(MAX_NOTE + 1), 'invalid'],
  ])('%s', (_, lines, note, want) => expect(codeOf(() => checkCart(lines, note))).toBe(want))

  it('accepts only the options a dish has, once each', () => {
    expect(checkOptions(['ไข่ดาว', 'ไข่ดาว'], ['ไม่เผ็ด', 'ไข่ดาว'], 'กะเพรา')).toEqual(['ไข่ดาว'])
    expect(codeOf(() => checkOptions(['ใส่ทองคำ'], ['ไม่เผ็ด'], 'กะเพรา'))).toBe('invalid')
  })
})

describe('menu input', () => {
  const ok = { name: ' ผัด  ไทย ', price_satang: 6000, options: [' ไม่ เผ็ด', 'ไม่ เผ็ด', ' '], daily_limit: null }
  it('tidies names and options', () => {
    expect(normalizeMenu(ok)).toEqual({ ...ok, name: 'ผัด ไทย', options: ['ไม่ เผ็ด'] })
  })
  it.each([
    { name: '  ' }, { name: 'ก'.repeat(61) }, { price_satang: 0 }, { price_satang: 10_000_01 }, { daily_limit: 0 },
    { daily_limit: 10_000 }, { options: ['ก'.repeat(41)] },
    { options: Array.from({ length: 13 }, (_, i) => `o${i}`) },
  ])('refuses %j', (bad) => expect(codeOf(() => normalizeMenu({ ...ok, ...bad }))).toBe('invalid'))
})

describe('opening hours', () => {
  const open = (from: number, to: number, now: number) =>
    withinHours({ accepting_orders: true, open_minute: from * 60, close_minute: to * 60 }, now)
  it.each([
    ['day shop', 10, 20, [[9, 59, false], [10, 0, true], [19, 59, true], [20, 0, false]]],
    ['closes after midnight', 17, 2, [[16, 59, false], [17, 0, true], [25, 59, true], [26, 0, false]]],
    ['never closes', 0, 0, [[0, 0, true], [12, 0, true], [23, 59, true]]],
  ] as const)('%s', (_, from, to, cases) => {
    for (const [h, m, want] of cases) expect(open(from, to, at(h, m)), `${h}:${m}`).toBe(want)
  })
  it('a shop day ends at 5 in the morning', () => {
    expect(dateOf(at(24 + 4, 59))).toBe(dateOf(at(11)))
    expect(dateOf(at(24 + 5))).not.toBe(dateOf(at(11)))
  })
})

describe('PromptPay QR', () => {
  const parse = (s: string) => {
    const out: Record<string, string> = {}
    while (s) {
      const n = Number(s.slice(2, 4))
      out[s.slice(0, 2)] = s.slice(4, 4 + n)
      s = s.slice(4 + n)
    }
    return out
  }
  it('uses the standard checksum', () => expect(crc16('123456789')).toBe('29B1'))
  it('encodes a mobile number and amount', () => {
    const p = promptPayPayload('081-234-5678', 15050)
    expect(crc16(p.slice(0, -4))).toBe(p.slice(-4))
    const f = parse(p)
    expect(f).toMatchObject({ '00': '01', '01': '12', '53': '764', '54': '150.50', '58': 'TH' })
    expect(parse(f['29'])).toEqual({ '00': 'A000000677010111', '01': '0066812345678' })
  })
  it.each([
    ['0812345678', '01', '0066812345678'], ['1-2345-67890-12-3', '02', '1234567890123'], ['004999999999999', '03', '004999999999999'],
  ])('ID %s', (id, tag, account) => expect(parse(parse(promptPayPayload(id, 100))['29'])[tag]).toBe(account))
  it('leaves the amount open when it is 0', () => {
    const f = parse(promptPayPayload('0812345678', 0))
    expect([f['01'], f['54']]).toEqual(['11', undefined])
  })
  it.each([[5, '0.05'], [100, '1.00'], [12345, '123.45'], [990000, '9900.00']])('%d satang', (satang, want) =>
    expect(parse(promptPayPayload('0812345678', satang))['54']).toBe(want))
  it.each(['', '12345', '1812345678', '08123456789', '08123x5678', '0812345678901234567'])('refuses ID "%s"', (id) =>
    expect(() => promptPayPayload(id, 100)).toThrow())
  it('refuses a negative amount', () => expect(() => promptPayPayload('0812345678', -1)).toThrow())
})

describe('sessions', () => {
  const secret = '0123456789abcdef0123456789abcdef'
  const v = signSession(secret, 'shop', 1000)
  it('counts down and ends', () => {
    expect(sessionLeft(secret, 'shop', v, 400)).toBe(600)
    expect(sessionLeft(secret, 'shop', v, 1000)).toBe(0)
  })
  it('refuses anything we did not sign', () => {
    expect(sessionLeft('another-secret', 'shop', v, 400)).toBe(0)
    expect(sessionLeft(secret, 'owner', v, 400)).toBe(0)
    for (const bad of [undefined, '', '.', 'abc', '123.zz', '9999' + v.slice(4)]) expect(sessionLeft(secret, 'shop', bad, 400)).toBe(0)
  })
})

it('a deploy with a wrong setting is refused by name', () => {
  const good: Env = {
    LINE_CHANNEL_SECRET: 's', LINE_CHANNEL_ACCESS_TOKEN: 't', LINE_LOGIN_CHANNEL_ID: '1', LIFF_ID: '1-a',
    SHOP_PIN: 'abcdefgh', OWNER_PIN: 'hgfedcba', SESSION_SECRET: 'x'.repeat(32),
  } as Env
  const problems = (over: Partial<Env>) => loadConfig({ ...good, ...over }).problems.map((p) => p.split(' ')[0])
  expect(problems({})).toEqual([])
  expect(problems({ SHOP_ALERT_LINE_USER_IDS: '@myname', SHOP_ALERT_MINUTES: 'soon', PROMPTPAY_ID: '12' }))
    .toEqual(['SHOP_ALERT_MINUTES', 'SHOP_ALERT_LINE_USER_IDS', 'PROMPTPAY_ID'])
  expect(problems({ SHOP_PIN: 'short', OWNER_PIN: 'short', SESSION_SECRET: '', LIFF_ID: ' ' }))
    .toEqual(['LIFF_ID', 'SHOP_PIN', 'OWNER_PIN', 'SESSION_SECRET'])
})

describe('who a wrong PIN is charged to', () => {
  const key = (ip: string) => clientKey(new Request('http://x', { headers: { 'CF-Connecting-IP': ip } }))
  it.each([
    ['203.0.113.9', '203.0.113.9'], ['::ffff:203.0.113.9', '203.0.113.9'],
    ['2001:db8:1:2:aaaa::1', '2001:db8:1:2::/64'], ['2001:db8:1:2:bbbb:0:0:9', '2001:db8:1:2::/64'],
    ['2001:db8::1', '2001:db8:0:0::/64'], ['::1', '0:0:0:0::/64'],
  ])('%s', (ip, want) => expect(key(ip)).toBe(want))
})

describe('LINE', () => {
  const sign = async (secret: string, body: string) => {
    const k = await crypto.subtle.importKey('raw', Buffer.from(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
    return Buffer.from(await crypto.subtle.sign('HMAC', k, Buffer.from(body))).toString('base64')
  }
  it('trusts only webhooks LINE signed', async () => {
    const good = await sign('secret', '{"events":[]}')
    expect(validSignature('secret', Buffer.from('{"events":[]}'), good)).toBe(true)
    expect(validSignature('other', Buffer.from('{"events":[]}'), good)).toBe(false)
    expect(validSignature('secret', Buffer.from('{"events":[{}]}'), good)).toBe(false)
    expect(validSignature('secret', Buffer.from('{"events":[]}'), 'not base64!!')).toBe(false)
  })
  it('retries only what can pass later', () => {
    expect([429, 503, 400, 403].map((s) => isRetryable(new LineError(s, '')))).toEqual([true, true, false, false])
    expect(isRetryable(new TypeError('network'))).toBe(true)
  })
  it('waits longer each time, up to 5 minutes', () => {
    for (let n = 1; n <= 20; n++) {
      const full = Math.min(1000 * 2 ** Math.min(n, 10), 300_000)
      expect(backoffMs(n)).toBeGreaterThanOrEqual(full / 2)
      expect(backoffMs(n)).toBeLessThan(full)
    }
  })
  it('always answers a chat with the ordering link', () => {
    const typed = chatReply({ type: 'message', message: { type: 'text' } }, 'LINK')
    expect(typed).toContain('ยังไม่ใช่การสั่งอาหาร')
    expect(chatReply({ type: 'follow' }, 'LINK')).toContain('ขอบคุณที่เพิ่มเพื่อน')
    for (const t of [typed, chatReply({ type: 'follow' }, 'LINK'), chatReply({ type: 'message', message: { type: 'sticker' } }, 'LINK')]) {
      expect(t).toContain('LINK')
    }
    expect(chatReply({ type: 'unfollow' }, 'LINK')).toBe('')
  })
})

it('the owner alert lists at most 10 orders', () => {
  const text = unseenAlert(Array.from({ length: 12 }, (_, i) => ({ order_no: `0${i + 10}`, created_at: at(12) })))
  expect(text).toContain('มี 12 ออเดอร์')
  expect(text).toContain('#010 สั่งเมื่อ 12:00 น.')
  expect(text).not.toContain('#020')
  expect(text).toContain('และอีก 2 ออเดอร์')
})

describe('settings', () => {
  const good = {
    SHOP_PIN: 'abcd2345', OWNER_PIN: 'owner-9876', SESSION_SECRET: 'x'.repeat(32), LINE_CHANNEL_SECRET: 's',
    LINE_CHANNEL_ACCESS_TOKEN: 't', LINE_LOGIN_CHANNEL_ID: '1', LIFF_ID: '1-a', PROMPTPAY_ID: '0812345678',
  }
  const problems = (over: object) => loadConfig({ ...good, ...over } as unknown as Env).problems
  it('accepts a complete set', () => expect(problems({})).toEqual([]))
  it.each([
    { SHOP_PIN: '1234' }, { OWNER_PIN: '12345' }, { OWNER_PIN: 'abcd2345' }, { SESSION_SECRET: 'short' }, { LINE_CHANNEL_SECRET: '' },
    { LINE_CHANNEL_ACCESS_TOKEN: '' }, { LINE_LOGIN_CHANNEL_ID: '' }, { LIFF_ID: '' }, { PROMPTPAY_ID: '123' },
    { SHOP_ALERT_LINE_USER_IDS: '@myname' }, { SHOP_ALERT_MINUTES: 'soon' },
  ])('refuses %j', (bad) => expect(problems(bad)).toHaveLength(1))
})
