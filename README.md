# line-food-order

ระบบสั่งอาหารล่วงหน้าผ่าน LINE สำหรับร้านเดียว ลูกค้าเปิดหน้าเมนูจาก LINE (LIFF) กดสั่ง แล้วออเดอร์ไปขึ้นจอครัวทันที พออาหารเสร็จ ลูกค้าได้ข้อความแจ้งใน LINE

เป้าหมายคือแก้ปัญหา **ออเดอร์ตกหล่นใน OpenChat ช่วงเร่งรีบ** และใช้เป็นโปรเจคฝึก system design, Go (goroutine) และ AI engineering

> ลูกค้าเลือกจ่ายตอนรับ หรือโอนพร้อมเพย์ก็ได้ (ต้องตั้ง `PROMPTPAY_ID`) **ร้านเป็นคนกดยืนยันว่าเงินเข้าแล้ว** ยังไม่มีการตรวจสลิปอัตโนมัติ

**ที่มีแล้ว (Phase 0 + 1 + 2)**: ลูกค้าเลือก **จ่ายตอนรับหรือโอนพร้อมเพย์ (QR ยอดตรงกับออเดอร์)** · ออเดอร์ที่ยังไม่จ่ายหมดอายุเองและคืนของกับที่ในช่วงเวลา · ลูกค้าเลือกเมนูและ **เวลารับ (ช่วงละ 15 นาที)** · ครัวมีความจุต่อช่วง ช่วงที่เต็มเลือกไม่ได้ · จอครัวเรียงตามเวลารับและเตือนเมื่อเลยเวลา · ร้านกด **หยุดรับออเดอร์** ได้เมื่อครัวล้น · ทั้งสองหน้าใช้ได้บนมือถือ แท็บเล็ต และเดสก์ท็อป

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

## รับเงินด้วยพร้อมเพย์ (Phase 2)

ตั้ง `PROMPTPAY_ID` ใน `.env` เป็นเบอร์มือถือ (10 หลัก), เลขบัตรประชาชน/เลขนิติบุคคล (13 หลัก) หรือ e-wallet ID (15 หลัก) ของร้าน ถ้าไม่ตั้ง ลูกค้าจะเห็นแค่ "จ่ายตอนรับ" ค่าที่ผิดรูปแบบทำให้ server ไม่ยอมสตาร์ท

```
ลูกค้าเลือก "โอนพร้อมเพย์" → ออเดอร์เป็น PENDING_PAYMENT (จองของและช่วงเวลาไว้แล้ว)
  → เห็น QR + เวลานับถอยหลัง (PENDING_PAYMENT_TTL, ค่าเริ่มต้น 15 นาที)
  → ร้านเช็คแอปธนาคาร แล้วกด "ได้รับเงินแล้ว" ที่แถบ "รอรับเงิน" บนจอครัว → CONFIRMED
  → ไม่มีใครกด: expirer ย้ายเป็น EXPIRED ใน ~1 นาที คืนของและที่ แล้วแจ้งลูกค้า
```

- QR สร้างจาก `internal/promptpay` (EMVCo + CRC16) ยอดเงินฝังอยู่ใน QR ลูกค้าแก้ไม่ได้ และ server ใส่ QR เฉพาะออเดอร์ที่ยังรอโอน ไม่เก็บลงฐานข้อมูล
- **ยังไม่มีการตรวจสลิป** ร้านเป็นคนยืนยันเอง ถ้าลูกค้าโอนหลังหมดเวลา ออเดอร์ถูกยกเลิกไปแล้ว ร้านต้องคืนเงินเอง (ข้อความที่ส่งให้ลูกค้าบอกให้แจ้งร้าน)
- ลูกค้ามีออเดอร์ที่รอโอนพร้อมกันได้ไม่เกิน 2 ออเดอร์ (`MaxUnpaidOrders`) กันคนสั่งทิ้งไว้จนยึดช่วงเวลาและของจนหมด
- ออเดอร์ที่โอนแล้ว **ลูกค้ายกเลิกเองไม่ได้** ต้องติดต่อร้านเพื่อยกเลิกและคืนเงิน
- ถ้าเปลี่ยน `PENDING_PAYMENT_TTL` ออเดอร์ที่รออยู่แล้วยังใช้เส้นตายเดิม เพราะเก็บ `pay_by` ไว้ในแต่ละออเดอร์
- ใน LINE ลูกค้าสแกน QR ที่อยู่บนจอเครื่องเดียวกันไม่ได้ ต้องแคปหน้าจอแล้วเลือกรูปจากแอปธนาคาร (ข้อความในหน้าบอกไว้แล้ว)

