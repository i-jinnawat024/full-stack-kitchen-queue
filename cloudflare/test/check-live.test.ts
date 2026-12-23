import { afterEach, expect, it, vi } from 'vitest'
import { checkLive, liveProblem } from '../scripts/check-live'

const PAGE = '<script type="module" crossorigin src="/assets/index-A.js"></script><link rel="stylesheet" crossorigin href="/assets/index-B.css">'
const file = (body: string, type: string, status = 200) => () => new Response(body, { status, headers: { 'Content-Type': type } })
const html = file(PAGE, 'text/html; charset=utf-8') // also Cloudflare's answer for a file it does not have
const good: Record<string, () => Response> = {
  '/healthz': file('{"status":"ok"}', 'application/json'),
  '/': html,
  '/assets/index-A.js': file('x', 'text/javascript; charset=utf-8'),
  '/assets/index-B.css': file('x', 'text/css; charset=utf-8'),
}
const live = (over: Record<string, () => Response> = {}) =>
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (u) => ({ ...good, ...over })[new URL(String(u)).pathname]())
afterEach(() => vi.restoreAllMocks())

it('passes when page, CSS and JS are all the new ones', async () => {
  live()
  expect(await liveProblem('https://shop.test', PAGE)).toBe('')
})
it.each([
  ['CSS answered with the page', { '/assets/index-B.css': html }, 'index-B.css came as 200 text/html'],
  ['JS answered with the page', { '/assets/index-A.js': html }, 'index-A.js came as 200 text/html'],
  ['JS missing', { '/assets/index-A.js': file('', 'text/javascript', 404) }, 'index-A.js came as 404'],
  ['still the old page', { '/': file('/assets/index-OLD.js', 'text/html') }, 'does not use /assets/index-A.js'],
  ['the Worker refuses', { '/healthz': file('not_configured', 'application/json', 503) }, 'not_configured'],
])('fails: %s', async (_, over, problem) => {
  live(over)
  expect(await liveProblem('https://shop.test', PAGE)).toContain(problem)
})
it('fails when the built page has no stylesheet to check', async () => {
  expect(await liveProblem('https://shop.test', PAGE.replace('.css', '.txt'))).toContain('no .css')
})
it('waits for a file that arrives late, but not for ever', async () => {
  let n = 0
  live({ '/assets/index-B.css': () => (n++ < 2 ? html() : good['/assets/index-B.css']()) })
  expect(await checkLive('https://shop.test', PAGE, 5, 1)).toBe('')
  expect(n).toBe(3)
  live({ '/assets/index-B.css': html })
  expect(await checkLive('https://shop.test', PAGE, 2, 1)).toContain('text/html')
})
