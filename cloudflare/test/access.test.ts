import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { api, codeOf, cookiesOf, dish, env, errorCode, inShop, newShop, type Req } from './helpers'

beforeEach(newShop)
afterEach(() => {
  env.PROMPTPAY_ID = '0812345678'
  delete env.OWNER_PIN
})
const login = (pin: string) => api('/api/shop/login', { method: 'POST', body: { pin } })
const works = async (pin: string) => (await login(pin)).status === 204
const cookie = async (pin: string) => cookiesOf(await login(pin))
const change = (cookie: string, body: object, r: Req = {}) =>
  api('/api/shop/access', { method: 'PATCH', cookie, body: { owner_pin: '123456', ...body }, ...r })
const board = async (cookie: string) => (await api('/api/shop/orders', { cookie })).status

describe('PINs changed on the shop page', () => {
  it('count at once and log out every other screen', async () => {
    const [boss, otherBoss, staff] = [await cookie('123456'), await cookie('123456'), await cookie('1234')]
    const res = await change(boss, { new_shop_pin: 'new-staff', new_owner_pin: 'new-owner' })
    expect(res.status).toBe(200)
    expect([await board(boss), await board(otherBoss), await board(staff)]).toEqual([401, 401, 401])
    expect(await (await api('/api/shop/settings', { cookie: cookiesOf(res) })).json()).toMatchObject({ is_owner: true }) // this one stays in
    for (const [pin, ok] of [['new-staff', true], ['new-owner', true], ['1234', false], ['123456', false]] as const) expect([pin, await works(pin)]).toEqual([pin, ok])
    expect(await (await api('/api/shop/settings', { cookie: await cookie('new-staff') })).json()).toMatchObject({ is_owner: false })
  })
  it('a login on its way when the PIN changes counts for nothing', () =>
    inShop((s) => {
      const pins = { shop: '1234', owner: '123456' }
      const old = s.login('1234', pins)!
      expect(old).toEqual({ role: 'shop', epoch: s.sessionEpoch() })
      const { newEpoch } = s.updateAccess({ ownerPin: '123456', newShopPin: 'new-staff' }, pins)
      expect(newEpoch).toBe(s.sessionEpoch())
      expect(old.epoch).not.toBe(newEpoch)
      expect(s.login('1234', pins)).toBeNull()
      const device = { endpoint: 'https://web.push.apple.com/x', p256dh: '', auth: '', origin: '' }
      expect(codeOf(() => s.addPushDevice(device, false, old.epoch))).toBe('unauthorized')
      expect(s.pushDevices()).toEqual([])
    }))
  it('one alone leaves the other as it was', async () => {
    await change(await cookie('123456'), { new_shop_pin: 'new-staff' })
    expect([await works('new-staff'), await works('123456'), await works('1234')]).toEqual([true, true, false])
  })
  it('need the PIN in use, though the tablet is logged in, and few guesses', async () => {
    const boss = await cookie('123456')
    expect((await change(await cookie('1234'), { new_shop_pin: 'new-staff' })).status).toBe(403)
    const guesses = []
    for (let i = 0; i < 6; i++) guesses.push(await errorCode(await change(boss, { owner_pin: 'wrong', promptpay_id: '' }, { ip: '198.51.100.7' })))
    expect(guesses).toEqual([...Array(5).fill('wrong_pin'), 'rate_limited'])
    expect(await inShop((s) => s.promptPayId())).toBe('0812345678')
  })
  it('refuses short, spaced and equal ones, and then changes nothing', async () => {
    const boss = await cookie('123456')
    for (const bad of [{ new_shop_pin: 'short' }, { new_owner_pin: 'with space' }, { new_shop_pin: 'same-same', new_owner_pin: 'same-same' }, {}, { promptpay_id: '12' }, { new_shop_pin: 'new-staff', promptpay_id: '12' }]) {
      expect([bad, await errorCode(await change(boss, bad))]).toEqual([bad, 'invalid'])
    }
    await inShop((s) => expect(s.sessionEpoch()).toBe(''))
    const now = cookiesOf(await change(boss, { new_shop_pin: 'new-staff' }))
    expect(await errorCode(await change(now, { new_owner_pin: 'new-staff' }))).toBe('invalid')
    expect(await board(now)).toBe(200)
  })
  it('a forgotten owner PIN is replaced by deploying another one', async () => {
    await change(await cookie('123456'), { new_owner_pin: 'forgotten', new_shop_pin: 'new-staff' })
    env.OWNER_PIN = 'deployed-again'
    expect([await works('deployed-again'), await works('forgotten'), await works('new-staff')]).toEqual([true, false, true])
  })
  it('a deployed owner PIN that the staff already use does not make them the owner', async () => {
    await change(await cookie('123456'), { new_shop_pin: 'new-staff' })
    env.OWNER_PIN = 'new-staff'
    const both = await cookie('new-staff')
    expect(await (await api('/api/shop/settings', { cookie: both })).json()).toMatchObject({ is_owner: false })
    expect((await change(both, { owner_pin: 'new-staff', promptpay_id: '' })).status).toBe(403)
    env.OWNER_PIN = 'another-one'
    expect(await errorCode(await change(await cookie('another-one'), { owner_pin: 'another-one', new_shop_pin: 'another-one' }))).toBe('invalid')
  })
  it('make the shop forget its devices, which a number for transfers does not', async () => {
    const devices = () => inShop((s) => s.pushDevices().length)
    await inShop((s) => s.addPushDevice({ endpoint: 'https://web.push.apple.com/x', p256dh: '', auth: '', origin: '' }))
    const boss = await cookie('123456')
    await change(boss, { promptpay_id: '0899999999' })
    expect(await devices()).toBe(1)
    await change(boss, { new_shop_pin: 'new-staff' })
    expect(await devices()).toBe(0)
  })
  it('never leave in a backup, nor as plain text in the database', async () => {
    const now = cookiesOf(await change(await cookie('123456'), { new_shop_pin: 'new-staff', new_owner_pin: 'new-owner', promptpay_id: '0899999999' }))
    const file = await (await api('/api/shop/backup', { cookie: now })).text()
    for (const secret of ['new-staff', 'new-owner', '0899999999', 'shop_pin', 'session_epoch']) expect(file).not.toContain(secret)
    await inShop((_, __, state) => expect(JSON.stringify(state.storage.sql.exec('SELECT * FROM shop_settings').toArray())).not.toMatch(/new-staff|new-owner/))
  })
})

