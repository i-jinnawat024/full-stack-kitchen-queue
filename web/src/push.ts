import { useCallback, useEffect, useState } from 'react'
import { api, errorText } from './api'

/**
 * Notifications for new orders while another app is open. A page in the
 * background makes no sound (iPads stop it altogether), so these come from the
 * device itself. An iPad or iPhone has them only for a page on its home screen.
 */
export type PushState =
  | 'install' // iPad or iPhone, in a browser: has to be put on the home screen first
  | 'old' // on the home screen of an iPad that cannot do it
  | 'unsupported'
  | 'blocked' // refused in the device's settings; only the person can undo that
  | 'off'
  | 'on'

const WANTED = 'kitchen-push' // this device's choice, kept over logins and new PINs

// An iPad says it is a Mac, but no Mac has a touch screen.
const isApple = () => /iPad|iPhone|iPod/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1)
const isOnHomeScreen = () => matchMedia('(display-mode: standalone)').matches || (navigator as { standalone?: boolean }).standalone === true

function stateNow(): PushState {
  if (!('serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window)) {
    return !isApple() ? 'unsupported' : isOnHomeScreen() ? 'old' : 'install'
  }
  if (Notification.permission === 'denied') return 'blocked'
  return Notification.permission === 'granted' && localStorage.getItem(WANTED) === '1' ? 'on' : 'off'
}

const registration = () => navigator.serviceWorker.getRegistration('/shop')
const keyText = (key: ArrayBuffer | null) =>
  btoa(String.fromCharCode(...new Uint8Array(key ?? new ArrayBuffer()))).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')

/** Tells the shop where this device is reached. Safe to repeat: it may have been forgotten there. */
async function signUp(): Promise<string> {
  await navigator.serviceWorker.register('/sw.js', { scope: '/shop' })
  const { pushManager } = await navigator.serviceWorker.ready
  const { public_key } = await api.shopPushKey()
  let sub = await pushManager.getSubscription()
  if (sub && keyText(sub.options.applicationServerKey) !== public_key) { // from a shop that was set up anew
    await sub.unsubscribe()
    sub = null
  }
  sub ??= await pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: public_key })
  await api.shopPushAdd({ endpoint: sub.endpoint, p256dh: keyText(sub.getKey('p256dh')), auth: keyText(sub.getKey('auth')) })
  return sub.endpoint
}

/** Before logging out: a device nobody is logged in on must not go on showing orders. It comes back with the next login. */
export async function pausePush() {
  if (stateNow() !== 'on') return
  const sub = await (await registration())?.pushManager.getSubscription()
  if (!sub) return
  await api.shopPushRemove(sub.endpoint).catch(() => {})
  await sub.unsubscribe()
}

/** Takes the notifications away once the orders are dealt with. */
export async function clearNotices() {
  if (!('serviceWorker' in navigator)) return
  for (const n of (await (await registration())?.getNotifications()) ?? []) n.close()
}

export function usePush(authed: boolean) {
  const [state, setState] = useState(stateNow)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const run = useCallback(async (job: () => Promise<unknown>) => {
    setBusy(true)
    setError('')
    try {
      await job()
    } catch (e) {
      setError(`ตั้งแจ้งเตือนไม่สำเร็จ ${errorText(e)}`)
    } finally {
      setState(stateNow())
      setBusy(false)
    }
  }, [])

  // With every login and every opening of the page.
  const renew = useCallback(() => (stateNow() === 'on' ? run(signUp) : undefined), [run])
  useEffect(() => {
    if (authed) renew()
  }, [authed, renew])
  // Someone may come back from the device's settings.
  useEffect(() => {
    const look = () => setState(stateNow())
    document.addEventListener('visibilitychange', look)
    return () => document.removeEventListener('visibilitychange', look)
  }, [])

  const turnOn = () => {
    // Asked for first, straight from the tap: iPads refuse the question later on.
    const asked = Notification.requestPermission()
    return run(async () => {
      if ((await asked) !== 'granted') return
      await signUp()
      localStorage.setItem(WANTED, '1')
    })
  }
  const turnOff = () =>
    run(async () => {
      await pausePush()
      localStorage.removeItem(WANTED)
    })
  const test = () => run(async () => api.shopPushTest(await signUp()))
  return { state, busy, error, turnOn, turnOff, test, renew }
}
export type Push = ReturnType<typeof usePush>
