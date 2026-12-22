// The shop's public address: https://<name>.<account>.workers.dev
// Passes every request through the private Cloudflare Tunnel to the app on the shop's computer.

const CLOSED = `<!doctype html><html lang="th"><meta charset="utf-8">
<meta name="viewport" content="width=device-width"><title>ร้านยังไม่เปิดระบบ</title>
<body style="font-family:sans-serif;text-align:center;padding:20vh 24px">
<h1 style="font-size:1.4rem">ร้านยังไม่เปิดระบบ</h1><p>กรุณาลองใหม่อีกครั้งภายหลัง</p>`

const shopIsOffline = (request) =>
  new URL(request.url).pathname.startsWith('/api/')
    ? Response.json({ error: { code: 'offline', message: 'ระบบร้านออฟไลน์อยู่ กรุณาลองใหม่' } }, { status: 503 })
    : new Response(CLOSED, { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } })

export default {
  async fetch(request, env) {
    const url = new URL(request.url)
    if (url.protocol === 'http:' && !env.ALLOW_HTTP) {
      url.protocol = 'https:'
      return Response.redirect(url.href, 308)
    }
    // Where this goes is fixed by the VPC service; the host written here is only a label.
    const inner = new Request(`http://app.shop.internal:8080${url.pathname}${url.search}`, request)
    inner.headers.set('X-Forwarded-Proto', 'https') // the app marks its cookies Secure
    // The app limits wrong PIN guesses per client address and trusts the last entry of this header.
    // Overwrite it: Cloudflare sets CF-Connecting-IP itself, a visitor can only fake the other one.
    inner.headers.set('X-Forwarded-For', request.headers.get('CF-Connecting-IP') ?? '')
    try {
      // The body is handed on as a stream, so the kitchen screen's live updates are not collected first.
      const res = await env.SHOP.fetch(inner, { redirect: 'manual' })
      return res.status === 502 || res.status === 530 ? shopIsOffline(request) : res
    } catch {
      return shopIsOffline(request) // the computer is asleep or the tunnel is down
    }
  },
}
