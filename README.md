# line-food-order

ระบบสั่งอาหารล่วงหน้าผ่าน LINE สำหรับร้านเดียว ลูกค้าเปิดหน้าเมนูจาก LINE (LIFF) กดสั่ง แล้วออเดอร์ไปขึ้นจอครัวทันที พออาหารเสร็จ ลูกค้าได้ข้อความแจ้งใน LINE

เป้าหมายคือแก้ปัญหา **ออเดอร์ตกหล่นใน OpenChat ช่วงเร่งรีบ** และใช้เป็นโปรเจคฝึก system design, Go (goroutine) และ AI engineering

> จ่ายเงินตอนรับของ ยังไม่มีระบบโอนเงิน (มาใน Phase 2)

**ที่มีแล้ว (Phase 0 + 1)**: ลูกค้าเลือกเมนูและ **เวลารับ (ช่วงละ 15 นาที)** · ครัวมีความจุต่อช่วง ช่วงที่เต็มเลือกไม่ได้ · จอครัวเรียงตามเวลารับและเตือนเมื่อเลยเวลา · ร้านกด **หยุดรับออเดอร์** ได้เมื่อครัวล้น · ทั้งสองหน้าใช้ได้บนมือถือ แท็บเล็ต และเดสก์ท็อป

## โครงสร้าง

```
ลูกค้า (LINE app) ──► LIFF: web/ (React)  ──┐
                                            ├─► backend/ (Go) ──► Postgres
ร้าน (แท็บเล็ต)  ──► /shop: web/ (React)  ──┘        │
                         ▲  SSE (realtime)            ├─► hub ──► ทุกจอครัว
                         └────────────────────────────┤
LINE platform ──► POST /webhook/line ──► คิว ──► webhook workers ──► reply
                                              notifications (outbox) ──► notifier workers ──► LINE push
```

| โฟลเดอร์ | หน้าที่ |
|---|---|
| `backend/cmd/server` | จุดเริ่มโปรแกรม: ต่อทุกชิ้นเข้าด้วยกัน, graceful shutdown |
| `backend/internal/order` | กฎของโดเมน: สถานะ, state machine, ตรวจตะกร้า (ไม่มี DB/HTTP) |
| `backend/internal/store` | SQL ทั้งหมด (pgx) + migrations |
| `backend/internal/service` | ลำดับงานหลัง commit: แจ้งจอครัว, ปลุก notifier |
| `backend/internal/realtime` | hub กระจาย event ไปทุกจอครัว |
| `backend/internal/worker` | goroutine เบื้องหลัง: ส่ง LINE push, ประมวลผล webhook, ทำออเดอร์ค้างให้หมดอายุ |
| `backend/internal/httpapi` | routing, auth, JSON, SSE |
| `backend/internal/line` | LINE API: ตรวจ signature, ตรวจ ID token, reply/push |
| `web/` | หน้าลูกค้า `/` และจอครัว `/shop` (Vite + React + TS) |

## เริ่มรันบนเครื่อง (ยังไม่ต้องมีบัญชี LINE)

ต้องมี Go 1.25+, Docker (+ `docker-compose`), Node 22+ (`.nvmrc` ใช้ 26)

```bash
make setup          # สร้าง .env, เปิด Postgres, migrate, ใส่เมนูตัวอย่าง, npm install
```

เปิด 2 terminal:

```bash
make backend        # Go API ที่ :8080
```

```bash
make web            # หน้าเว็บที่ http://localhost:5173
```

- หน้าลูกค้า: http://localhost:5173 (โหมด dev จะเป็น `dev-user` ถ้าจะลองเป็นลูกค้าอีกคนให้ใช้ `?devUser=somchai`)
- จอครัว: http://localhost:5173/shop (PIN `1234` ตาม `.env`)

โหมด dev (`DEV_AUTH=true`) ไม่ต้องล็อกอิน LINE และข้อความ LINE จะแค่พิมพ์ลง log ของ backend ไม่ได้ส่งจริง

## ตั้งค่าร้าน (เวลาเปิด-ปิด และความจุ)

ความจุต่อช่วงและปุ่มหยุดรับออเดอร์ปรับได้จากแท็บ **ช่วงเวลา** บนจอครัว ส่วนเวลาเปิด-ปิดกับเวลาเตรียมตัวล่วงหน้า (ลูกค้าเลือกช่วงที่เริ่มในอีกกี่นาทีข้างหน้าได้เร็วสุด) แก้ที่ฐานข้อมูล:

```bash
make psql
```

```sql
-- เวลาเป็นนาทีนับจากเที่ยงคืน (600 = 10:00) ต้องหาร 15 ลงตัว และยังไม่รองรับร้านที่เปิดข้ามเที่ยงคืน
UPDATE shop_settings SET open_minute = 600, close_minute = 1200, min_lead_minutes = 10;
```

