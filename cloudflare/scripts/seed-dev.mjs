// Puts a sample menu into the local shop (npm run dev must be running). Does nothing if it has dishes.
const base = 'http://localhost:8787'
let cookie = ''
async function call(method, path, body) {
  const res = await fetch(base + path, { method, headers: { cookie }, body: body && JSON.stringify(body) })
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${await res.text()}`)
  cookie = [cookie, ...res.headers.getSetCookie().map((c) => c.split(';')[0])].filter(Boolean).join('; ')
  return res.status === 204 ? undefined : res.json()
}
await call('POST', '/api/shop/login', { pin: '1234' })
await call('POST', '/api/shop/owner', { pin: '123456' })
if ((await call('GET', '/api/shop/menu')).items.length === 0) {
  for (const [name, baht, daily_limit, options] of [
    ['กะเพราหมูกรอบ', 60, null, ['ไม่เผ็ด', 'เผ็ดน้อย', 'เผ็ดมาก']],
    ['ข้าวผัดกุ้ง', 70, null, ['ไม่ใส่ต้นหอม', 'เพิ่มมะนาว']],
    ['ต้มยำกุ้งน้ำข้น', 90, 20, ['ไม่เผ็ด', 'เผ็ดมาก']],
    ['ข้าวมันไก่', 50, 30, ['เนื้อล้วน', 'ไม่เอาหนัง']],
    ['ไข่ดาว', 10, null, ['ไม่สุก', 'สุกมาก']],
    ['ชาไทยเย็น', 35, null, ['หวานน้อย', 'ไม่ใส่น้ำแข็ง']],
  ]) {
    await call('POST', '/api/shop/menu', { name, price_satang: baht * 100, daily_limit, options })
  }
}
