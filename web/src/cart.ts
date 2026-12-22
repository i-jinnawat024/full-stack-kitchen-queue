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
  sent: boolean // may have reached the shop: a try had no clear answer yet
}

const NAME = 'cart'
// After this it is another meal. Its order, if there is one, is in the list.
const KEEP_MS = 6 * 60 * 60_000

export const emptyCart = (): SavedCart => ({ key: crypto.randomUUID(), lines: [], note: '', method: 'cash', sent: false })

// This window's own copy comes first. The shared one is for a page that was
// closed; another window may have put its own cart there since.
const stores = [() => sessionStorage, () => localStorage]

function read(store: () => Storage): SavedCart | null {
  try {
    const c = JSON.parse(store().getItem(NAME) ?? 'null') as (SavedCart & { at: number }) | null
    return c && c.key && Array.isArray(c.lines) && Date.now() - c.at < KEEP_MS ? c : null
  } catch {
    return null // storage is switched off in this browser, or not ours
  }
}

export const loadCart = (): SavedCart => read(stores[0]) ?? read(stores[1]) ?? emptyCart()

/** Keeps the cart, unless it is empty and was never sent. */
export function saveCart(cart: SavedCart) {
  if (cart.lines.length === 0 && !cart.sent) return dropCart(cart.key)
  for (const store of stores) {
    try {
      store().setItem(NAME, JSON.stringify({ ...cart, at: Date.now() }))
    } catch {
      // kept on screen only
    }
  }
}

/** Forgets this cart, but not one that another window put there. */
export function dropCart(key: string) {
  for (const store of stores) if (read(store)?.key === key) store().removeItem(NAME)
}
