import { cloudflareTest } from '@cloudflare/vitest-plugin'
import { defineConfig } from 'vitest/config'

// Tests run inside workerd, the same runtime Cloudflare uses, with a real SQLite Durable Object.
export default defineConfig({
  plugins: [
    cloudflareTest({
      main: './src/index.ts',
      miniflare: {
        compatibilityDate: '2026-12-15',
        compatibilityFlags: ['nodejs_compat'],
        durableObjects: { SHOP: { className: 'Shop', useSQLite: true } },
        bindings: { DEV_AUTH: 'true', PROMPTPAY_ID: '0812345678' },
      },
    }),
  ],
})
