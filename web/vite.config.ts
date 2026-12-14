import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [react()],
  server: {
    host: true,
    // LIFF needs HTTPS, so in development you reach Vite through a tunnel
    // (cloudflared / ngrok). Allow any host name the tunnel gives you.
    allowedHosts: true,
    // Same origin for the browser: /api goes to the Go server. This keeps
    // the shop cookie simple (no CORS) and SSE streams through untouched.
    proxy: {
      '/api': 'http://localhost:8080',
      '/webhook': 'http://localhost:8080',
      '/healthz': 'http://localhost:8080',
    },
  },
})
