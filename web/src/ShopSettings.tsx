import { useState, type FormEvent } from 'react'
import { api, errorText, hoursText, minuteToClock, type AccessChange, type ShopSettings } from './api'
import type { Push } from './push'
import { Sheet, Switch } from './ui'

const toMinute = (hhmm: string) => {
  const [h, m] = hhmm.split(':').map(Number)
  return h * 60 + m
}

type ChangeAccess = typeof api.ownerChangeAccess

const BACKUP_DAYS = 7 // older than this, the settings page asks for a new one
const LEADS = [10, 15, 20, 30, 45, 60, 90, 120]

export default function Settings({
  shop,
  onChange,
  onAccess,
  changeAccess,
  muted,
  onMute,
  onTrySound,
  push,
}: {
  shop: ShopSettings
  onChange: (patch: Parameters<typeof api.shopUpdateSettings>[0]) => Promise<void>
  onAccess: (shop: ShopSettings) => void
  changeAccess: ChangeAccess
  muted: boolean
  onMute: (muted: boolean) => void
  onTrySound: () => void
  push: Push
}) {
  const [from, setFrom] = useState(minuteToClock(shop.open_minute))
  const [to, setTo] = useState(minuteToClock(shop.close_minute))
  const [now] = useState(() => Date.now())
  const backupDays = shop.backup_at ? Math.max(0, Math.floor((now - Date.parse(shop.backup_at)) / 86_400_000)) : null
  const changed = from !== minuteToClock(shop.open_minute) || to !== minuteToClock(shop.close_minute)
  const leads = [...new Set([...LEADS, shop.pickup_lead])].sort((a, b) => a - b)
  return (
    <div className="settings">
      <section>
        <div className="row">
          <div>
            <h2>รับออเดอร์</h2>
            <p className="soft">ปิดไว้ก่อนเมื่อครัวทำไม่ทัน ออเดอร์ที่รับไว้แล้วยังอยู่ครบ</p>
          </div>
          <Switch on={shop.accepting_orders} label="รับออเดอร์" onChange={() => onChange({ accepting_orders: !shop.accepting_orders })} />
        </div>
      </section>
      <section>
        <h2>เวลาเปิดร้าน</h2>
        <p className="soft">
          ตอนนี้ {hoursText(shop)} นอกเวลานี้ลูกค้าดูเมนูได้แต่สั่งไม่ได้ ใส่เวลาเปิดกับปิดเท่ากันถ้ารับตลอดเวลา
        </p>
        <form
          className="hours"
          onSubmit={(e) => {
            e.preventDefault()
            onChange({ open_minute: toMinute(from), close_minute: toMinute(to) })
          }}
        >
          <label>
            เปิด
            <input type="time" required value={from} onChange={(e) => setFrom(e.target.value)} />
          </label>
          <label>
            ปิด
            <input type="time" required value={to} onChange={(e) => setTo(e.target.value)} />
          </label>
          <button className="main" disabled={!changed}>
            บันทึกเวลา
          </button>
        </form>
      </section>
      <section>
        <div className="row">
          <div>
            <h2>ให้ลูกค้าเลือกเวลารับ</h2>
            <p className="soft">ลูกค้ายังเลือก “เร็วที่สุด” ได้เหมือนเดิม ถ้าปิดไว้ ทุกคิวทำตามลำดับที่สั่ง</p>
          </div>
          <Switch on={shop.pickup_on} label="ให้ลูกค้าเลือกเวลารับ" onChange={() => onChange({ pickup_on: !shop.pickup_on })} />
        </div>
        {shop.pickup_on && (
          <label className="lead">
            <span>
              ครัวใช้เวลาเตรียม
              <span className="soft">ลูกค้าเลือกได้เร็วสุดเท่านี้ และจอครัวจะเตือนให้เริ่มทำก่อนเวลารับเท่านี้</span>
            </span>
            <select value={shop.pickup_lead} onChange={(e) => onChange({ pickup_lead: Number(e.target.value) })}>
              {leads.map((m) => (
                <option key={m} value={m}>
                  {m} นาที
                </option>
              ))}
            </select>
          </label>
        )}
      </section>
      <PushSection push={push} />
      <section>
        <div className="row">
          <div>
            <h2>เสียงเตือนหน้าจอนี้</h2>
            <p className="soft">ดังซ้ำจนกว่าจะกดรับออเดอร์ ดังเฉพาะตอนเปิดหน้านี้อยู่ เปิดปิดเฉพาะเครื่องนี้</p>
          </div>
          <Switch on={!muted} label="เสียงเตือน" onChange={() => onMute(!muted)} />
        </div>
        {!muted && (
          <button className="quiet try-sound" onClick={onTrySound}>
            ลองเสียง
          </button>
        )}
      </section>
      {shop.is_owner && <Access shop={shop} change={changeAccess} onDone={onAccess} />}
      {shop.is_owner && (
        <section>
          <div className="row">
            <div>
              <h2>สำรองข้อมูล</h2>
              <p className="soft">เมนู รูป ออเดอร์ และยอดขายทั้งหมดในไฟล์เดียว ในไฟล์มีชื่อลูกค้า อย่าส่งต่อให้คนอื่น</p>
            </div>
            {/* A plain link: the browser saves it straight to disk, however large it is. */}
            <a className="quiet" href="/api/shop/backup" download>
              ดาวน์โหลด
            </a>
          </div>
          <p className={`backup-age ${backupDays === null || backupDays >= BACKUP_DAYS ? 'urgent' : 'soft'}`}>
            {backupDays === null
              ? 'ยังไม่เคยสำรอง ถ้าข้อมูลหายจะกู้คืนไม่ได้'
              : backupDays === 0
                ? 'สำรองล่าสุดภายใน 24 ชั่วโมงนี้'
                : `สำรองล่าสุดเมื่อ ${backupDays} วันก่อน${backupDays >= BACKUP_DAYS ? ' ควรสำรองใหม่' : ''}`}
          </p>
        </section>
      )}
    </div>
  )
}

