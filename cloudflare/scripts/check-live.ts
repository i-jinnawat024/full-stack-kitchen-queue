// After a deploy: is the shop up, with the page that was just built?
//   node scripts/check-live.ts https://order.<account>.workers.dev
// It sees one Cloudflare location. Others can be some seconds behind; the script in web/index.html covers those.
import { readFileSync } from 'node:fs'

const get = (url: string) => fetch(url, { signal: AbortSignal.timeout(10_000) })

/** What is wrong right now, or '' when all is well. `built` is web/dist/index.html. */
export async function liveProblem(url: string, built: string): Promise<string> {
  const files = [...built.matchAll(/(?:src|href)="(\/assets\/[^"]+\.(js|css))"/g)].map(([, path, ext]) => ({ path, ext }))
  for (const ext of ['js', 'css']) if (!files.some((f) => f.ext === ext)) return `the built page has no .${ext} file`
  try {
    const health = await (await get(`${url}/healthz`)).text()
    if (!health.includes('"ok"')) return `/healthz says: ${health.slice(0, 500)}`
    const page = await (await get(`${url}/`)).text()
    for (const { path, ext } of files) {
      if (!page.includes(path)) return `the page does not use ${path} yet`
      // A missing file is answered with index.html and status 200, so only the type tells.
      const res = await get(url + path)
      await res.body?.cancel()
      const type = res.headers.get('Content-Type') ?? 'no type'
      if (!res.ok || !type.startsWith(ext === 'css' ? 'text/css' : 'text/javascript')) return `${path} came as ${res.status} ${type}`
    }
    return ''
  } catch (e) {
    return String(e)
  }
}

/** Waits up to a minute or so for the deploy to arrive. Returns the last problem, or ''. */
export async function checkLive(url: string, built: string, tries = 30, waitMs = 2000): Promise<string> {
  let problem = ''
  for (let i = 0; i < tries; i++) {
    if (i) await new Promise((r) => setTimeout(r, waitMs))
    problem = await liveProblem(url, built)
    if (!problem) break
  }
  return problem
}

if (import.meta.main) {
  const url = process.argv[2]
  if (!url) throw new Error('usage: node scripts/check-live.ts <address>')
  const problem = await checkLive(url, readFileSync(`${import.meta.dirname}/../../web/dist/index.html`, 'utf8'))
  if (problem) {
    console.error(`${process.env.GITHUB_ACTIONS ? '::error::' : 'ERROR: '}${url} is not right after the deploy: ${problem}`)
    process.exit(1)
  }
  console.log(`${url} is up with the new page, and its CSS and JS`)
}