## สั่งด้วยข้อความในแชท (Phase 3)

ลูกค้าพิมพ์ในแชทร้านว่า `กะเพราหมูกรอบ 2 ไม่เผ็ด ชาไทยเย็น 1 รับ 12:15` แล้วระบบแปลงเป็นตะกร้าให้ ลูกค้าตรวจและกดยืนยันเองในหน้าสั่ง ตั้ง `ANTHROPIC_API_KEY` ใน `.env` เพื่อเปิด (ไม่ตั้ง = ทุกแชทได้ลิงก์สั่งอาหารเหมือนเดิม) และเลือกโมเดลได้ที่ `ANTHROPIC_MODEL`

```
ข้อความในแชท → webhook worker → nlorder.Service
  → ตรวจความยาว (≤ 300 ตัวอักษร) + rate limit ต่อลูกค้า (3 ข้อความ แล้วเติม 1 ต่อ 10 วินาที) + ทั้งร้าน (2 ครั้ง/วินาที)
  → Claude อ่านข้อความเทียบกับเมนูปัจจุบัน ตอบเป็น JSON ตาม schema (structured output)
  → Resolve ตรวจทุกค่าเองแบบ deterministic (id อยู่ในเมนู, ของไม่หมด, จำนวน 1–20, ตัวเลือกต้องเป็นของเมนูนั้น, เวลา HH:MM)
  → เก็บเป็น order_drafts (อายุ 30 นาที ไม่จองของ ไม่จองช่วงเวลา) → ตอบสรุป + ลิงก์ ?draft=<id>
  → หน้าสั่งเปิดตะกร้าจาก draft ลูกค้าตรวจ เลือกเวลา/วิธีจ่าย แล้วกดยืนยัน ผ่านทางสร้างออเดอร์เดิมทุกอย่าง (idempotency, สต็อก, ความจุช่วงเวลา)
```

หลักออกแบบ: **LLM อ่านและเสนอเท่านั้น ไม่เคยสร้างออเดอร์และไม่เคยกำหนดราคา**

- ราคา/ยอดรวมมาจากตารางเมนูเสมอ ข้อความที่ว่า "ตั้งราคา 1 บาท" ทำอะไรไม่ได้เพราะ schema ไม่มีช่องราคา
- ผลของโมเดลถือเป็น input ที่ไม่น่าเชื่อถือ: id ที่ไม่มีจริง จำนวนเกิน ตัวเลือกแปลกๆ ถูกตัดทิ้งแล้วบอกลูกค้าว่าตัดอะไร ไม่เดาแทน (`nlorder/resolve_test.go`)
- ข้อความลูกค้าถูกครอบด้วย `<customer_message>` และ prompt สั่งว่าเป็นข้อมูล ไม่ใช่คำสั่ง (แต่ **ความปลอดภัยไม่ได้พึ่ง prompt** พึ่งขั้นตรวจกับการที่คนกดยืนยัน)
- ทุกความล้มเหลว (ไม่มี key, โมเดลล่ม/ตอบช้าเกิน 15 วินาที, refusal, JSON เพี้ยน, เกิน rate limit, DB ล่ม) ลงเอยที่ข้อความ + ลิงก์สั่งจากเมนูปกติ ลูกค้าไม่เคยเงียบหายและระบบไม่เคยแย่กว่า Phase 2
- draft ผูกกับ LINE user ที่พิมพ์ ดูของคนอื่นหรือที่หมดอายุได้ผลเดียวกับไม่มี (404)
- log เก็บแค่จำนวน token ต่อครั้ง ไม่เก็บข้อความของลูกค้า

