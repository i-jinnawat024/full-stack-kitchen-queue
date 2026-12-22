# ระบบร้านบน Cloudflare ล้วน

ฟรี ไม่ต้องมีโดเมน ไม่ต้องเปิดเครื่องทิ้งไว้

```
ลูกค้า (LINE) ─┐                              ┌─ หน้าเว็บ (web/dist) เสิร์ฟฟรีไม่จำกัด
จอครัว /shop ──┼─► order.<บัญชี>.workers.dev ─┤
LINE webhook ──┘                              └─ Worker (src/index.ts) ─► Shop (src/shop.ts) + SQLite
                                                  ล็อกอิน ตรวจข้อมูล        ทำทีละคำขอ จึงไม่ขายเกิน
```

`Shop` เป็น Durable Object ตัวเดียว เก็บข้อมูลทั้งร้าน และตั้ง alarm ปลุกตัวเองเพื่อยกเลิกออเดอร์ที่ไม่จ่าย
เตือนเจ้าของเมื่อไม่มีใครกดรับออเดอร์ และส่ง (หรือส่งซ้ำ) ข้อความ LINE

| ไฟล์ | หน้าที่ |
|---|---|
| `src/domain.ts` | กฎของร้าน: สถานะ เวลาเปิดร้าน ตะกร้า เมนู |
| `src/store.ts` | ฐานข้อมูลทั้งหมด |
| `src/shop.ts` | Durable Object: จอครัวที่เชื่อมอยู่ + alarm |
| `src/index.ts` | HTTP และสิทธิ์ |
| `src/line.ts`, `src/auth.ts`, `src/promptpay.ts`, `src/config.ts` | LINE, PIN และ cookie, QR, ค่าตั้ง |

## ออเดอร์เดินอย่างไร

1. ลูกค้าสั่ง ได้เลขคิว ไม่ต้องเลือกเวลารับ
2. จอครัวดังซ้ำจนกว่าจะกด **รับออเดอร์** (ถ้าโอนพร้อมเพย์ ร้านกด **เงินเข้าแล้ว** ก่อนเริ่มทำ)
3. ทำเสร็จกด **เสร็จแล้ว แจ้งลูกค้า** อีก 8 วินาทีระบบส่ง LINE บอกลูกค้า กดผิดให้กด **ยังไม่เสร็จ** ภายในเวลานั้น ข้อความจะไม่ออก
4. ลูกค้ามารับ กด **ลูกค้ารับแล้ว** ถ้าจอขึ้นว่า **ส่งไลน์ไม่ได้** ต้องเรียกคิวเอง
   (ลูกค้าบล็อกหรือยังไม่ได้เพิ่ม OA เป็นเพื่อน หรือโควตา LINE หมด)

เวลาเปิดร้าน ปุ่มหยุดรับออเดอร์ และสวิตช์เสียงเตือน (แยกแต่ละเครื่อง) อยู่ที่แท็บ **ร้าน** เลขคิวเริ่มนับใหม่ตอนตีห้า

## เปิดร้านครั้งแรก

ใช้ Node ตาม `.nvmrc` แล้วรันใน `cloudflare/`

