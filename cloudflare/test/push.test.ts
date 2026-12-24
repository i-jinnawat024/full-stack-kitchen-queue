import { runDurableObjectAlarm } from 'cloudflare:test'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { authorization, encrypt, isDevice, newPushKeys } from '../src/push'
import { MAX_DEVICES } from '../src/store'
import { api, at, cookiesOf, dish, errorCode, inShop, line, MINUTE, newOrder, newShop, shopStub } from './helpers'

beforeEach(newShop)
afterEach(() => vi.restoreAllMocks())

const SHOP = { kind: 'shop' as const }
const P256DH = 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4'
const AUTH = 'BTBZMqHH6r4Tts7J_aSIgg'
const APPLE = 'https://web.push.apple.com/'
const device = (name = 'ipad') => ({ endpoint: APPLE + name, p256dh: P256DH, auth: AUTH })
const seconds = (n: number) => at(11) + n * 1000

it('encrypts like the example in RFC 8291', async () => {
  const body = await encrypt('When I grow up, I want to be a watermelon', { p256dh: P256DH, auth: AUTH }, {
    publicKey: 'BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8',
    privateKey: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw',
  }, new Uint8Array(Buffer.from('DGv6ra1nlYgDCS1FRnbzlw', 'base64url')))
  expect(Buffer.from(body).toString('base64url')).toBe(
    'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN')
})
it('signs who it is from', async () => {
  const keys = await newPushKeys()
  const header = await authorization({ endpoint: `${APPLE}x`, origin: 'http://localhost' }, keys, at(11))
  const [, text, signature, k] = /^vapid t=([\w-]+\.[\w-]+)\.([\w-]+), k=([\w-]+)$/.exec(header)!
  expect(k).toBe(keys.publicKey)
  expect(JSON.parse(Buffer.from(text.split('.')[1], 'base64url').toString()))
    .toEqual({ aud: 'https://web.push.apple.com', exp: at(23) / 1000, sub: 'https://localhost' })
  const alg = { name: 'ECDSA', namedCurve: 'P-256', hash: 'SHA-256' }
  const key = await crypto.subtle.importKey('raw', Buffer.from(k, 'base64url'), alg, false, ['verify'])
  expect(await crypto.subtle.verify(alg, key, Buffer.from(signature, 'base64url'), Buffer.from(text))).toBe(true)
})
it('sends only to the services of real browsers', () => {
  const ok = (endpoint: string) => isDevice({ ...device(), endpoint })
  for (const url of [`${APPLE}Q1`, 'https://fcm.googleapis.com/fcm/send/a:b', 'https://updates.push.services.mozilla.com/wpush/v2/x', 'https://wns2-sg2p.notify.windows.com/w/?token=x']) expect([url, ok(url)]).toEqual([url, true])
  for (const url of ['http://web.push.apple.com/x', 'https://web.push.apple.com:8443/x', 'https://push.apple.com.evil.com/', 'https://evilpush.apple.com.co/', 'https://10.0.0.1/', 'x']) expect([url, ok(url)]).toEqual([url, false])
  expect(isDevice({ ...device(), auth: 'short' })).toBe(false)
})