ลองในเครื่องโดยไม่ต้องมี LINE: ตั้ง `ANTHROPIC_API_KEY` แล้วเปิดหน้าลูกค้า (dev mode) จะมีกล่อง "dev: จำลองแชท LINE" พิมพ์ข้อความ ดูข้อความที่บอทจะตอบ แล้วกด "เปิดตะกร้าจากลิงก์นี้"

### Eval

`make eval` ให้โมเดลอ่าน 44 ข้อความใน `backend/internal/nlorder/testdata/eval.jsonl` เทียบกับเมนูของ `seed.sql` (ในชุดทดสอบ ข้าวมันไก่ถูกตั้งเป็นของหมด) แล้วรายงานต่อประเภท: ตะกร้าตรงเป๊ะ, เวลารับ, precision/recall ของรายการ และจำนวน token

ประเภทของข้อความ: ธรรมดา, จำนวน, ตัวเลือก, หลายเมนู, เวลา, กำกวม (ต้องไม่เดา), เมนูที่ไม่มี, ของหมด, ไม่ใช่ออเดอร์ และข้อความที่พยายามสั่งโมเดล (injection)

ใช้เลือกโมเดลและเทียบ prompt ได้ เช่น `ANTHROPIC_MODEL=claude-haiku-5-5 make eval` เทียบกับค่าเริ่มต้น ต้องมี `ANTHROPIC_API_KEY` หรือ login ด้วย `ant auth login` และเสียเงินจริง (ราว 44 คำขอ)

`TestEvalSetIsConsistent` รันฟรีใน `make test` เพื่อให้ชุดข้อมูลเองไม่ผิด (เมนูมีจริง ตัวเลือกมีจริง และคำตอบสมบูรณ์แบบผ่านขั้น Resolve ได้ครบ) ผล eval ที่เห็นในที่นี้ **ยังไม่เคยรันกับโมเดลจริง** ต้องรันเองก่อนเชื่อตัวเลขใดๆ

### Cost

ทุกข้อความเรียกโมเดล 1 ครั้ง (system prompt + เมนู + ข้อความสั้นๆ) ดูจำนวน token จริงได้ใน log (`chat order model call`) และคูณกับราคาโมเดลที่เลือก ตัวคุมค่าใช้จ่าย: ข้อความยาวเกิน 300 ตัวอักษรไม่ถึงโมเดล, rate limit ต่อลูกค้าและทั้งร้าน, effort ต่ำ, `max_tokens` 4096 ถ้าบิลสูง ลอง `ANTHROPIC_MODEL=claude-haiku-5-5` แล้ววัดด้วย `make eval` ก่อน

## Test

```bash
make test               # unit tests + race detector
make test-integration   # รวม test ที่ยิง Postgres จริง
make eval               # วัดคุณภาพโมเดลอ่านออเดอร์ (เรียก API จริง เสียเงิน)
make loadtest           # จำลองลูกค้าช่วงเร่งด่วนด้วย k6 (ดู "Load test")
```

test ที่ควรอ่านก่อนอยู่ใน `backend/internal/store/store_integration_test.go`:

- **TestDailyLimitHoldsUnderConcurrency**: ลูกค้า 50 คนแย่งต้มยำ 10 ที่พร้อมกัน ต้องได้ 10 ที่พอดี
- **TestIdempotentCreateUnderConcurrency**: กดสั่งซ้ำ 20 ครั้งพร้อมกัน ต้องได้ออเดอร์เดียว
- **TestSlotCapacityHoldsUnderConcurrency**: ลูกค้า 30 คนแย่งช่วง 12:00 ที่จุ 10 หน่วย (คนละ 2 หน่วย) ต้องได้ 5 คนพอดี

และใน `store/payment_integration_test.go`:

