// The service worker, run against a small stand-in for the browser.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'

const code = readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8')

function device() {
  const on = {}
  let shown = []
  runInNewContext(code, {
    URL,
    self: {
      addEventListener: (type, f) => (on[type] = f),
      registration: {
        getNotifications: async () => [...shown],
        showNotification: async (title, options) => {
          const n = { title, ...options, close: () => (shown = shown.filter((x) => x !== n)) }
          shown.push(n)
        },
      },
    },
  })
  return {
    titles: () => shown.map((n) => n.title),
    push: (json) => new Promise((done, failed) => on.push({ data: { json }, waitUntil: (p) => p.then(done, failed) })),
  }
}

test('new orders replace each other, and never "time to start"', async () => {
  const d = device()
  const push = (kind, title) => d.push(() => ({ kind, title, body: '' }))
  await push('new', 'new 1')
  await push('start', 'start 1')
  await push('new', 'new 1 and 2')
  assert.deepEqual(d.titles(), ['start 1', 'new 1 and 2'])
  await push('start', 'start 2')
  assert.deepEqual(d.titles(), ['start 1', 'new 1 and 2', 'start 2'])
})

test('a push that cannot be read still shows something', async () => {
  const d = device()
  await d.push(() => { throw new SyntaxError('no JSON') })
  assert.equal(d.titles().length, 1)
})
