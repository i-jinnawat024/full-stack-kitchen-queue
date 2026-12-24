import { useCallback, useEffect, useRef, useState } from 'react'
import { api, ApiError, errorText } from './api'
import { deviceState, type DeviceState } from './rules'

/**
 * Notifications for new orders while another app is open. A page in the
 * background makes no sound (iPads stop it altogether), so these come from the
 * device itself. An iPad or iPhone has them only for a page on its home screen.
 */
export type PushState = DeviceState | 'lost' // switched on here, but the shop does not notify this device

const WANTED = 'kitchen-push' // this device's choice, kept over logins and new PINs
const RENEW_MS = 5 * 60_000
const PATIENCE_MS = 5_000 // logging out does not wait longer for the browser

const stateNow = () =>
  deviceState({
    userAgent: navigator.userAgent,
    touchPoints: navigator.maxTouchPoints,
    onHomeScreen: matchMedia('(display-mode: standalone)').matches || (navigator as { standalone?: boolean }).standalone === true,
    hasPush: 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window,
    permission: 'Notification' in window ? Notification.permission : 'default',
    wanted: localStorage.getItem(WANTED) === '1',
  })

const registration = () => navigator.serviceWorker.getRegistration('/shop')
const keyText = (key: ArrayBuffer | null) =>
  btoa(String.fromCharCode(...new Uint8Array(key ?? new ArrayBuffer()))).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')

// One after the other: a renewal must not sign a device up again while it is being switched off.
let last: Promise<unknown> = Promise.resolve()
function inTurn<T>(job: () => Promise<T>): Promise<T> {
  const mine = last.then(job, job)
  last = mine.catch(() => {})
  return mine
}

/**
 * Tells the shop where this device is reached, and returns that address. By itself (not `asked` for by
 * a person) it takes no other device's place. `forgotten` runs when the shop turns out not to know it.
 */
async function signUp(asked: boolean, forgotten: () => void): Promise<string> {
  await navigator.serviceWorker.register('/sw.js', { scope: '/shop' })
  const { pushManager } = await navigator.serviceWorker.ready
  const { public_key } = await api.shopPushKey()
  let sub = await pushManager.getSubscription()
  if (sub) {
    const sameShop = keyText(sub.options.applicationServerKey) === public_key // or one that was set up anew
    const device = sameShop ? (await api.shopPushRenew(sub.endpoint)).device : 'gone'
    if (device === 'known') return sub.endpoint
    if (device === 'gone') { // the browser may still hold on to an address that has stopped working
      await sub.unsubscribe()
      sub = null
    }
  }
  forgotten()
  sub ??= await pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: public_key })
  await api.shopPushAdd({ endpoint: sub.endpoint, p256dh: keyText(sub.getKey('p256dh')), auth: keyText(sub.getKey('auth')), only_if_room: !asked })
  return sub.endpoint
}

async function drop() {
  const sub = await (await registration())?.pushManager.getSubscription()
  if (!sub) return
  await api.shopPushRemove(sub.endpoint).catch(() => {})
  await sub.unsubscribe()
}

/** Before logging out: a device nobody is logged in on must not go on showing orders. It comes back with the next login. */
export async function pausePush() {
  if (stateNow() !== 'on') return
  await Promise.race([inTurn(drop), new Promise((done) => setTimeout(done, PATIENCE_MS))])
}

/** Takes the notifications away once the orders are dealt with. */
export async function clearNotices() {
  if (!('serviceWorker' in navigator)) return
  for (const n of (await (await registration())?.getNotifications()) ?? []) n.close()
}

/** No answer from the shop, which says nothing about whether it knows this device. */
const noAnswer = (e: unknown) => !(e instanceof DOMException) && !(e instanceof ApiError && e.status < 500)

export function usePush(authed: boolean) {
  const [device, setDevice] = useState(stateNow)
  const [known, showKnown] = useState<boolean | null>(null) // by the shop; null: not heard yet
  const knownNow = useRef<boolean | null>(null)
  const setKnown = useCallback((k: boolean | null) => {
    knownNow.current = k
    showKnown(k)
  }, [])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const state: PushState = device === 'on' && known === false ? 'lost' : device

  const join = useCallback(async (asked: boolean) => {
    let forgotten = false
    try {
      const endpoint = await inTurn(async () => (stateNow() === 'on' ? signUp(asked, () => (forgotten = true)) : null))
      if (endpoint) setKnown(true)
      setError('')
      return endpoint
    } catch (e) {
      // Without a connection the shop still notifies it; the board says itself that it is offline.
      setKnown(knownNow.current === true && !forgotten && noAnswer(e))
      throw e
    } finally {
      setDevice(stateNow())
    }
  }, [setKnown])
  const run = useCallback(async (job: () => Promise<unknown>) => {
    setBusy(true)
    setError('')
    try {
      await job()
    } catch (e) {
      setError(`ตั้งแจ้งเตือนไม่สำเร็จ ${errorText(e)}`)
    } finally {
      setDevice(stateNow())
      setBusy(false)
    }
  }, [])

  /** Asks the shop whether it still notifies this device, and signs it up again if not. */
  const renew = useCallback(async () => {
    if (stateNow() !== 'on') return setDevice(stateNow()) // it may have changed in the device's settings
    await join(false).catch((e) => setError(knownNow.current ? '' : errorText(e)))
  }, [join])
  // With every login, whenever someone comes back to the page, and now and then.
  useEffect(() => {
    if (!authed) return
    const look = () => {
      if (document.visibilityState === 'visible') renew()
    }
    look()
    const t = setInterval(look, RENEW_MS)
    document.addEventListener('visibilitychange', look)
    return () => {
      clearInterval(t)
      document.removeEventListener('visibilitychange', look)
    }
  }, [authed, renew])

  const turnOn = () => {
    // Asked for first, straight from the tap: iPads refuse the question later on.
    const answer = Notification.requestPermission()
    return run(async () => {
      if ((await answer) !== 'granted') return
      localStorage.setItem(WANTED, '1')
      await join(true)
    })
  }
  const turnOff = () =>
    run(async () => {
      localStorage.removeItem(WANTED)
      setKnown(null)
      await inTurn(drop)
    })
  const test = () =>
    run(async () => {
      const endpoint = await join(true)
      if (!endpoint) return
      try {
        await api.shopPushTest(endpoint)
      } catch (e) {
        if (!noAnswer(e) || (e instanceof ApiError && e.code === 'push_failed')) setKnown(false)
        throw e
      }
    })
  return { state, busy, error, turnOn, turnOff, test, renew }
}
export type Push = ReturnType<typeof usePush>