function PushSection({ push }: { push: Push }) {
  const { state, busy, error } = push
  return (
    <section>
      <div className="row">
        <div>
          <h2>แจ้งเตือนตอนเปิดแอปอื่น</h2>
          <p className="soft">ออเดอร์ใหม่เด้งบนเครื่องนี้พร้อมเสียงของเครื่อง แม้สลับไปแอปอื่นหรือล็อกจอ เตือนซ้ำจนกว่าจะมีคนกดรับ (นานสุด 25 นาที)</p>
        </div>
        {(state === 'on' || state === 'off' || state === 'lost') && (
          <Switch on={state !== 'off'} label="แจ้งเตือนตอนเปิดแอปอื่น" disabled={busy} onChange={state !== 'off' ? push.turnOff : push.turnOn} />
        )}
      </div>
      {state === 'install' && (
        <>
          <p className="how-lead">iPad และ iPhone แจ้งเตือนได้เฉพาะหน้าที่เพิ่มไว้บนหน้าจอโฮม ทำครั้งเดียว:</p>
          <ol className="how">
            <li>
              กดปุ่มแชร์ <ShareIcon /> ข้างช่องที่อยู่เว็บ
            </li>
            <li>เลือก “เพิ่มไปยังหน้าจอโฮม” (Add to Home Screen) แล้วกดเพิ่ม</li>
            <li>เปิด “จอครัว” จากหน้าจอโฮม แล้วใส่ PIN</li>
            <li>กลับมาที่แท็บร้าน แล้วเปิดสวิตช์ตรงนี้</li>
          </ol>
        </>
      )}
      {state === 'old' && <p className="urgent">เครื่องนี้ต้องอัปเดตเป็น iPadOS หรือ iOS 16.4 ขึ้นไปก่อน</p>}
      {state === 'unsupported' && <p className="urgent">เบราว์เซอร์นี้รับแจ้งเตือนไม่ได้ ลองใช้ Chrome</p>}
      {state === 'blocked' && <p className="urgent">เครื่องนี้ปิดแจ้งเตือนของจอครัวไว้ เปิดในการตั้งค่าของเครื่อง หัวข้อการแจ้งเตือน แล้วกลับมาหน้านี้</p>}
      {state === 'lost' && !busy && (
        <>
          <p className="urgent">ตอนนี้เครื่องนี้ไม่ได้รับแจ้งเตือน กดเปิดใหม่ ถ้าครบ 5 เครื่องแล้ว เครื่องที่ไม่ได้ใช้นานสุดจะหยุดแจ้งเตือนแทน</p>
          <button className="quiet try-sound" onClick={push.turnOn}>
            เปิดแจ้งเตือนใหม่
          </button>
        </>
      )}
      {state === 'on' && (
        <button className="quiet try-sound" disabled={busy} onClick={push.test}>
          ลองแจ้งเตือน
        </button>
      )}
      {busy && <p role="status">กำลังตั้งค่า รอสักครู่…</p>}
      {error && (
        <p className="urgent" role="alert">
          {error}
        </p>
      )}
    </section>
  )
}
const ShareIcon = () => (
  <svg className="icon" viewBox="0 0 24 24" role="img" aria-label="แชร์">
    <path d="M8 10H5v11h14V10h-3M12 15V3M8 7l4-4 4 4" />
  </svg>
)

