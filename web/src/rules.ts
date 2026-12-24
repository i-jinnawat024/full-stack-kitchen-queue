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
 * Whether the login is really over when a request comes back with 401. A new PIN ends the login this
 * page used until then, so requests sent before its answer fail although the page stays logged in.
 */
export function loginGuard() {
  let changing = 0
  let version = 0
  return {
    /** Take one before each request. */
    ticket: () => version,
    changing: () => changing > 0,
    isOver: (ticket: number) => changing === 0 && ticket === version,
    async change<T>(job: () => Promise<T>): Promise<T> {
      changing++
      try {
        return await job()
      } finally {
        changing--
        version++
      }
    },
  }
}

/** The pickup time in the cart: as soon as possible, "later" but not chosen yet, or the time itself (ISO). */
export const SOON = ''
export const LATER = 'later'
export const isTime = (pickup: string) => pickup !== SOON && pickup !== LATER

/**
 * Whether a time has to be chosen before ordering. After a try without an answer (`unsure`) the same
 * order goes out again whatever the clock says, but never one without the time the customer asked to choose.
 */
export const mustChooseTime = (pickup: string, missed: boolean, unsure: boolean) => pickup === LATER || (missed && !unsure)
