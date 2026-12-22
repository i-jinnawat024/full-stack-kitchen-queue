import liff from '@line/liff'
import { setAuthHeaders } from './api'

const LIFF_ID = import.meta.env.VITE_LIFF_ID as string | undefined

export interface Session {
  mode: 'liff' | 'dev'
  name: string
}

/**
 * Customer login.
 * - With VITE_LIFF_ID: LIFF login, then every API call carries the LINE ID
 *   token, which the server verifies with LINE.
 * - Without it (dev): you are "dev-user", or ?devUser=alice to act as
 *   another customer, so you can test several customers in different tabs.
 */
export async function initCustomerAuth(): Promise<Session> {
  if (!LIFF_ID) {
    const fromUrl = new URLSearchParams(location.search).get('devUser')
    if (fromUrl) sessionStorage.setItem('devUser', fromUrl)
    const user = sessionStorage.getItem('devUser') ?? 'dev-user'
    setAuthHeaders(async () => ({ 'X-Dev-User': user }))
    return { mode: 'dev', name: user }
  }

  await liff.init({ liffId: LIFF_ID })
  if (!liff.isLoggedIn()) {
    liff.login({ redirectUri: location.href })
    return new Promise(() => {}) // the page is navigating away
  }
  setAuthHeaders(async () => {
    // ID tokens expire. Log in again a minute before that, rather than
    // letting a request fail halfway through ordering.
    const decoded = liff.getDecodedIDToken()
    if (decoded?.exp && decoded.exp * 1000 < Date.now() + 60_000) {
      liff.logout()
      liff.login({ redirectUri: location.href })
      await new Promise(() => {})
    }
    return { Authorization: `Bearer ${liff.getIDToken()}` }
  })
  return { mode: 'liff', name: liff.getDecodedIDToken()?.name ?? '' }
}

/** LINE can only message people who added the shop as a friend. False only when we know they have not. */
export async function isFriend(): Promise<boolean> {
  if (!LIFF_ID) return true
  try {
    return (await liff.getFriendship()).friendFlag
  } catch {
    return true // the shop's LINE account is not linked to this login: nothing the customer can do
  }
}
export const addFriend = () => liff.requestFriendship()