describe('an order nobody reacts to', () => {
  const titles = (list: { title: string }[]) => list.map((m) => m.title)
  it('is told at once and again and again, until someone does', () =>
    inShop((s, shop) => {
      s.addPushDevice({ ...device(), origin: 'https://x' })
      const id = dish(s)
      const a = s.createOrder(newOrder('UA', 'key-1', [line(id, 2)], { userName: 'สมชาย', pickupAt: at(12) })).order
      expect(s.nextDue(0, false)).toBe(at(11))
      expect(s.takeRings()).toEqual([{ kind: 'new', title: 'ออเดอร์ใหม่ คิว 001', body: 'รับ 12:00 น. กะเพรา x2' }]) // no name: it shows on a locked screen
      expect(s.takeRings()).toEqual([])
      expect(s.nextDue(0, false)).toBe(seconds(30))
      shop.clock = () => seconds(20)
      const b = s.createOrder(newOrder('UB', 'key-2', [line(id, 1)])).order
      expect(titles(s.takeRings())).toEqual(['มี 2 คิวรอร้านกดรับ'])
      expect(s.nextDue(0, false)).toBe(seconds(50)) // both in one rhythm
      s.transition(a.id, 'CANCELLED', SHOP)
      shop.clock = () => seconds(50)
      expect(titles(s.takeRings())).toEqual(['ออเดอร์ใหม่ คิว 002'])
      s.transition(b.id, 'PREPARING', SHOP)
      shop.clock = () => at(12)
      expect(s.takeRings()).toEqual([])
    }))
  it('stops after a while', () =>
    inShop((s, shop) => {
      s.addPushDevice({ ...device(), origin: 'https://x' })
      s.createOrder(newOrder('UA', 'key-1', [line(dish(s), 1)]))
      let [n, now] = [0, at(11)]
      for (let due = s.nextDue(0, false); due !== null && n < 50; due = s.nextDue(0, false)) {
        now = due
        shop.clock = () => now
        n += s.takeRings().length
      }
      expect([n, (now - at(11)) / MINUTE]).toEqual([20, 24.5])
    }))
  it('a transfer rings when ordered, not while the shop waits, and again when it is said to be made', () =>
    inShop((s, shop) => {
      s.addPushDevice({ ...device(), origin: 'https://x' })
      const { id } = s.createOrder(newOrder('UA', 'key-1', [line(dish(s), 1)], { payment: 'promptpay' })).order
      expect(s.takeRings()).toHaveLength(1)
      s.markSeen(id)
      expect(s.takeRings()).toEqual([])
      s.claimPaid(id, 'UA')
      expect(titles(s.takeRings())).toEqual(['คิว 001 แจ้งว่าโอนแล้ว'])
      s.denyPaid(id, 15 * MINUTE)
      shop.clock = () => at(11, 5)
      expect(s.takeRings()).toEqual([])
    }))
  it('an accepted order for later rings once more when it has to be started', () =>
    inShop((s, shop) => {
      s.addPushDevice({ ...device(), origin: 'https://x' })
      const id = dish(s)
      const later = s.createOrder(newOrder('UA', 'key-1', [line(id, 1)], { pickupAt: at(13) })).order
      const soon = s.createOrder(newOrder('UB', 'key-2', [line(id, 1)], { pickupAt: at(11, 30) })).order
      shop.clock = () => at(11, 12)
      for (const o of [later, soon]) s.transition(o.id, 'PREPARING', SHOP)
      expect(s.nextDue(0, false)).toBe(at(12, 40))
      shop.clock = () => at(12, 40)
      expect(s.takeRings()).toEqual([{ kind: 'start', title: 'ถึงเวลาทำคิว 001', body: 'รับ 13:00 น. กะเพรา x1' }])
      expect([s.takeRings(), s.nextDue(0, false)]).toEqual([[], null])
    }))
  it('rings at the new start when the kitchen needs more or less time', () =>
    inShop((s, shop) => {
      s.addPushDevice({ ...device(), origin: 'https://x' })
      const [later, soon] = [at(14), at(12)].map((pickupAt, i) => s.createOrder(newOrder(`U${i}`, `key-${i}`, [line(dish(s), 1)], { pickupAt })).order)
      for (const o of [later, soon]) s.transition(o.id, 'PREPARING', SHOP)
      const lead = (pickup_lead: number) => {
        s.updateSettings({ pickup_lead })
        return s.nextDue(0, false)
      }
      expect([s.nextDue(0, false), lead(30), lead(20)]).toEqual([at(11, 40), at(11, 30), at(11, 40)])
      expect(lead(90)).toBe(at(11)) // the early one should have been started already
      expect(titles(s.takeRings())).toEqual(['ถึงเวลาทำคิว 002'])
      expect(s.nextDue(0, false)).toBe(at(12, 30))
      expect(lead(100)).toBe(at(12, 20)) // and does not ring again for that
      s.updateSettings({ close_minute: 1260 })
      expect(s.nextDue(0, false)).toBe(at(12, 20))
      shop.clock = () => at(12, 20)
      expect(titles(s.takeRings())).toEqual(['ถึงเวลาทำคิว 001'])
    }))
  it('costs nothing without a device', () =>
    inShop((s) => {
      s.createOrder(newOrder('UA', 'key-1', [line(dish(s), 1)]))
      expect([s.nextDue(0, false), s.takeRings()]).toEqual([null, []])
    }))
})

