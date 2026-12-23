// The inline script of index.html, run against a small stand-in for the browser.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8')
const guard = /<script>([\s\S]*?)<\/script>/.exec(html)[1]

const RULES = { cssRules: [{}] }
const EMPTY = { cssRules: [] } // what Chrome makes of a stylesheet that arrives as HTML

/** One opening of the page. `store` is the tab's sessionStorage and outlives it. */
function open(store, { sheet = RULES, onLine = true, now = 1e12, storage } = {}) {
  const listeners = { error: new Set(), load: new Set() }
  const element = () => ({ style: {}, children: [], setAttribute() {}, appendChild(c) { this.children.push(c) } })
  const page = { waits: [], reloads: 0, body: element() }
  runInNewContext(guard, {
    addEventListener: (type, f) => listeners[type].add(f),
    removeEventListener: (type, f) => listeners[type].delete(f),
    document: { body: page.body, createElement: element, querySelectorAll: () => [{ sheet }] },
    location: { reload: () => page.reloads++ },
    navigator: { onLine },
    Date: { now: () => now },
    setTimeout: (f, ms) => { page.waits.push(ms); f() },
    sessionStorage: storage ?? { getItem: (k) => store[k] ?? null, setItem: (k, v) => { store[k] = v } },
  })
  const fire = (type, e) => [...listeners[type]].forEach((f) => f(e))
  page.fail = (url) => fire('error', { target: { getAttribute: (a) => (a === 'src' ? url : null) } })
  page.load = () => fire('load', {})
  return page
}

test('a good page is left alone', () => {
  const p = open({})
  p.load()
  assert.equal(p.reloads, 0)
  assert.equal(p.body.children.length, 0)
})

for (const [name, sheet] of [['came as HTML', EMPTY], ['did not come', null]]) {
  test(`the stylesheet ${name}: one reload`, () => {
    const p = open({}, { sheet })
    p.load()
    assert.equal(p.reloads, 1)
  })
}

test('script and stylesheet both fail: still one reload', () => {
  const p = open({}, { sheet: EMPTY })
  p.fail('/assets/index-A.js')
  p.load()
  assert.equal(p.reloads, 1)
})

test('never a loop: three reloads, then a button', () => {
  const store = {}
  const waits = []
  for (let i = 0; i < 10; i++) {
    const p = open(store, { now: 1e12 + i * 5000 })
    p.fail('/assets/index-A.js')
    p.load()
    waits.push(...p.waits)
    if (i >= 3) {
      assert.equal(p.reloads, 0)
      assert.equal(p.body.children[0].children.length, 1)
    }
  }
  assert.deepEqual(waits, [1000, 3000, 6000])
})

test('a later deploy gets its own tries', () => {
  const store = { 'asset-reloads': JSON.stringify([1e12, 1e12, 1e12]) }
  const p = open(store, { now: 1e12 + 3_600_000 })
  p.fail('/assets/index-A.js')
  assert.equal(p.reloads, 1)
})

test('no reload when the tries cannot be counted, or offline', () => {
  const blocked = { getItem: () => null, setItem: () => { throw new Error('denied') } }
  for (const over of [{ storage: blocked }, { onLine: false }]) {
    const p = open({}, over)
    p.fail('/assets/index-A.js')
    assert.equal(p.reloads, 0)
    assert.equal(p.body.children.length, 1)
  }
  const p = open({ 'asset-reloads': 'broken' })
  p.fail('/assets/index-A.js')
  assert.equal(p.reloads, 0)
})

test('an open kitchen board is never reloaded, nor any page for a photo or somebody else\'s script', () => {
  const p = open({})
  p.fail('/api/photos/abc')
  p.fail('https://static.line-scdn.net/liff/x.js')
  p.fail(null)
  p.load()
  p.fail('/assets/later-chunk.js')
  assert.equal(p.reloads, 0)
  assert.equal(p.body.children.length, 0)
})