- **TestConfirmRacingExpiryStaysConsistent**: ร้านกดรับเงินพร้อมกับที่ expirer ยกเลิก ต้องชนะได้ฝ่ายเดียว และสต็อก/ช่วงเวลาต้องตรงกับสถานะสุดท้าย
- **TestUnpaidOrdersPerCustomerAreLimited**: กดสั่งโอน 6 ครั้งพร้อมกันจากคนเดียว ต้องผ่านแค่ 2 (ถอด advisory lock ออกแล้ว test นี้ล้ม จึงพิสูจน์ได้จริง)

test ฝั่งฐานข้อมูลล็อกนาฬิกาไว้ที่ 11:00 ทำให้ผลเหมือนเดิมไม่ว่าจะรันตอนกี่โมง

## Observability (Phase 4)

server เปิด Prometheus metrics ที่พอร์ตแยก (`METRICS_ADDR`, ค่าเริ่มต้น `127.0.0.1:9090`, path `/metrics`) ไม่ใช่พอร์ตสาธารณะ ลูกค้าจึงเข้าไม่ถึง (ทดสอบแล้วผ่าน Caddy: `/metrics` บน HTTPS ได้หน้าเว็บ ไม่ใช่ metrics) แต่ละ metric ตอบคำถามที่ไม่ต้องไล่อ่าน log:

| metric | ตอบว่า |
|---|---|
| `http_request_duration_seconds{route,method,status}` | endpoint ไหนช้า (p95/p99) route เป็น pattern เช่น `GET /api/orders/{id}` ไม่ใช่ path จริง |
| `http_errors_total{route,code}` | ถูกปฏิเสธเพราะอะไร (`sold_out`, `slot_full`, `too_many_unpaid`) หรือ `internal` (5xx, รวม panic) |
| `orders_created_total{payment}` | กี่ออเดอร์ แยกเงินสด/พร้อมเพย์ (ไม่นับการส่งซ้ำด้วย idempotency key) |
| `db_pool_empty_acquires_total`, `db_pool_acquire_wait_seconds_total`, `db_pool_connections_*` | request ต้องรอ connection ฐานข้อมูลไหม |
| `webhook_queue_length` / `_capacity` | คิว webhook ของ LINE ใกล้เต็มไหม (เต็มแล้วจะตอบ 503) |
| `kitchen_stream_subscribers`, `kitchen_stream_dropped_events_total` | มีจอครัวต่ออยู่กี่จอ และจอไหนตามไม่ทันจนข้าม event |
| `notifications{status}`, `notifications_oldest_pending_seconds` | ข้อความ "อาหารพร้อมแล้ว" ค้างไหม (ตัวเลขนี้โตเรื่อยๆ = ส่ง LINE ไม่ออก) |
| `orders_last_24h{status}` | ออเดอร์ 24 ชั่วโมงล่าสุดแต่ละสถานะ `PENDING_PAYMENT` เยอะ = ลูกค้าไม่โอน |
| `chat_order_messages_total{outcome}`, `chat_order_tokens_total{direction}` | แชทสั่งอาหารจบแบบไหน (draft / model_error / rate_limited ...) และใช้ token ไปเท่าไร |

สองตัวแรกมาจาก middleware ตัวเดียว (`logRequests`) ที่ทำงานใน `defer` จึงนับ handler ที่ panic เป็น 500 ด้วย ส่วนตัวที่เป็นสถานะสด (`notifications`, `orders_last_24h`, `db_pool_*`, `webhook_queue_*`) อ่านตอน scrape ผ่าน collector ถ้าฐานข้อมูลล่ม scrape ไม่พัง แต่ `ops_snapshot_up` จะเป็น 0

`deploy/prod/alerts.yml` มี 8 กฎที่เขียนเป็นอาการที่เจ้าของร้านเห็น: app ล่ม, สั่งช้า (p95 > 1 วินาที), มี 5xx, pool ฐานข้อมูลเต็ม, ข้อความ "พร้อมแล้ว" ค้างเกิน 5 นาที, notification ส่งไม่สำเร็จถาวร, คิว webhook เกือบเต็ม, อ่านสถานะจากฐานข้อมูลไม่ได้ (Prometheus ตรวจไวยากรณ์แล้วด้วย `promtool`) ยังไม่ได้ต่อ Alertmanager จึงเห็นได้ที่หน้า `/alerts` ของ Prometheus เท่านั้น ยังไม่มี Grafana dashboard

