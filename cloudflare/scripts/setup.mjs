// Makes secrets.env with random PINs. Never touches one that exists.
import { randomBytes, randomInt } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'

const file = new URL('../secrets.env', import.meta.url)
if (existsSync(file)) {
  console.error('cloudflare/secrets.env already exists; edit it instead')
  process.exit(1)
}
// No characters that are easy to mix up on a tablet (0 o 1 l i).
const pin = () => Array.from({ length: 8 }, () => 'abcdefghjkmnpqrstuvwxyz23456789'[randomInt(31)]).join('')
const values = { SHOP_PIN: pin(), OWNER_PIN: pin(), SESSION_SECRET: randomBytes(32).toString('hex') }
const text = readFileSync(new URL('../secrets.example.env', import.meta.url), 'utf8')
  .replace(/^# npm run setup.*\n\n/, '# Passwords and keys of the real shop. Never commit or share this file.\n\n')
  .replace(/^(\w+)=$/gm, (line, key) => (values[key] ? `${key}=${values[key]}` : line))
writeFileSync(file, text, { mode: 0o600 })
console.log('Made cloudflare/secrets.env. Fill in the LINE values, then: npm run deploy')
