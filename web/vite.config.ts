import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [react()],
  server: {
    host: true,
    // LIFF needs HTTPS, so in development you reach Vite through a tunnel
    // (cloudflared / ngrok). Allow any host name the tunnel gives you.
    allowedHosts: true,
    // Same origin for the browser: /api goes to the Worker (npm run dev in
    // cloudflare/). This keeps the shop cookie simple (no CORS).
    proxy: {
      '/api': { target: 'http://localhost:8787', ws: true },
      '/webhook': 'http://localhost:8787',
      '/healthz': 'http://localhost:8787',
    },
  },
})
