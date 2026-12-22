// Tests, builds and puts the shop on Cloudflare. Also how you apply a new
// version or a changed secrets.env. Orders and menu are kept.
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { parseEnv } from 'node:util'
import { loadConfig } from '../src/config.ts'

process.chdir(fileURLToPath(new URL('..', import.meta.url)))
const die = (msg) => {
  console.error(`\nERROR: ${msg}`)
  process.exit(1)
}
function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { stdio: 'inherit', ...opts })
  if (r.status !== 0) die(`"${cmd} ${args[0]} ${args[1] ?? ''}" failed`)
}

let secrets
try {
  secrets = parseEnv(readFileSync('secrets.env', 'utf8'))
} catch {
  die('no cloudflare/secrets.env yet; run: npm run setup')
}
const { SHOP_NAME, DEV_AUTH, ...forWorker } = secrets
if (DEV_AUTH) die('DEV_AUTH lets anyone in; take it out of secrets.env')
// The number in the samples: customers would pay a stranger.
if (secrets.PROMPTPAY_ID?.replace(/[- ]/g, '') === '0812345678') die('PROMPTPAY_ID is the sample number; put in the shop\'s own, or leave it empty')
// The same check the Worker makes, before anything changes: it would refuse to open the shop.
const { problems } = loadConfig(forWorker)
if (problems.length) die(`fix these in cloudflare/secrets.env; nothing was changed:\n  ${problems.join('\n  ')}`)

if (secrets.OWNER_PIN.trim().length < 8) {
  console.warn('\nWARNING: OWNER_PIN is short. It opens the kitchen screen and the menu from anywhere; use 8 characters or more.\n')
}

run('npx', ['tsc', '--noEmit'])
run('npx', ['vitest', 'run'])
run('npm', ['run', 'build'], {
  cwd: '../web',
  env: { ...process.env, VITE_LIFF_ID: secrets.LIFF_ID, VITE_SHOP_NAME: SHOP_NAME ?? '' },
})
if (spawnSync('npx', ['wrangler', 'whoami', '--json'], { stdio: 'ignore' }).status !== 0) run('npx', ['wrangler', 'login'])

// An empty value is sent as a space (the Worker trims it), so clearing one in
// the file really clears it: Cloudflare keeps whatever is left out.
// JSON, because wrangler would expand a "$" in a .env file.
const toSend = Object.fromEntries(Object.entries(forWorker).map(([k, v]) => [k, v || ' ']))
const dir = mkdtempSync(join(tmpdir(), 'order-'))
let out
try {
  writeFileSync(join(dir, 'secrets.json'), JSON.stringify(toSend), { mode: 0o600 })
  const r = spawnSync('npx', ['wrangler', 'deploy', '--secrets-file', join(dir, 'secrets.json')], {
    stdio: ['inherit', 'pipe', 'inherit'], encoding: 'utf8',
  })
  out = r.stdout ?? ''
  process.stdout.write(out)
  if (r.status !== 0) out = ''
} finally {
  rmSync(dir, { recursive: true, force: true })
}
if (!out) die('Cloudflare did not accept it; nothing changed')
const url = /https:\/\/[a-z0-9.-]+\.workers\.dev/.exec(out)?.[0]
if (!url) die('deployed, but could not read the address above')

let answer = ''
for (let i = 0; i < 30 && !answer.includes('"ok"'); i++) { // a brand-new address takes a moment
  await sleep(2000)
  answer = await fetch(`${url}/healthz`).then((r) => r.text(), (e) => String(e))
}
if (!answer.includes('"ok"')) die(`${url} is not working yet: ${answer.slice(0, 500)}`)
console.log(`
The shop is open.

LIFF Endpoint URL : ${url}/
LINE Webhook URL  : ${url}/webhook/line
Kitchen screen    : ${url}/shop
`)
