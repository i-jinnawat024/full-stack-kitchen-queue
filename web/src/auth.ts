import liff from '@line/liff'
import { ApiError, setAuthHeaders } from './api'

const LIFF_ID = import.meta.env.VITE_LIFF_ID as string | undefined

export interface Session {
  mode: 'liff' | 'dev'
  name: string
  user: string // tells customers who share a browser apart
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
    return { mode: 'dev', name: user, user }
  }

  await liff.init({ liffId: LIFF_ID })
  if (!liff.isLoggedIn()) {
    liff.login({ redirectUri: location.href })
    return new Promise(() => {}) // the page is navigating away
  }
  let leaving: Promise<never> | undefined
  const tooOld = tokenCheck()
  setAuthHeaders(async () => {
    // ID tokens expire after an hour. Log in again a minute before that, rather
    // than letting a request fail halfway through ordering. The cart is kept.
    if (!leaving && tooOld()) leaving = loginAgain()
    if (leaving) await leaving
    return { Authorization: `Bearer ${liff.getIDToken()}` }
  })
  const me = liff.getDecodedIDToken()
  return { mode: 'liff', name: me?.name ?? '', user: me?.sub ?? '' }
}

const RENEWED = 'login-renewed' // when this window last left for a new login

/**
 * Tells whether the token needs renewing. Right after a new login the token is
 * fresh, whatever this phone's clock says: with a clock that runs ahead, going
 * by the clock would renew it again and again without end.
 */
function tokenCheck(): () => boolean {
  let fresh = false
  try {
    fresh = Math.abs(Date.now() - Number(sessionStorage.getItem(RENEWED))) < 5 * 60_000
  } catch {
    // storage is switched off
  }
  if (fresh) return () => performance.now() > 50 * 60_000 // the age of this page
  return () => {
    const exp = liff.getDecodedIDToken()?.exp
    return !!exp && exp * 1000 < Date.now() + 60_000
  }
}

/** Leaves the page for a new login. Fails if the page is still here after a while. */
function loginAgain(): Promise<never> {
  try {
    sessionStorage.setItem(RENEWED, String(Date.now()))
  } catch {
    // storage is switched off
  }
  liff.logout()
  // Inside LINE, login() is not allowed: init() logs in by itself when the page loads.
  if (liff.isInClient()) location.reload()
  else liff.login({ redirectUri: location.href })
  return new Promise((_, fail) =>
    setTimeout(() => fail(new ApiError(401, 'login', 'ต้องเข้าสู่ระบบ LINE ใหม่ ปิดหน้านี้แล้วเปิดอีกครั้ง')), 20_000),
  )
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