describe('the PromptPay number set on the shop page', () => {
  const qr = async () => {
    const id = await inShop((s) => dish(s))
    const res = await api('/api/orders', {
      method: 'POST', user: 'UA', headers: { 'Idempotency-Key': `key-${id}-xx` }, body: { items: [{ menu_item_id: id, qty: 1 }], payment_method: 'promptpay' },
    })
    return ((await res.json()) as { pay_qr?: string }).pay_qr
  }
  it('counts at once, also for a bill that is already open', async () => {
    const boss = await cookie('123456')
    expect(await qr()).toContain('0066812345678')
    expect(await (await change(boss, { promptpay_id: '089-999-9999' })).json()).toMatchObject({ promptpay_id: '0899999999' })
    expect(await board(boss)).toBe(200) // nobody is logged out for this
    expect(await (await api('/api/orders/mine', { user: 'UA' })).text()).toContain('0066899999999')
    expect(await (await api('/api/shop/settings', { cookie: await cookie('1234') })).json()).not.toHaveProperty('promptpay_id')
  })
  it('works for a shop deployed without one, and can be switched off', async () => {
    delete env.PROMPTPAY_ID
    const methods = async () => ((await (await api('/api/status')).json()) as { payment_methods: string[] }).payment_methods
    const boss = await cookie('123456')
    expect(await methods()).toEqual(['cash'])
    await change(boss, { promptpay_id: '1234567890123' })
    expect(await methods()).toEqual(['cash', 'promptpay'])
    env.PROMPTPAY_ID = '0812345678'
    await change(boss, { promptpay_id: '' })
    expect(await methods()).toEqual(['cash'])
  })
})
