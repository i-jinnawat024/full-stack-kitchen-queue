// One copy of this code can run several shops. Each is its own Worker with its own database and its own file of secrets:
//   (no name)  secrets.env        https://order.<account>.workers.dev
//   somchai    shops/somchai.env  https://order-somchai.<account>.workers.dev
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = fileURLToPath(new URL('..', import.meta.url))

export function shopOf(name = '') {
  if (name && !/^[a-z0-9]([a-z0-9-]{0,28}[a-z0-9])?$/.test(name)) {
    throw new Error(`"${name}" cannot be a shop's name: use a-z, 0-9 and "-", at most 30 characters. It becomes part of the shop's address`)
  }
  const label = name ? `shops/${name}.env` : 'secrets.env'
  return { name, worker: name ? `order-${name}` : 'order', label: `cloudflare/${label}`, file: join(here, label) }
}

/** The shop at an address, so that its PIN is never sent to another shop. */
export function shopAt(hostname) {
  const name = /^order-([a-z0-9-]+)\./.exec(hostname)?.[1]
  return shopOf(name)
}

/** Every shop that has a file of secrets on this computer. */
export function allShops() {
  const dir = join(here, 'shops')
  const named = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.env')).map((f) => shopOf(f.slice(0, -4))) : []
  return [shopOf(), ...named].filter((s) => existsSync(s.file))
}