**หน่วยงานครัว (`menu_items.prep_load`)**: อาหารจานปกติ = 1, เมนูที่ใช้แรงครัวมาก เช่น ต้มยำ = 2, เครื่องดื่ม = 0 (สั่งได้แม้ช่วงนั้นเต็ม) ออเดอร์หนึ่งที่ใหญ่กว่าความจุทั้งช่วงจะถูกปฏิเสธพร้อมให้แยกสั่งหลายเวลา

เวลาที่โชว์ในหน้าเว็บใช้เขตเวลาของอุปกรณ์ ส่วนฝั่ง server ใช้ `SHOP_TIMEZONE` (ค่าเริ่มต้น `Asia/Bangkok`) ถ้าอุปกรณ์อยู่คนละเขตเวลากับร้านเวลาจะเพี้ยน

## Test

```bash
make test               # unit tests + race detector
make test-integration   # รวม test ที่ยิง Postgres จริง
```

test ที่ควรอ่านก่อนอยู่ใน `backend/internal/store/store_integration_test.go`:

- **TestDailyLimitHoldsUnderConcurrency**: ลูกค้า 50 คนแย่งต้มยำ 10 ที่พร้อมกัน ต้องได้ 10 ที่พอดี
- **TestIdempotentCreateUnderConcurrency**: กดสั่งซ้ำ 20 ครั้งพร้อมกัน ต้องได้ออเดอร์เดียว
- **TestSlotCapacityHoldsUnderConcurrency**: ลูกค้า 30 คนแย่งช่วง 12:00 ที่จุ 10 หน่วย (คนละ 2 หน่วย) ต้องได้ 5 คนพอดี

test ฝั่งฐานข้อมูลล็อกนาฬิกาไว้ที่ 11:00 ทำให้ผลเหมือนเดิมไม่ว่าจะรันตอนกี่โมง

## ต่อ LINE จริง

1. สร้าง **LINE Official Account** และเปิด **Messaging API** แล้วนำ *Channel secret* และ *Channel access token* ใส่ `LINE_CHANNEL_SECRET` และ `LINE_CHANNEL_ACCESS_TOKEN`
2. สร้าง **LINE Login channel** (provider เดียวกัน) แล้วนำ *Channel ID* ใส่ `LINE_LOGIN_CHANNEL_ID`
3. ใน LINE Login channel ให้เพิ่ม **LIFF app**: Size `Full`, Scope ติ๊ก `openid` และ `profile`, Endpoint URL เป็น URL HTTPS ของหน้าเว็บ
4. นำ LIFF ID ใส่ทั้ง `LIFF_ID` (.env) และ `VITE_LIFF_ID` (web/.env.local)
5. ช่วงพัฒนาให้เปิด tunnel HTTPS เข้า Vite เช่น `cloudflared tunnel --url http://localhost:5173` แล้ว
   - ตั้ง LIFF Endpoint URL เป็น `https://<tunnel>/`
   - ตั้ง Webhook URL ของ Messaging API เป็น `https://<tunnel>/webhook/line` และเปิด *Use webhook*
6. ตั้ง `DEV_AUTH=false` แล้วรีสตาร์ต backend
7. ใส่ลิงก์ `https://liff.line.me/<LIFF_ID>` ใน Rich menu ของ OA (ใครพิมพ์ทักมา bot จะตอบลิงก์นี้ให้อยู่แล้ว)

> **โควตาข้อความ**: reply (ตอบกลับภายใน reply token) ไม่นับโควตา แต่ push นับ ระบบจึง push เฉพาะตอน "อาหารพร้อม" กับ "ร้านยกเลิก" ควรเช็คแพ็กเกจ OA ปัจจุบันด้วย

## สิ่งที่ได้เรียนในโค้ดนี้ (แผนที่การเรียน)

### Goroutine และ concurrency ใน Go

| Pattern | ไฟล์ |
|---|---|
| errgroup + context = รันหลาย goroutine แล้วปิดพร้อมกันอย่างเรียบร้อย | `cmd/server/main.go` |
| goroutine เดียวเป็นเจ้าของ state, คุยผ่าน channel (ไม่ต้องมี mutex) | `realtime/hub.go` |
| non-blocking send (`select` + `default`) กัน client ช้าถ่วงทั้งระบบ | `realtime/hub.go` |
| worker pool อ่านจาก channel ที่จำกัดขนาด (backpressure) | `worker/webhook.go` |
| worker pool + rate limiter ร่วม + wake channel | `worker/notifier.go` |
| `time.Ticker` สำหรับงานรอบๆ | `worker/expirer.go` |
| SSE: 1 connection = 1 goroutine, ล้าง write deadline, heartbeat | `httpapi/stream.go` |
| `sync.Mutex` ป้องกัน map ที่หลาย goroutine ใช้ร่วม | `line/cache.go` |

### ความถูกต้องเมื่อมีคนทำพร้อมกัน (สำคัญกว่า "scale")

