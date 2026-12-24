// Signing this device up for the shop's notifications, and off again. The browser and the shop
// are handed in, so test/device.test.mjs can run it.

/** A browser's subscription, its keys as text. */
export interface Address {
  endpoint: string
  p256dh: string
  auth: string
  shopKey: string // the shop it was made for
  unsubscribe(): Promise<unknown>
}
export interface Browser {
  address(): Promise<Address | null>
  subscribe(shopKey: string): Promise<Address>
}
export interface Shop {
  key(): Promise<string>
  renew(endpoint: string): Promise<'known' | 'unknown' | 'gone'>
  add(address: Address, onlyIfRoom: boolean): Promise<unknown>
  remove(endpoint: string): Promise<unknown>
}

export function pushDevice(browser: Browser, shop: Shop, isWanted: () => boolean) {
  // One after the other: a renewal must not sign the device up again while it is being switched off.
  let last: Promise<unknown> = Promise.resolve()
  let paused = false
  function inTurn<T>(job: () => Promise<T>): Promise<T> {
    const mine = last.then(job, job)
    last = mine.catch(() => {})
    return mine
  }

  async function signUp(asked: boolean, forgotten: () => void): Promise<string> {
    const key = await shop.key()
    let address = await browser.address()
    if (address) {
      const state = address.shopKey === key ? await shop.renew(address.endpoint) : 'gone' // or one of a shop that was set up anew
      if (state === 'known') return address.endpoint
      if (state === 'gone') { // the browser may still hold on to an address that has stopped working
        await address.unsubscribe()
        address = null
      }
    }
    forgotten()
    address ??= await browser.subscribe(key)
    await shop.add(address, !asked)
    return address.endpoint
  }
  async function drop() {
    const address = await browser.address()
    if (!address) return
    await shop.remove(address.endpoint).catch(() => {})
    await address.unsubscribe()
  }

  return {
    /**
     * Tells the shop where this device is reached, and returns that address, or null when it is not to
     * be notified. By itself (not `asked` for by a person) it takes no other device's place.
     * `forgotten` runs when the shop turns out not to know it.
     */
    join: (asked: boolean, forgotten: () => void) => inTurn(async () => (paused || !isWanted() ? null : signUp(asked, forgotten))),
    leave: () => inTurn(drop),
    /** While logging out: signs off, and no renewal signs it up again before `resume`. */
    pause() {
      paused = true
      return inTurn(drop)
    },
    resume() {
      paused = false
    },
  }
}
