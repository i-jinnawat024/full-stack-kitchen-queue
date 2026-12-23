// How good the estimated times were, read from a backup file. See "เวลาเสร็จโดยประมาณ" in README.md.
//   npm run ready-time -- backups/<file>
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { FORGOTTEN_MS } from '../src/ready-time.ts'

interface Row {
  status: string
  created_at: number
  paid_at: number | null
  queue_ahead?: number | null
  ready_from?: number | null
  ready_by?: number | null
  ready_at?: number | null
}
type Line = { kind: 'backup'; at: number } | { kind: 'orders'; orders: { order: Row }[] } | { kind: 'photo' | 'menu' | 'end' }

const empty = () => ({
  measured: 0, inTime: 0, early: 0,
  forgotten: 0, // never marked done, or only hours later: not in time
  worstLate: 0, // minutes, without the forgotten ones
  width: 0, // minutes from start to end of the window, on average
})
export type Result = ReturnType<typeof empty>

export function report(file: string): { all: Result; short: Result; long: Result } {
  const lines = file.trimEnd().split('\n').map((l) => JSON.parse(l) as Line)
  const first = lines[0]
  if (first.kind !== 'backup' || lines.at(-1)!.kind !== 'end') throw new Error('not a complete backup')
  const out = { all: empty(), short: empty(), long: empty() } // short: at most one order in front
  for (const { order: o } of lines.flatMap((l) => (l.kind === 'orders' ? l.orders : []))) {
    if (o.ready_from == null || o.ready_by == null || o.status === 'CANCELLED') continue
    const ready = o.ready_at ?? null
    if (ready === null && first.at <= o.ready_by) continue // still has time
    const forgotten = ready === null || ready - (o.paid_at ?? o.created_at) >= FORGOTTEN_MS
    for (const r of [out.all, (o.queue_ahead ?? 0) <= 1 ? out.short : out.long]) {
      r.measured++
      r.width += (o.ready_by - o.ready_from) / 60_000
      if (forgotten) r.forgotten++
      else {
        if (ready <= o.ready_by) r.inTime++
        if (ready < o.ready_from) r.early++
        r.worstLate = Math.max(r.worstLate, Math.ceil((ready - o.ready_by) / 60_000))
      }
    }
  }
  for (const r of Object.values(out)) r.width = r.measured && Math.round(r.width / r.measured)
  return out
}

/** "79%": rounded down, so that 79.9 does not pass for 80. */
export const percent = (n: number, of: number) => `${Math.floor((n * 100) / of)}%`

if (process.argv[1]?.endsWith('ready-time.ts')) {
  try {
    const path = process.argv[2]
    if (!path) throw new Error('usage: npm run ready-time -- backups/<file>')
    const r = report(readFileSync(resolve(process.env.INIT_CWD ?? '.', path), 'utf8'))
    for (const [name, x] of [['All orders', r.all], ['0-1 orders in front', r.short], ['2 or more in front', r.long]] as const) {
      console.log(`${name}: ${x.measured === 0 ? 'nothing to measure yet' : `${x.inTime} of ${x.measured} in time (${percent(x.inTime, x.measured)})
  before the window: ${x.early}, never marked done or hours later: ${x.forgotten}
  worst delay: ${x.worstLate} min, window: ${x.width} min wide on average`}`)
    }
  } catch (e) {
    console.error(`ERROR: ${(e as Error).message}`)
    process.exit(1)
  }
}