| ปัญหา | วิธีแก้ | ไฟล์ |
|---|---|---|
| ขายเกินจำนวนที่มี | conditional upsert ใน statement เดียว | `store/orders.go` `reserveStockSQL` |
| deadlock | ล็อกแถวเรียงตาม id เสมอ | `store/orders.go` |
| กดสั่งซ้ำ / retry | Idempotency-Key + unique constraint | `store/orders.go` `CreateOrder` |
| ครัวรับงานเกินกำลังในช่วงเวลาหนึ่ง | conditional upsert บนแถว `slot_loads` (เทคนิคเดียวกับสต็อก) | `store/orders.go` `reserveSlotSQL` |
| ยกเลิกแล้วต้องคืนทั้งสต็อกและที่ในช่วงเวลา | เก็บ `orders.slot_load` ไว้คืนเท่าที่จองจริง แม้ `prep_load` ถูกแก้ทีหลัง | `store/orders.go` `Transition` |
| ลูกค้าส่งเวลารับมั่วๆ (ย้อนหลัง, 12:07, หลังปิดร้าน) | server ตรวจว่าเป็นต้นช่วงที่เลือกได้จริงเท่านั้น | `order/slots.go` `FindSlot` |
| ร้านลดความจุขณะมีออเดอร์จองอยู่ | ออเดอร์เดิมอยู่ครบ ออเดอร์ใหม่ถูกปฏิเสธ `remaining` ไม่ติดลบ | `order/slots.go` |
| ร้านกด "พร้อม" ขณะลูกค้ากด "ยกเลิก" | `SELECT ... FOR UPDATE` + state machine | `store/orders.go` `Transition` |
| เปลี่ยนสถานะสำเร็จแต่ส่ง LINE ไม่ได้ (หรือกลับกัน) | transactional outbox | `notifications` table |
| หลาย worker หยิบงานเดียวกัน | `FOR UPDATE SKIP LOCKED` + lease | `store/notifications.go` |
| LINE ส่ง webhook ซ้ำ | เก็บ `webhookEventId` | `processed_webhook_events` |
| push ซ้ำตอน retry | `X-Line-Retry-Key` | `line/line.go` |
| event หล่นจาก stream | จอครัวโหลดรายการใหม่ทั้งหมดทุกครั้งที่ต่อกลับ | `web/src/ShopPage.tsx` |

### แบบฝึกหัดที่แนะนำ (ทำทีละข้อ)

1. **Load test**: เขียน k6 script จำลองลูกค้า 200 คนสั่งในเวลา 5 นาที โดยสุ่มช่วงเวลารับ แล้ววัด p95 latency หาว่าคอขวดอยู่ที่ไหน (ใบ้: แถว `daily_counters` ที่ทุกออเดอร์ต้องแย่งกัน และแถว `slot_loads` ของช่วงยอดนิยม)
2. **รัน backend 2 ตัวพร้อมกัน** (คนละ port) แล้วดูว่าจอครัวที่ต่ออีกตัวไม่เห็นออเดอร์ realtime แก้ด้วย Postgres `LISTEN/NOTIFY`
3. **singleflight** ใน `line/cache.go` เพื่อกันการเรียก LINE ซ้ำเมื่อ token ใหม่เข้ามาพร้อมกันหลาย request
4. **Metrics**: export จำนวน `hub.Dropped()`, ความยาวคิว webhook, จำนวน notification ค้าง ด้วย Prometheus
5. **ปรับความจุอัตโนมัติ**: ดูเวลาที่ครัวทำเสร็จจริง (`order_events`) แล้วแนะนำความจุต่อช่วงให้ร้าน
6. **ล็อกแถวเรียงตามลำดับเสมอ**: ใน `Transition` ผมล็อกแถวสต็อกเรียง id ก่อนคืนของ เพื่อกัน deadlock ที่อาจเกิดถ้า query planner เปลี่ยนแผน แต่ยังเขียน test ที่พิสูจน์ว่าไม่มีล็อกแล้วพังไม่ได้ ลองเขียนดู (ใบ้: ต้องให้หลายออเดอร์มีเมนูทับซ้อนกันหลายชุด และอาจต้อง `pg_sleep` ในระหว่างล็อกเพื่อขยายช่วงที่ชนกัน)

## Roadmap

- [x] **Phase 0**: LIFF เมนู, สั่ง, จอครัว realtime, แจ้งเตือนตอนอาหารพร้อม, จ่ายตอนรับ
- [x] **Phase 1**: เลือกเวลารับ + จำกัด capacity ครัวต่อช่วงเวลา + ปุ่มหยุดรับออเดอร์ + รองรับมือถือ/แท็บเล็ต
- [ ] **Phase 2**: PromptPay QR + ตรวจสลิป (`InitialStatus = PENDING_PAYMENT`, expirer เริ่มทำงานจริง)
- [ ] **Phase 3**: สั่งด้วยข้อความในแชท ผ่าน LLM (structured output → ตะกร้า → ลูกค้ากดยืนยัน) + eval set
- [ ] **Phase 4**: load test, observability, deploy
