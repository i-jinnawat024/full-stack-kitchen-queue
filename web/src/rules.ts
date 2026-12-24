// Decisions of the two pages that are easy to get wrong. Without a browser or a server, so test/rules.test.mjs can run them.

/** What the device allows. The shop knowing the device is another matter: see `usePush`. */
export type DeviceState =
  | 'install' // iPad or iPhone, in a browser: has to be put on the home screen first
  | 'old' // on the home screen of an iPad that cannot do it
  | 'unsupported'
  | 'blocked' // refused in the device's settings; only the person can undo that
  | 'off'
  | 'on'

export function deviceState(d: {
  userAgent: string
  touchPoints: number
  onHomeScreen: boolean
  hasPush: boolean
  permission: NotificationPermission
  wanted: boolean // switched on here
}): DeviceState {
  // An iPad says it is a Mac, but no Mac has a touch screen.
  const apple = /iPad|iPhone|iPod/.test(d.userAgent) || (/Macintosh/.test(d.userAgent) && d.touchPoints > 1)
  // First, whatever the browser says it has: outside the home screen it never works there.
  if (apple && !d.onHomeScreen) return 'install'
  if (!d.hasPush) return apple ? 'old' : 'unsupported'
  if (d.permission === 'denied') return 'blocked'
  return d.permission === 'granted' && d.wanted ? 'on' : 'off'
}

/**
 * What to show about notifications: `lost` when they were switched on here but do not come and one tap
 * may bring them back. `silent` whenever they were switched on and do not come: whoever relies on them has to know.
 */
export function pushState(device: DeviceState, wanted: boolean, knownByShop: boolean | null): { state: DeviceState | 'lost'; silent: boolean } {
  const lost = wanted && (device === 'off' || (device === 'on' && knownByShop === false))
  return { state: lost ? 'lost' : device, silent: lost || (wanted && device === 'blocked') }
}

/**
 * Keeps the page logged in while a new PIN ends its old login: the shop says "changed" to every screen
 * before this one has its new login, so requests with the old one fail in between.
 */
export function loginGuard() {
  let changing = 0
  let version = 0
  return {
    /** Runs a request. A 401 comes out only when the login is really over; otherwise it is a NotNow. */
    async ask<T>(request: () => Promise<T>): Promise<T> {
      if (changing > 0) throw new NotNow()
      const mine = version
      try {
        return await request()
      } catch (e) {
        if ((e as { status?: number }).status === 401 && (changing > 0 || mine !== version)) throw new NotNow()
        throw e
      }
    },
    /** Runs what changes the PIN, then always `after`: by then the new login counts, and whatever was held back has to be asked again. */
    async change<T>(job: () => Promise<T>, after: () => void): Promise<T> {
      changing++
      try {
        return await job()
      } finally {
        changing--
        version++
        after()
      }
    },
  }
}
export class NotNow extends Error {}

/** The pickup time in the cart: as soon as possible, "later" but not chosen yet, or the time itself (ISO). */
export const SOON = ''
export const LATER = 'later'
export const isTime = (pickup: string) => pickup !== SOON && pickup !== LATER

/**
 * Whether a time has to be chosen before ordering. After a try without an answer (`unsure`) the same
 * order goes out again whatever the clock says, but never one without the time the customer asked to choose.
 */
export const mustChooseTime = (pickup: string, missed: boolean, unsure: boolean) => pickup === LATER || (missed && !unsure)

/** The button under the cart. */
export function orderButton(s: { submitting: boolean; empty: boolean; mustChoose: boolean; open: boolean; unsure: boolean }) {
  return {
    disabled: s.submitting || s.empty || s.mustChoose || (!s.open && !s.unsure),
    says: s.submitting ? ('sending' as const) : s.mustChoose ? ('choose a time' as const) : ('order' as const),
  }
}
