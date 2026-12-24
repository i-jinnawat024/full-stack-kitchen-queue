import type { MenuItem, PaymentMethod } from './api'

export interface CartEntry {
  key: string // same dish + same options = same line
  item: MenuItem
  qty: number
  options: string[]
}

/**
 * The cart as kept in the browser, so that a reload, a new LINE login or
 * closing the page does not lose it.
 *
 * The key belongs to the cart from the start and stays until the server says
 * that this cart became an order. Whatever copy of the cart is sent, in
 * whatever window, the same key gets the same order back.
 */
export interface SavedCart {
  key: string
  lines: CartEntry[]
  note: string
  method: PaymentMethod
  pickup?: string // see CustomerPage; not in carts from before pickup times
  sent: boolean // may have reached the shop: a try had no clear answer yet
}
type Stored = SavedCart & { at: number }

// One entry per cart, so that windows with different carts leave each other
// alone: "cart:v1:<customer>:<cart key>". Raise the version when SavedCart
// changes; entries of another version are deleted, not read.
const ALL = 'cart:'
const VERSION = `${ALL}v1:`
const name = (user: string, key: string) => `${VERSION}${user}:${key}`

// After this it is another meal. Its order, if there is one, is in the list.
const KEEP_MS = 6 * 60 * 60_000

// This window's own copy comes first. The shared one is for a page that was closed.
const stores = [() => sessionStorage, () => localStorage]

// Not crypto.randomUUID: phones from before 2022 may not have it.
export const newCartKey = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('')
const emptyCart = (): SavedCart => ({ key: newCartKey(), lines: [], note: '', method: 'cash', sent: false })

const isLine = (l: CartEntry) => typeof l.item.price_satang === 'number' && l.qty > 0 && Array.isArray(l.options)

function read(store: Storage, entry: string): Stored | null {
  try {
    const c = JSON.parse(store.getItem(entry) ?? 'null') as Stored | null
    return entry.startsWith(VERSION) && c && c.lines.every(isLine) && Date.now() - c.at < KEEP_MS ? c : null
  } catch {
    return null
  }
}

/** This customer's cart in one store, after deleting what is too old for anyone. */
function newest(store: Storage, user: string): SavedCart | null {
  const found: Stored[] = []
  for (const entry of Object.keys(store).filter((k) => k.startsWith(ALL))) {
    const c = read(store, entry)
    if (!c) store.removeItem(entry)
    else if (entry === name(user, c.key)) found.push(c)
  }
  // One with food in it before an empty one, then one that may be an order already.
  const rank = (c: Stored) => (c.lines.length > 0 ? 2 : 0) + (c.sent ? 1 : 0)
  return found.sort((a, b) => rank(b) - rank(a) || b.at - a.at)[0] ?? null
}

export function loadCart(user: string): SavedCart {
  for (const store of stores) {
    try {
      const c = newest(store(), user)
      if (c) return c
    } catch {
      // storage is switched off in this browser
    }
  }
  return emptyCart()
}

/**
 * Keeps the cart. Also one that was emptied: its key may have been sent, from
 * here or from another window with the same cart, and must be used again.
 */
export function saveCart(user: string, cart: SavedCart) {
  for (const store of stores) {
    try {
      const entry = name(user, cart.key)
      if (cart.lines.length === 0 && !store().getItem(entry)) continue
      store().setItem(entry, JSON.stringify({ ...cart, at: Date.now() }))
    } catch {
      // kept on screen only
    }
  }
}

/** Forgets a cart that became an order. */
export function dropCart(user: string, key: string) {
  for (const store of stores) {
    try {
      store().removeItem(name(user, key))
    } catch {
      // nothing was kept
    }
  }
}
