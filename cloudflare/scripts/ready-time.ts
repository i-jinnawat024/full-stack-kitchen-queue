// How good the estimated times were, read from a backup file. See "เวลาเสร็จโดยประมาณ" in README.md.
//   npm run ready-time -- backups/<file>
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

interface Row {
  ready_from?: number | null
  ready_by?: number | null
  ready_at?: number | null
}

export function report(file: string) {
  const out = { measured: 0, inTime: 0, early: 0, worstLate: 0 } // worstLate in minutes
  for (const text of file.trimEnd().split('\n')) {
    const line = JSON.parse(text) as { kind: string; orders: { order: Row }[] }
    if (line.kind !== 'orders') continue
    for (const { order: o } of line.orders) {
      if (o.ready_from == null || o.ready_by == null || o.ready_at == null) continue
      out.measured++
      if (o.ready_at <= o.ready_by) out.inTime++
      if (o.ready_at < o.ready_from) out.early++
      out.worstLate = Math.max(out.worstLate, Math.ceil((o.ready_at - o.ready_by) / 60_000))
    }
  }
  return out
}

if (process.argv[1]?.endsWith('ready-time.ts')) {
  const path = process.argv[2]
  if (!path) {
    console.error('usage: npm run ready-time -- backups/<file>')
    process.exit(1)
  }
  const r = report(readFileSync(resolve(process.env.INIT_CWD ?? '.', path), 'utf8'))
  if (r.measured === 0) console.log('No finished order has an estimate yet.')
  else {
    const share = (n: number) => `${n} of ${r.measured} (${Math.round((n / r.measured) * 100)}%)`
    console.log(`Ready by the time we would have said: ${share(r.inTime)}\nEarlier than the window:              ${share(r.early)}\nWorst delay:                          ${r.worstLate} min`)
  }
}