describe('devices', () => {
  const staff = async () => cookiesOf(await api('/api/shop/login', { method: 'POST', body: { pin: '1234' } }))
  it('sign up with one key, get orders, and are forgotten when they are gone', async () => {
    const cookie = await staff()
    const key = async () => ((await (await api('/api/shop/push', { cookie })).json()) as { public_key: string }).public_key
    expect(await key()).toMatch(/^[\w-]{87}$/)
    expect(await key()).toBe(await key())
    expect((await api('/api/shop/push', { method: 'PUT', body: device() })).status).toBe(401)
    expect(await errorCode(await api('/api/shop/push', { method: 'PUT', cookie, body: { ...device(), endpoint: 'https://example.com/' } }))).toBe('invalid')
    for (const name of ['ipad', 'old']) expect((await api('/api/shop/push', { method: 'PUT', cookie, body: device(name) })).status).toBe(204)

    const sent: [string, number][] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      sent.push([String(url), (init!.body as Uint8Array).length])
      return new Response(null, { status: String(url).endsWith('old') ? 410 : 201 })
    })
    await inShop((s) => void s.createOrder(newOrder('UA', 'key-1', [line(dish(s), 1)])))
    await api('/api/shop/orders', { cookie }) // any call sets the alarm
    expect(await runDurableObjectAlarm(shopStub())).toBe(true)
    expect(sent.map(([url]) => url).sort()).toEqual([`${APPLE}ipad`, `${APPLE}old`])
    expect(await inShop((s) => s.pushDevices().map((d) => d.endpoint))).toEqual([`${APPLE}ipad`])
    const renew = async (name: string) => (await api('/api/shop/push/renew', { method: 'POST', cookie, body: { endpoint: APPLE + name } })).json()
    expect([await renew('ipad'), await renew('old'), await renew('other')]).toEqual([{ device: 'known' }, { device: 'gone' }, { device: 'unknown' }])

    expect((await api('/api/shop/push/test', { method: 'POST', cookie, body: { endpoint: `${APPLE}ipad` } })).status).toBe(204)
    expect(await errorCode(await api('/api/shop/push/test', { method: 'POST', cookie, body: { endpoint: `${APPLE}old` } }))).toBe('push_failed')
    expect((await api('/api/shop/push', { method: 'DELETE', cookie, body: { endpoint: `${APPLE}ipad` } })).status).toBe(204)
    expect(await inShop((s) => s.pushDevices())).toEqual([])
  })
  it('one key pair is kept for good: devices subscribed with it', () =>
    inShop((s) => {
      const first = { publicKey: 'a', privateKey: 'b' }
      expect(s.keepPushKeys(first)).toEqual(first)
      expect(s.keepPushKeys({ publicKey: 'c', privateKey: 'd' })).toEqual(first)
    }))
  it('ask whether they are still known, and by themselves take no other one\'s place', async () => {
    const cookie = await staff()
    const known = async (name: string) =>
      (await api('/api/shop/push/renew', { method: 'POST', cookie, body: { endpoint: APPLE + name } })).json()
    const put = (name: string, only_if_room?: boolean) => api('/api/shop/push', { method: 'PUT', cookie, body: { ...device(name), only_if_room } })
    expect((await api('/api/shop/push/renew', { method: 'POST', body: { endpoint: `${APPLE}d0` } })).status).toBe(401)
    expect(await known('d0')).toEqual({ device: 'unknown' })
    for (let i = 0; i < MAX_DEVICES; i++) {
      await inShop((_, shop) => void (shop.clock = () => seconds(i)))
      expect((await put(`d${i}`, true)).status).toBe(204)
    }
    expect(await errorCode(await put('extra', true))).toBe('too_many_devices')
    expect((await put('d0', true)).status).toBe(204) // one of them already
    await inShop((_, shop) => void (shop.clock = () => seconds(60)))
    expect(await known('d1')).toEqual({ device: 'known' }) // now among the latest
    expect((await put('extra')).status).toBe(204) // someone switched it on there
    expect([await known('d1'), await known('d2')]).toEqual([{ device: 'known' }, { device: 'unknown' }])
  })
  it('keeps the latest few', () =>
    inShop((s, shop) => {
      for (let i = 0; i <= MAX_DEVICES; i++) {
        shop.clock = () => seconds(i)
        s.addPushDevice({ ...device(`d${i}`), origin: 'https://x' })
      }
      expect(s.pushDevices().map((d) => d.endpoint).sort()).toEqual([1, 2, 3, 4, 5].map((i) => `${APPLE}d${i}`))
    }))
})
