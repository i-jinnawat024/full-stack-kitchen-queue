// Saves the whole shop to a file, or puts such a file back. See "สำรองข้อมูล" in README.md.
//   npm run backup  -- https://order.<account>.workers.dev
//   npm run restore -- https://order.<account>.workers.dev backups/<file> [--replace]
import { mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { fileURLToPath } from 'node:url'
import { parseArgs, parseEnv } from 'node:util'

const here = fileURLToPath(new URL('..', import.meta.url))
const die = (msg) => {
  console.error(`\nERROR: ${msg}`)
  process.exit(1)
}
const { values: { replace }, positionals: [action, address, file] } = parseArgs({
  allowPositionals: true, options: { replace: { type: 'boolean', default: false } },
})
if (!URL.canParse(address ?? '') || (action === 'restore') !== !!file) {
  die('usage:\n  npm run backup  -- <shop address>\n  npm run restore -- <shop address> <file> [--replace]')
}
const shop = new URL(address)
const local = shop.hostname === 'localhost'
if (shop.protocol !== 'https:' && !local) die('the address must start with https://, because the PIN is sent there')

function ownerPin() {
  if (local) return '123456'
  try {
    return parseEnv(readFileSync(join(here, 'secrets.env'), 'utf8')).OWNER_PIN.trim()
  } catch {
    return die('no OWNER_PIN in cloudflare/secrets.env')
  }
}

let cookie = ''
async function call(method, path, body) {
  const res = await fetch(new URL(path, shop), { method, headers: { cookie }, body, redirect: 'error' })
  if (res.ok) return res
  const { error } = await res.json().catch(() => ({}))
  throw Object.assign(new Error(error?.message ?? `${method} ${path}: ${res.status}`), { code: error?.code })
}

/** The lines of a complete backup. One that was cut off is refused before anything is changed. */
function readBackup(path) {
  const lines = readFileSync(path, 'utf8').trimEnd().split('\n')
  try {
    const first = JSON.parse(lines[0])
    const last = JSON.parse(lines.at(-1))
    if (first.kind === 'backup' && last.kind === 'end') return { lines, first, last }
  } catch {
    // not JSON: the same answer
  }
  throw new Error(`${path} is not a complete backup`)
}

async function backup() {
  const dir = join(here, 'backups')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const stamp = new Date(Date.now() + 7 * 3_600_000).toISOString().slice(0, 19).replace('T', '_').replaceAll(':', '')
  const path = join(dir, `${stamp}.jsonl`)
  const part = `${path}.part`
  try {
    const res = await call('GET', '/api/shop/backup')
    const out = await open(part, 'wx', 0o600) // customers' names are in it
    try {
      for await (const chunk of res.body) await out.write(chunk)
    } finally {
      await out.close()
    }
    const { last } = readBackup(part)
    renameSync(part, path)
    console.log(`Saved ${last.orders} orders and the menu to ${path}`)
  } catch (e) {
    rmSync(part, { force: true })
    throw e
  }
}

async function restore() {
  const { lines, first, last } = readBackup(resolve(process.env.INIT_CWD ?? '.', file))
  const when = new Date(first.at).toLocaleString('th-TH', { timeZone: 'Asia/Bangkok' })
  if (replace) {
    console.log(`This DELETES everything in ${shop.origin} and puts back ${last.orders} orders and the menu from ${when}.`)
    console.log('What is there now is saved to a file first.')
    const rl = createInterface({ input: process.stdin, output: process.stdout })
    const answer = await rl.question('Type "replace" to go on: ')
    rl.close()
    if (answer.trim() !== 'replace') die('nothing was changed')
    await backup()
  }
  const body = JSON.stringify({ version: first.version, at: first.at, replace })
  const { resumed } = await (await call('POST', '/api/shop/restore', body)).json()
  console.log(resumed ? 'Going on with the restore that stopped before.' : 'The shop is closed while its data is put back.')
  for (const [i, line] of lines.slice(1).entries()) {
    await call('POST', '/api/shop/restore/line', line)
    if (process.stdout.isTTY) process.stdout.write(`\r${i + 1}/${lines.length - 1}`)
  }
  console.log(`\nDone: ${last.orders} orders and the menu from ${when}.`)
}

try {
  const enter = (pin) => call('POST', '/api/shop/login', JSON.stringify({ pin }))
  const login = await enter(ownerPin()).catch(async (e) => {
    if (e.code !== 'wrong_pin') throw e
    // The owner has changed it on the shop's page since the deploy.
    const rl = createInterface({ input: process.stdin, output: process.stdout })
    const pin = await rl.question("The owner's PIN is no longer the one in secrets.env. PIN in use now: ")
    rl.close()
    return enter(pin.trim())
  })
  cookie = login.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ')
  await (action === 'restore' ? restore() : backup())
} catch (e) {
  die(e.code === 'not_empty'
    ? 'this shop already has orders or dishes; add --replace to delete them and use the backup instead'
    : `${e.message}${action === 'restore' ? '\nIf the restore had started, the shop stays closed; run the same command again to go on.' : ''}`)
}
