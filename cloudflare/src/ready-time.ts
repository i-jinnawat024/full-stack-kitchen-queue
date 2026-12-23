// Guesses when an order will be ready from how the kitchen did lately. No database or HTTP here.
import { MINUTE } from './domain.ts' // with .ts: Node runs this file too, for scripts/ready-time.ts

/** An order the kitchen finished. */
export interface Finished {
  joined: number // when the kitchen could start: ordered, or for a transfer when the shop saw the money
  ready: number
  ahead: number // orders in front of it when it joined
}
export interface Window {
  from: number
  by: number
}

/** Open longer than this: forgotten, not cooking. Such orders are neither counted in the queue nor learned from. */
export const FORGOTTEN_MS = 6 * 60 * MINUTE
export const LOOK_BACK = 20 // finished orders to learn from
export const MIN_ORDERS = 10 // fewer than this is a guess, so nothing is said
const MIN_GAPS = 3
const STEP = 5 * MINUTE

const median = (list: number[]) => {
  const s = [...list].sort((a, b) => a - b)
  const mid = s.length >> 1
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2
}

/**
 * When an order that joins now, behind `ahead` others, should be ready:
 * cooking one order + the orders in front x the kitchen's pace. Null when too little is known.
 */
export function readyWindow(finished: Finished[], now: number, ahead: number): Window | null {
  const list = [...finished].sort((a, b) => a.ready - b.ready)
  if (list.length < MIN_ORDERS) return null

  // The pace: time between two orders leaving, when the second was already waiting. It fits a kitchen that cooks several at once.
  const gaps = list.slice(1).flatMap((f, i) => (f.joined < list[i].ready ? [f.ready - list[i].ready] : []))
  const pace = gaps.length >= MIN_GAPS ? median(gaps) : median(list.map((f) => f.ready - f.joined))
  // Without the time each one stood in line, or the queue would count twice.
  const cooking = Math.max(median(list.map((f) => f.ready - f.joined - f.ahead * pace)), MINUTE)

  const wait = cooking + ahead * pace
  // Being early costs a customer less than being late, so there is more room on the late side.
  const from = Math.max(Math.floor((now + wait * 0.85) / STEP), Math.ceil(now / STEP)) * STEP
  return { from, by: Math.max(Math.ceil((now + wait * 1.3) / STEP) * STEP, from + STEP) }
}