## Load test (Phase 4)

```bash
make loadtest                                  # ลูกค้า 200 คนใน 5 นาที
CUSTOMERS=9000 DURATION=2m make loadtest       # หนักกว่าร้านจริงมาก
LOAD_POOL=10 CUSTOMERS=9000 DURATION=2m make loadtest   # ลองขนาด pool อื่น
```

ต้องมี [k6](https://k6.io) (`brew install k6`) `loadtest/run.sh` สร้างฐานข้อมูลใหม่ `food_load` กับ server พอร์ต 18081 ที่แยกจากข้อมูล dev, ตั้งโซนเวลาให้ร้านเปิดอยู่เสมอ (ไม่งั้นตอนกลางคืนไม่มีช่วงเวลารับ), รัน k6 แล้วสรุปมุมมองของ server เอง (pool, error, คิว) ท้ายการรัน

สถานการณ์ใน `loadtest/rush.js`: ลูกค้าแต่ละคนเปิดเมนู ดูช่วงเวลา คิด 2–6 วินาที สั่ง (เมนูผสม 35% เป็นเมนูที่มีของจำกัด, เลือกจาก 8 ช่วงเวลาถัดไป ทำให้บางแถวร้อน) แล้วเช็คออเดอร์ 3 ครั้ง พร้อมจอครัว 2 จอที่ขยับออเดอร์อายุเกิน 20 วินาที ลูกค้า **เข้ามาตามอัตราที่ตั้งไว้ไม่ว่า server จะช้าลงหรือไม่** (`constant-arrival-rate`) เหมือนคิวหน้าร้านจริง ผ่าน/ไม่ผ่านวัดจาก 5xx และ latency; `409 sold_out/slot_full` คือกฎธุรกิจทำงาน ไม่นับเป็นความล้มเหลว

ผลที่วัดได้ (เครื่อง Mac 8 คอร์ที่รัน k6, server และ Postgres ใน Docker พร้อมกัน ตัวเลขสัมบูรณ์จึงเป็นของเครื่องนี้เท่านั้น รันครั้งเดียวต่อค่า):

| ลูกค้า/วินาที | request/วินาที | สั่งสำเร็จ | create_order p95 / p99 | pool |
|---|---|---|---|---|
| 1.7 (200 ใน 2 นาที) | 10 | 76 | 17 ms / 52 ms | 10 |
| 25 (3,000 ใน 2 นาที) | 83 | 695 | 23 ms / 71 ms | 10 |
| 75 (9,000 ใน 2 นาที) | 250 | 1,740 | **48 ms / 379 ms** | 10 |
| 75 (เท่ากัน) | 250 | 1,777 | **12 ms / 29 ms** | **25** |

- **ทุก threshold ผ่านและไม่มี 5xx เลยแม้ที่ 75 ลูกค้า/วินาที** ร้านเดียวที่ยุ่งมากอาจมี 10 ออเดอร์/นาที ระบบนี้จึงเกินที่ต้องใช้หลายสิบเท่า อย่าตีความเป็นว่ารองรับร้านเป็นพันสาขา
- คอขวดแรกที่เจอคือ **connection pool ฐานข้อมูล** ไม่ใช่ SQL ที่ผมคาดไว้ (แถว `daily_counters` / `slot_loads`): ที่ pool 10 และ 75 ลูกค้า/วินาที เกิดการรอ connection 2,042 ครั้ง รวม 156 วินาที p99 ของการสั่งพุ่งเป็น 379 ms; ที่ pool 25 รอรวม 1.25 วินาที p99 เหลือ 29 ms จึงเปลี่ยนค่าเริ่มต้นเป็น 25 (ปรับได้ด้วย `&pool_max_conns=N` ใน `DATABASE_URL`, Postgres รับ 100) และ metric `db_pool_empty_acquires_total` คือสัญญาณที่ใช้ดูว่าควรปรับ
- ตัวเลขนี้ไม่ได้พิสูจน์ว่า row lock บนเมนูที่มีของจำกัดไม่เป็นปัญหา: เมนูที่หมดแล้วตอบ `sold_out` เร็ว (6,024 ครั้งในรอบหนัก) ถ้าอยากวัดจริงให้ทำแบบฝึกหัดข้อ 1 ด้วยเมนูที่ stock เยอะแต่ทุกคนสั่งตัวเดียวกัน
- k6 ใช้ dev auth (`X-Dev-User`) จึงไม่ได้วัดการตรวจ LINE ID token และไม่ได้รัน webhook/LINE จริง

## Deploy (Phase 4)

เครื่องเดียว ใช้ `deploy/prod/docker-compose.yml`: Postgres + app (Go server พร้อมเว็บที่ build แล้วอยู่ใน image เดียว) + Caddy (HTTPS อัตโนมัติ จำเป็นสำหรับ LIFF และ webhook ของ LINE) + Prometheus + backup มีแต่ Caddy ที่เปิดพอร์ต (80/443)

**เซิร์ฟเวอร์ไม่ compile อะไรเลย**: CI (`.github/workflows/publish.yml`) build image บน runner ที่แรมพอแล้ว push ไป GitHub Container Registry เซิร์ฟเวอร์แค่ดึงมารัน เพราะการ compile Anthropic SDK ถูกฆ่าด้วย out-of-memory ใน Docker VM 1.9 GB ของผม (ลอง `-p 1`, `GOGC` แล้วก็ไม่พอ) เซิร์ฟเวอร์เล็กจะเจอปัญหาเดียวกัน

```bash
cd deploy/prod && cp env.example .env           # กรอกค่า (DOMAIN ต้องชี้ DNS มาที่เครื่องนี้แล้ว)
./deploy.sh ghcr.io/<owner>/<repo>:<sha>        # ทุกครั้งที่ออกเวอร์ชัน
./deploy.sh --rollback                          # ย้อนกลับไปเวอร์ชันก่อนหน้า
```

`deploy.sh` ตรวจ `.env` → backup ฐานข้อมูลก่อน (ไม่ผ่านก็ไม่ deploy) → pull image (pull ล้มเหลวไม่แตะของที่รันอยู่) → restart เฉพาะ app → รอ health check 90 วินาที **ถ้าเวอร์ชันใหม่ไม่ขึ้น มันเริ่ม image เดิมกลับเอง** (ทดสอบกับ image ที่ตั้งใจทำให้พังแล้ว) ขั้นตอนครบ รวมการตั้ง LIFF Endpoint URL / webhook URL อยู่ใน [deploy/prod/README.md](deploy/prod/README.md)

**Backup** (Phase 4b): container `backup` รัน `pg_dump` วันละครั้ง (03:00 เวลาไทย) เก็บ 14 วันบนเครื่อง และคัดลอกไปที่ bucket นอกเครื่อง (S3 / Cloudflare R2 / B2 ผ่าน rclone, ตั้งใน `.env`)

- ทุกไฟล์ถูก **อ่านกลับ** (`pg_restore --list`) ก่อนนับว่าเป็น backup: ไฟล์ที่เขียนไม่จบหรือเสียจะไม่ถูกนับ
- ถ้าขั้นใดล้ม (dump, อ่านกลับ, ส่งออกนอกเครื่อง) จะลองใหม่ และเวลา "สำเร็จล่าสุด" ไม่ขยับ; metric `backup_last_success_timestamp_seconds` กับ alert `BackupStale` (เกิน 26 ชั่วโมง) ดูจากตรงนี้
- การ restore สร้างฐานข้อมูลใหม่แล้วค่อยสลับชื่อ ไม่ทับของเดิม และ **ทดสอบแล้วจริง**: ลบตารางทิ้ง → restore → ข้อมูลกลับมาครบ (ขั้นตอนใน [deploy/prod/README.md](deploy/prod/README.md))
- ถ้าไม่ตั้ง bucket ปลายทาง backup ยังเกิดขึ้นแต่อยู่ดิสก์เดียวกับฐานข้อมูล ซึ่งหายไปพร้อมเครื่อง และ alert จะไม่เตือนเรื่องนี้ ต้องตั้ง `BACKUP_REMOTE` เอง
- ยังไม่ได้ลองกับ bucket จริง (ทดสอบการคัดลอกกับ rclone remote แบบโฟลเดอร์ในเครื่อง และกรณี remote ใช้ไม่ได้) และการ restore เป็น "ถึงเวลาของ backup ล่าสุด" เท่านั้น ไม่มี point-in-time recovery

**Migration ไปข้างหน้าอย่างเดียว**: การย้อน image ไม่ย้อน migration จึงควรเขียน migration ให้เวอร์ชันเก่าอยู่ได้ (เพิ่มก่อน ลบในรุ่นถัดไป) หรือ restore backup ก่อน deploy

- image เป็น distroless (ไม่มี shell) healthcheck คือ `server healthcheck` ที่เช็คตัวเองผ่าน `/healthz` ซึ่ง ping ฐานข้อมูล
- ทดสอบ stack ทั้งชุดในเครื่องแล้ว (HTTPS ผ่าน Caddy, หน้าเว็บ, API, SSE ของจอครัวไม่ถูก buffer, `/metrics` ไม่หลุดออกพอร์ตสาธารณะ, Prometheus scrape ได้) และ `deploy.sh` กับ registry ในเครื่อง: deploy ครั้งแรก, อัปเกรด, เวอร์ชันพังแล้วย้อนเอง, `--rollback` แต่ใช้ binary ที่ compile บนเครื่องแทน image จาก CI
- log ของ container ถูกจำกัด 5 × 10 MB ต่อ container ไม่ให้เต็มดิสก์
- `.github/workflows/ci.yml` รัน gofmt, vet, test พร้อม Postgres และ race detector, ตรวจเว็บ (tsc, lint, build) และ build image
- **ยังไม่มี**: deploy โดยไม่มี downtime (app หยุดไม่กี่วินาทีต่อรุ่น), Alertmanager (alert เห็นได้แค่ที่ Prometheus ยังไม่มีอะไรส่งเข้ามือถือ), log ที่ส่งออกนอกเครื่อง, workflow `publish.yml` ยังไม่เคยรันจริง (จะรันครั้งแรกเมื่อ merge เข้า `main`)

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
| ร้านกด "ได้รับเงิน" ขณะ expirer กำลังยกเลิก | `SELECT ... FOR UPDATE` ฝ่ายหลังเห็นสถานะใหม่และถูกปฏิเสธ ไม่คืนของซ้ำ | `store/orders.go` `Transition` |
| ลูกค้าสั่งแบบโอนทิ้งไว้ยึดช่วงเวลา | จำกัดจำนวนที่รอโอน นับและ insert ภายใต้ `pg_advisory_xact_lock` ต่อคนเพื่อให้สองคำขอพร้อมกันไม่หลุดเพดาน | `store/orders.go` `insertOrder` |
| ร้านรับเงินแล้วแต่ลูกค้ายกเลิกเอง | `CustomerMayCancel` ไม่ให้ยกเลิกออเดอร์พร้อมเพย์ที่จ่ายแล้ว | `order/status.go` |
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
- [x] **Phase 2**: PromptPay QR (ลูกค้าเลือกโอนหรือจ่ายตอนรับ, ร้านกดยืนยันรับเงิน, expirer คืนของเมื่อหมดเวลา)
- [ ] **Phase 2b**: ตรวจสลิปอัตโนมัติ (ผู้ให้บริการตรวจสลิปของธนาคาร) แทนที่ร้านกดเอง
- [x] **Phase 3**: สั่งด้วยข้อความในแชท ผ่าน LLM (structured output → ตะกร้า → ลูกค้ากดยืนยัน) + eval set (ยังไม่ได้รัน eval กับโมเดลจริง)
- [x] **Phase 4**: load test (k6), observability (Prometheus), deploy (Docker + Caddy + CI), backup + rollback