type Kind = 'promptpay' | 'shop' | 'owner'
const KINDS: Record<Kind, { title: string; label: string; note: string }> = {
  promptpay: {
    title: 'เปลี่ยนพร้อมเพย์',
    label: 'เลขพร้อมเพย์ที่รับเงิน',
    note: 'เบอร์มือถือ เลขบัตร เลขผู้เสียภาษี หรือ e-wallet เว้นว่างถ้าไม่รับโอน บิลที่ยังไม่โอนจะเปลี่ยนเป็น QR ของเลขใหม่ทันที',
  },
  shop: { title: 'เปลี่ยน PIN พนักงาน', label: 'PIN พนักงานใหม่', note: 'อย่างน้อย 8 ตัว ทุกเครื่องยกเว้นเครื่องนี้จะหลุดและต้องใส่ PIN ใหม่' },
  owner: { title: 'เปลี่ยน PIN เจ้าของ', label: 'PIN เจ้าของใหม่', note: 'อย่างน้อย 8 ตัว ทุกเครื่องยกเว้นเครื่องนี้จะหลุดและต้องใส่ PIN ใหม่' },
}

/** PINs and where the money goes: set here, without a deploy. */
function Access({ shop, change, onDone }: { shop: ShopSettings; change: ChangeAccess; onDone: (shop: ShopSettings) => void }) {
  const [open, setOpen] = useState<Kind | null>(null)
  const [done, setDone] = useState('')
  const row = (kind: Kind, name: string, value: string) => (
    <li>
      <div className="grow">
        <strong>{name}</strong>
        <span className="soft">{value}</span>
      </div>
      <button
        className="quiet"
        onClick={() => {
          setDone('')
          setOpen(kind)
        }}
        aria-label={KINDS[kind].title}
      >
        เปลี่ยน
      </button>
    </li>
  )
  return (
    <section>
      <h2>PIN และพร้อมเพย์</h2>
      <p className="soft">เปลี่ยนแล้วใช้ได้ทันที ต้องใส่ PIN เจ้าของทุกครั้งที่เปลี่ยน</p>
      <ul className="stock">
        {row('promptpay', 'พร้อมเพย์', shop.promptpay_id || 'ไม่รับโอน ลูกค้าจ่ายที่ร้านอย่างเดียว')}
        {row('shop', 'PIN พนักงาน', 'รับออเดอร์ ปิดเมนูที่หมด')}
        {row('owner', 'PIN เจ้าของ', 'แก้เมนู ดูยอดขาย และหน้านี้ทั้งหมด')}
      </ul>
      {done && <p role="status">{done}</p>}
      {open && (
        <AccessSheet
          kind={open}
          change={change}
          value={open === 'promptpay' ? (shop.promptpay_id ?? '') : ''}
          onClose={() => setOpen(null)}
          onDone={(s) => {
            setOpen(null)
            setDone(open !== 'promptpay' ? 'เปลี่ยน PIN แล้ว' : s.promptpay_id ? `ลูกค้าจะโอนเข้า ${s.promptpay_id}` : 'ปิดรับโอนแล้ว')
            onDone(s)
          }}
        />
      )}
    </section>
  )
}

function AccessSheet({ kind, change, value: old, onClose, onDone }: { kind: Kind; change: ChangeAccess; value: string; onClose: () => void; onDone: (shop: ShopSettings) => void }) {
  const { title, label, note } = KINDS[kind]
  const isPin = kind !== 'promptpay'
  const [value, setValue] = useState(old)
  const [pin, setPin] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function save(e: FormEvent) {
    e.preventDefault()
    if (busy) return
    setBusy(true)
    setError('')
    const what: AccessChange = kind === 'promptpay' ? { promptpay_id: value.trim() } : kind === 'shop' ? { new_shop_pin: value } : { new_owner_pin: value }
    try {
      onDone(await change(pin, what))
    } catch (err) {
      setError(errorText(err))
      setBusy(false)
    }
  }
  return (
    <Sheet title={title} onClose={onClose}>
      <form onSubmit={save}>
        <label className="field">
          <span>{label}</span>
          {/* Shown as typed: a slip here would lock people out, or send money to a stranger. */}
          <input
            value={value}
            onChange={(e) => setValue(e.target.value)}
            inputMode={isPin ? 'text' : 'numeric'}
            required={isPin}
            minLength={isPin ? 8 : undefined}
            maxLength={64}
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
          />
          <span className="soft">{note}</span>
        </label>
        <label className="field">
          <span>PIN เจ้าของที่ใช้อยู่ตอนนี้</span>
          <input type="password" value={pin} onChange={(e) => setPin(e.target.value)} required autoComplete="current-password" />
        </label>
        {error && (
          <p className="urgent" role="alert">
            {error}
          </p>
        )}
        <div className="sheet-foot">
          <button type="button" className="quiet" onClick={onClose}>
            ไม่เปลี่ยน
          </button>
          <button className="main grow" disabled={busy || value === old}>
            {busy ? 'กำลังบันทึก…' : 'บันทึก'}
          </button>
        </div>
      </form>
    </Sheet>
  )
}
