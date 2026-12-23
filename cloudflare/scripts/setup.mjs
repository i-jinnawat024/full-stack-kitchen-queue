// Makes a shop's file of secrets with random PINs. One that exists only gets a BACKUP_KEY, if it has none yet.
//   npm run setup               secrets.env
//   npm run setup -- somchai    shops/somchai.env, for one more shop (see shops.mjs)
import { randomBytes, randomInt } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { parseEnv } from 'node:util'
import { shopOf } from './shops.mjs'

let shop
try {
  shop = shopOf(process.argv[2])
} catch (e) {
  console.error(`\nERROR: ${e.message}`)
  process.exit(1)
}
const { file, label } = shop
const deploy = `npm run deploy${shop.name && ` -- ${shop.name}`}`
const backupKey = randomBytes(32).toString('hex')
if (existsSync(file)) {
  const old = readFileSync(file, 'utf8')
  if (parseEnv(old).BACKUP_KEY) {
    console.error(`${label} already exists; edit it instead`)
    process.exit(1)
  }
  // The last one counts, so an empty BACKUP_KEY= further up does no harm.
  appendFileSync(file, `${old.endsWith('\n') ? '' : '\n'}\n# Lets the Google Drive script download backups, and nothing else.\nBACKUP_KEY=${backupKey}\n`)
  console.log(`Added BACKUP_KEY to ${label}. Nothing else was changed. Next: ${deploy}`)
  process.exit(0)
}
// No characters that are easy to mix up on a tablet (0 o 1 l i).
const pin = () => Array.from({ length: 8 }, () => 'abcdefghjkmnpqrstuvwxyz23456789'[randomInt(31)]).join('')
const values = { SHOP_PIN: pin(), OWNER_PIN: pin(), SESSION_SECRET: randomBytes(32).toString('hex'), BACKUP_KEY: backupKey }
const text = readFileSync(new URL('../secrets.example.env', import.meta.url), 'utf8')
  .replace(/^# npm run setup.*\n\n/, '# Passwords and keys of the real shop. Never commit or share this file.\n\n')
  .replace(/^(\w+)=$/gm, (line, key) => (values[key] ? `${key}=${values[key]}` : line))
mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
writeFileSync(file, text, { mode: 0o600 })
console.log(`Made ${label}. Fill in the LINE values and SHOP_NAME, then: ${deploy}`)
