// Shows new orders on the shop's devices while the kitchen page is in the background or closed.
// It keeps no files: the page always comes from the network, so a deploy is never held back.
self.addEventListener('install', () => self.skipWaiting())
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()))

self.addEventListener('push', (e) => e.waitUntil(show(e.data)))
async function show(data) {
  let message = { kind: 'new', title: 'มีออเดอร์รออยู่', body: 'แตะเพื่อเปิดจอครัว' }
  try {
    message = data.json()
  } catch {
    // every push must show something, or the browser stops them
  }
  // News of waiting orders replaces the news before it. Not with "tag": then some devices stay silent the
  // second time. The others stay: that it is time to start on an order is said only once.
  if (message.kind === 'new') {
    for (const old of await self.registration.getNotifications()) if (old.data?.kind === 'new') old.close()
  }
  await self.registration.showNotification(message.title, {
    body: message.body, lang: 'th', icon: '/icon-192.png', requireInteraction: true, data: { kind: message.kind },
  })
}

self.addEventListener('notificationclick', (e) => {
  e.notification.close()
  e.waitUntil(open())
})
async function open() {
  const pages = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
  const board = pages.find((p) => new URL(p.url).pathname.startsWith('/shop'))
  return board ? board.focus() : self.clients.openWindow('/shop')
}
