import { useCallback, useEffect, useRef, useState } from 'react'
import { api, ApiError, errorText } from './api'
import { pushDevice, type Address } from './device'
import { deviceState, pushState } from './rules'

/**
 * Notifications for new orders while another app is open. A page in the
 * background makes no sound (iPads stop it altogether), so these come from the
 * device itself. An iPad or iPhone has them only for a page on its home screen.
 */
const WANTED = 'kitchen-push' // this device's choice, kept over logins and new PINs
const RENEW_MS = 5 * 60_000
const PATIENCE_MS = 5_000 // logging out does not wait longer for the browser

const isWanted = () => localStorage.getItem(WANTED) === '1'
const stateNow = () =>
  deviceState({
    userAgent: navigator.userAgent,
    touchPoints: navigator.maxTouchPoints,
    onHomeScreen: matchMedia('(display-mode: standalone)').matches || (navigator as { standalone?: boolean }).standalone === true,
    hasPush: 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window,
    permission: 'Notification' in window ? Notification.permission : 'default',
    wanted: isWanted(),
  })

const registration = () => navigator.serviceWorker.getRegistration('/shop')
const keyText = (key: ArrayBuffer | null) =>
  btoa(String.fromCharCode(...new Uint8Array(key ?? new ArrayBuffer()))).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')

const address = (sub: PushSubscription): Address => ({
  endpoint: sub.endpoint,
  p256dh: keyText(sub.getKey('p256dh')),
  auth: keyText(sub.getKey('auth')),
  shopKey: keyText(sub.options.applicationServerKey),
  unsubscribe: () => sub.unsubscribe(),
})
const thisDevice = pushDevice(
  {
    address: async () => {
      const sub = await (await registration())?.pushManager.getSubscription()
      return sub ? address(sub) : null
    },
    subscribe: async (shopKey) => {
      const { pushManager } = await navigator.serviceWorker.ready
      return address(await pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: shopKey }))
    },
  },
  {
    key: async () => {
      await navigator.serviceWorker.register('/sw.js', { scope: '/shop' }) // also brings a new version of it
      return (await api.shopPushKey()).public_key
    },
    renew: async (endpoint) => (await api.shopPushRenew(endpoint)).device,
    add: ({ endpoint, p256dh, auth }, only_if_room) => api.shopPushAdd({ endpoint, p256dh, auth, only_if_room }),
    remove: (endpoint) => api.shopPushRemove(endpoint),
  },
  () => stateNow() === 'on',
)

/**
 * Before logging out: a device nobody is logged in on must not go on showing orders. It comes back
 * with the next login, or with `resumePush` when logging out did not work.
 */
export async function pausePush() {
  if (!('serviceWorker' in navigator)) return
  await Promise.race([thisDevice.pause(), new Promise((done) => setTimeout(done, PATIENCE_MS))])
}
export const resumePush = () => thisDevice.resume()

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
  const [wanted, setWanted] = useState(isWanted)
  const look = useCallback(() => { // it may have changed in the device's settings
    setDevice(stateNow())
    setWanted(isWanted())
  }, [])
  const { state, silent } = pushState(device, wanted, known)

  const join = useCallback(async (asked: boolean) => {
    let forgotten = false
    try {
      const endpoint = await thisDevice.join(asked, () => (forgotten = true))
      if (endpoint) setKnown(true)
      setError('')
      return endpoint
    } catch (e) {
      // Without a connection the shop still notifies it; the board says itself that it is offline.
      setKnown(knownNow.current === true && !forgotten && noAnswer(e))
      throw e
    } finally {
      look()
    }
  }, [setKnown, look])
  const run = useCallback(async (job: () => Promise<unknown>) => {
    setBusy(true)
    setError('')
    try {
      await job()
    } catch (e) {
      setError(`ตั้งแจ้งเตือนไม่สำเร็จ ${errorText(e)}`)
    } finally {
      look()
      setBusy(false)
    }
  }, [look])

  /** Asks the shop whether it still notifies this device, and signs it up again if not. */
  const renew = useCallback(async () => {
    await join(false).catch((e) => setError(knownNow.current ? '' : errorText(e)))
  }, [join])
  // With every login, whenever someone comes back to the page, and now and then.
  useEffect(() => {
    if (!authed) return
    resumePush()
    const check = () => {
      if (document.visibilityState === 'visible') renew()
    }
    check()
    const t = setInterval(check, RENEW_MS)
    document.addEventListener('visibilitychange', check)
    return () => {
      clearInterval(t)
      document.removeEventListener('visibilitychange', check)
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
      await thisDevice.leave()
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
  return { state, silent, busy, error, turnOn, turnOff, test, renew }
}
export type Push = ReturnType<typeof usePush>