1. `npm ci && (cd ../web && npm ci)`
2. `npm run setup` สร้าง `secrets.env` พร้อม PIN แบบสุ่ม แล้วเปิดไฟล์ใส่ค่าจาก LINE (ในไฟล์บอกว่าอยู่หน้าไหน)
3. สมัครและล็อกอิน [Cloudflare](https://dash.cloudflare.com) แล้วเปิดหน้า **Workers & Pages** หนึ่งครั้งเพื่อตั้งชื่อ `<บัญชี>.workers.dev`
   ชื่อนี้อยู่ในลิงก์ของร้าน ถ้ายังไม่ตั้ง การ deploy ครั้งแรกจะไม่ผ่าน
4. `npm run deploy` ตรวจค่าใน `secrets.env` ทดสอบ build แล้วเอาขึ้น ครั้งแรกจะเปิดหน้าให้ล็อกอิน Cloudflare เสร็จแล้วพิมพ์ URL ออกมา 3 อัน
5. LINE Developers:
   - LINE Login channel → LIFF → **Endpoint URL**
   - LINE Login channel → Basic settings → **Linked LINE Official Account** เลือก OA ของร้าน และเปิด scope `openid` กับ `profile` ใน LIFF (ไม่มี `openid` ลูกค้าจะเข้าสั่งไม่ได้)
     ลูกค้าต้องเป็นเพื่อนกับ OA ถึงจะได้ข้อความตอนอาหารเสร็จ หน้าสั่งอาหารจะชวนเพิ่มเพื่อนให้คนที่ยังไม่ได้เพิ่ม
   - Messaging API channel → **Webhook URL** แล้วเปิด *Use webhook* และกด *Verify*
6. ให้ทุกคนที่อยู่ใน `SHOP_ALERT_LINE_USER_IDS` เพิ่ม OA ของร้านเป็นเพื่อน ไม่งั้นข้อความเตือนออเดอร์ที่ไม่มีใครรับจะไม่ถึง
7. เปิด `/shop` บนแท็บเล็ต ใส่ `SHOP_PIN` แตะจอหนึ่งครั้งให้เสียงทำงาน แล้วเพิ่มเมนูที่แท็บเมนูด้วย `OWNER_PIN`
8. ลองสั่งจากมือถือจริงให้ครบ: สั่ง → จอครัวดัง → เสร็จแล้ว → ได้ข้อความใน LINE

แก้โค้ดหรือ `secrets.env` แล้วรัน `npm run deploy` ซ้ำ ออเดอร์กับเมนูยังอยู่ ถ้าเปลี่ยน PIN เครื่องที่ใช้ PIN เดิมจะหลุดและต้องใส่ใหม่

## Deploy อัตโนมัติ

push หรือ merge เข้า `main` แล้ว GitHub Actions ([ci.yml](../.github/workflows/ci.yml)) จะทดสอบ แล้ว deploy ให้เมื่อผ่าน
จากนั้นเช็คว่าร้านตอบและหน้าเว็บเป็นตัวใหม่จริง ส่วน `dev` และ PR ทดสอบอย่างเดียว

ตั้งครั้งเดียวที่ GitHub → Settings → Secrets and variables → Actions

| ชนิด | ชื่อ | ค่า |
|---|---|---|
| Secret | `CLOUDFLARE_API_TOKEN` | Cloudflare → My Profile → API Tokens → template **Edit Cloudflare Workers** |
| Secret | `CLOUDFLARE_ACCOUNT_ID` | `npx wrangler whoami` |
| Variable | `VITE_LIFF_ID` | ต้องตรงกับ `LIFF_ID` ใน `secrets.env` |
| Variable | `VITE_SHOP_NAME` | ชื่อร้าน ต้องตรงกับ `SHOP_NAME` ใน `secrets.env` |

**ค่า LINE, PIN และค่าอื่นใน `secrets.env` ไม่ได้อยู่ใน GitHub** ถ้าแก้ ต้องรัน `npm run deploy` จากเครื่องเอง
Actions จะไม่แตะค่าที่อยู่บน Cloudflare

ถ้าตัวใหม่พัง รัน `npx wrangler rollback` เพื่อกลับไปตัวก่อนหน้า แล้วค่อยแก้ใน `main` (ข้อมูลในร้านไม่ย้อนตาม)

## ขีดจำกัดของแบบฟรี

- **100,000 คำขอต่อวัน** นับใหม่ 07:00 น. ถ้าเกิน ระบบหยุดรับจนถึงเวลานั้น
  จอครัวหนึ่งจอเปิด 12 ชม. ใช้ราว 6,000 และลูกค้าที่รอโดยเปิดหน้าไว้ใช้ 4 ต่อนาที
- **ข้อความ LINE** แบบ push (รับเงินแล้ว อาหารเสร็จ เตือนเจ้าของ) นับโควตาต่อเดือนตามแพ็กเกจของ LINE OA เกินแล้วจะส่งไม่ได้
  แต่ออเดอร์ยังเข้าจอครัวตามปกติ
- **ยังไม่มีไฟล์สำรองข้อมูลแยก** ข้อมูลอยู่ใน Cloudflare ที่เดียว ห้ามลบ Worker `order` ระหว่างเปิดร้าน

ดูข้อผิดพลาด: `npx wrangler tail order` หรือหน้า Workers → order → Logs

## พัฒนาบนเครื่อง

```
cp .dev.vars.example .dev.vars
(cd ../web && VITE_LIFF_ID= npm run build)   # หน้าเว็บแบบไม่ต้องล็อกอิน LINE
npm run dev                                   # http://localhost:8787 และ /shop (PIN 1234, เจ้าของ 123456)
npm run seed                                  # เมนูตัวอย่าง
npm test
```

เปิดเป็นลูกค้าหลายคนได้ด้วย `/?devUser=alice` แก้หน้าเว็บแบบเห็นผลทันทีใช้ `VITE_LIFF_ID= npm run dev` ใน `web/`
เทสรันบน workerd ตัวเดียวกับของจริง พร้อม SQLite จริง
