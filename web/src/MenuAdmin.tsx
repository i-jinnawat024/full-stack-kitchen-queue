import { useCallback, useEffect, useRef, useState } from 'react'
import { api, ApiError, baht, type MenuItem, type MenuInput } from './api'

const LOADS = [
  { value: 0, label: 'ไม่ใช้ครัว', hint: 'เครื่องดื่ม ของสำเร็จ' },
  { value: 1, label: 'ปกติ', hint: 'อาหารทั่วไป' },
  { value: 2, label: 'ใช้แรงมาก', hint: 'นับเป็น 2 จาน' },
  { value: 3, label: 'มากที่สุด', hint: 'นับเป็น 3 จาน' },
]

const text = (e: unknown) => (e instanceof Error ? e.message : String(e))

/**
 * The menu tab. Anyone in the kitchen can mark a dish sold out; changing the
 * menu itself asks for the owner's PIN, which the server forgets after 15 minutes.
 */
export default function MenuAdmin() {
  const [items, setItems] = useState<MenuItem[] | null>(null)
  const [owner, setOwner] = useState(false)
  const [editing, setEditing] = useState<MenuItem | 'new' | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  // Set while the PIN dialog is open: what to do once the PIN is right.
  const [afterPin, setAfterPin] = useState<{ run: () => void } | null>(null)

  const load = useCallback(async () => {
    try {
      const r = await api.shopMenu()
      setItems(r.items)
      setOwner(r.is_owner)
    } catch (e) {
      setError(text(e))
    }
  }, [])
  useEffect(() => {
    load()
  }, [load])

  /** Runs an owner action. If the PIN has expired, asks for it and runs it again. */
  async function asOwner(action: () => Promise<unknown>, onError: (msg: string) => void = setError) {
    setBusy(true)
    onError('')
    try {
      await action()
      await load()
    } catch (e) {
      if (e instanceof ApiError && e.code === 'owner_required') {
        setAfterPin({ run: () => asOwner(action, onError) })
      } else {
        onError(text(e))
      }
    } finally {
      setBusy(false)
    }
  }

  async function toggle(m: MenuItem) {
    try {
      const updated = await api.shopSetAvailable(m.id, !m.is_available)
      setItems((list) => list && list.map((x) => (x.id === m.id ? updated : x)))
    } catch (e) {
      setError(text(e))
      load()
    }
  }

  if (!items) return <div className="center muted">{error || 'กำลังโหลด…'}</div>
  const active = items.filter((m) => !m.deleted)
  const removed = items.filter((m) => m.deleted)

  function swap(i: number, j: number) {
    const ids = active.map((m) => m.id)
    ;[ids[i], ids[j]] = [ids[j], ids[i]]
    asOwner(() => api.ownerReorderMenu(ids))
  }

  return (
    <div className="menu-admin">
      <div className="menu-admin-head">
        {owner ? (
          <>
            <button className="primary" onClick={() => setEditing('new')}>
              + เพิ่มเมนู
            </button>
            <button className="secondary" onClick={() => asOwner(api.ownerLogout)}>
              แก้เสร็จแล้ว
            </button>
          </>
        ) : (
          <button className="secondary" onClick={() => setAfterPin({ run: load })}>
            แก้ไขเมนู (เจ้าของร้าน)
          </button>
        )}
      </div>
      {error && (
        <button className="alert" role="alert" onClick={() => setError('')}>
          {error}
        </button>
      )}
      {active.length === 0 && <p className="muted empty">ยังไม่มีเมนู</p>}

      {active.map((m, i) => (
        <div key={m.id} className={`stock-row ${m.is_available ? '' : 'off'}`}>
          <div>
            <div className="dish-name">{m.name}</div>
            <div className="muted small">
              {baht(m.price_satang)} · ขายแล้ววันนี้ {m.sold_today}
              {m.daily_limit !== null && ` / ${m.daily_limit}`}
            </div>
            {!m.is_available && <div className="small warn-text">ปิดขายอยู่</div>}
          </div>
          {owner ? (
            <span className="row-actions">
              <button className="secondary icon" disabled={busy || i === 0} onClick={() => swap(i, i - 1)} aria-label={`เลื่อน ${m.name} ขึ้น`}>
                ↑
              </button>
              <button className="secondary icon" disabled={busy || i === active.length - 1} onClick={() => swap(i, i + 1)} aria-label={`เลื่อน ${m.name} ลง`}>
                ↓
              </button>
              <button className="secondary" onClick={() => setEditing(m)}>
                แก้ไข
              </button>
            </span>
          ) : (
            <button className={m.is_available ? 'secondary' : 'primary'} onClick={() => toggle(m)}>
              {m.is_available ? 'ปิดขาย (หมด)' : 'เปิดขาย'}
            </button>
          )}
        </div>
      ))}

      {owner && removed.length > 0 && (
        <details className="removed">
          <summary>เมนูที่ลบไปแล้ว {removed.length} รายการ</summary>
          {removed.map((m) => (
            <div key={m.id} className="stock-row">
              <div>
                {m.name} <span className="muted small">{baht(m.price_satang)}</span>
              </div>
              <button className="secondary" disabled={busy} onClick={() => asOwner(() => api.ownerRestoreMenu(m.id))}>
                นำกลับมา
              </button>
            </div>
          ))}
        </details>
      )}

      {editing && (
        <DishForm
          item={editing === 'new' ? null : editing}
          busy={busy}
          onClose={() => setEditing(null)}
          onSave={(input, onError) =>
            asOwner(async () => {
              if (editing === 'new') await api.ownerCreateMenu(input)
              else await api.ownerUpdateMenu(editing.id, input)
              setEditing(null)
            }, onError)
          }
          onDelete={(m, onError) =>
            asOwner(async () => {
              await api.ownerDeleteMenu(m.id)
              setEditing(null)
            }, onError)
          }
        />
      )}
      {afterPin && (
        <OwnerPin
          onCancel={() => setAfterPin(null)}
          onDone={() => {
            setAfterPin(null)
            afterPin.run()
          }}
        />
      )}
    </div>
  )
}

/** A native dialog, open as long as it is mounted. Esc and focus trap come for free. */
function Modal({ label, onClose, children }: { label: string; onClose: () => void; children: React.ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    if (ref.current && !ref.current.open) ref.current.showModal()
  }, [])
  return (
    <dialog ref={ref} className="sheet modal" aria-label={label} onClose={onClose}>
      {children}
    </dialog>
  )
}

function OwnerPin({ onDone, onCancel }: { onDone: () => void; onCancel: () => void }) {
  const [pin, setPin] = useState('')
  const [error, setError] = useState('')
  async function submit(e: React.FormEvent) {
    e.preventDefault()
    try {
      await api.ownerLogin(pin)
      onDone()
    } catch (err) {
      setPin('')
      setError(text(err))
    }
  }
  return (
    <Modal label="PIN เจ้าของร้าน" onClose={onCancel}>
      <form className="sheet-body form" onSubmit={submit}>
        <label>
          <span className="label">PIN เจ้าของร้าน</span>
          <input type="password" inputMode="numeric" autoComplete="off" autoFocus value={pin} onChange={(e) => setPin(e.target.value)} />
        </label>
        <p className="small muted">แก้ไขได้ 15 นาที แล้วระบบจะล็อกเอง</p>
        {error && (
          <p className="danger-text" role="alert">
            {error}
          </p>
        )}
        <div className="form-actions">
          <button type="button" className="secondary" onClick={onCancel}>
            ยกเลิก
          </button>
          <button className="primary" disabled={!pin}>
            ปลดล็อก
          </button>
        </div>
      </form>
    </Modal>
  )
}

type OnError = (msg: string) => void

function DishForm({
  item,
  busy,
  onClose,
  onSave,
  onDelete,
}: {
  item: MenuItem | null
  busy: boolean
  onClose: () => void
  onSave: (input: MenuInput, onError: OnError) => void
  onDelete: (item: MenuItem, onError: OnError) => void
}) {
  const [name, setName] = useState(item?.name ?? '')
  const [price, setPrice] = useState(item ? String(item.price_satang / 100) : '')
  const [options, setOptions] = useState(item?.options ?? [])
  const [option, setOption] = useState('') // being typed
  const [limited, setLimited] = useState(item ? item.daily_limit !== null : false)
  const [limit, setLimit] = useState(String(item?.daily_limit ?? ''))
  const [load, setLoad] = useState(item?.prep_load ?? 1)
  const [error, setError] = useState('')
  // A value set outside this form still shows, instead of silently changing.
  const loads = LOADS.some((l) => l.value === load) ? LOADS : [...LOADS, { value: load, label: `นับเป็น ${load} จาน`, hint: '' }]

  const withTyped = () => {
    const o = option.trim()
    return o && !options.includes(o) ? [...options, o] : options
  }
  function addOption() {
    setOptions(withTyped())
    setOption('')
  }

  function submit(e: React.FormEvent) {
    e.preventDefault()
    if (busy) return
    if (!/^\d+(\.\d{1,2})?$/.test(price.trim())) return setError('กรุณาใส่ราคาเป็นตัวเลข เช่น 60')
    if (limited && !/^\d+$/.test(limit.trim())) return setError('กรุณาใส่จำนวนที่ขายต่อวันเป็นตัวเลข')
    onSave(
      {
        name,
        price_satang: Math.round(Number(price) * 100),
        options: withTyped(), // typed but not added yet: they clearly meant it
        daily_limit: limited ? Number(limit) : null,
        prep_load: load,
      },
      setError,
    )
  }

  const title = item ? 'แก้ไขเมนู' : 'เพิ่มเมนู'
  return (
    <Modal label={title} onClose={onClose}>
      <form className="sheet-body form" onSubmit={submit}>
        <div className="sheet-head">
          <h2>{title}</h2>
          <button type="button" className="close" onClick={onClose} aria-label="ปิด">
            ×
          </button>
        </div>
        <label>
          <span className="label">ชื่อเมนู</span>
          <input value={name} maxLength={60} required onChange={(e) => setName(e.target.value)} />
        </label>
        <label>
          <span className="label">ราคา (บาท)</span>
          <input className="short" inputMode="decimal" value={price} required onChange={(e) => setPrice(e.target.value)} />
        </label>

        <div className="field">
          <label htmlFor="dish-option" className="label">
            ตัวเลือกให้ลูกค้า
          </label>
          <p className="small muted">ไม่คิดเงินเพิ่ม เช่น ไม่เผ็ด ไม่ใส่ต้นหอม</p>
          {options.length > 0 && (
            <div className="chips">
              {options.map((o) => (
                <button key={o} type="button" className="chip" onClick={() => setOptions(options.filter((x) => x !== o))} aria-label={`เอา ${o} ออก`}>
                  {o} ×
                </button>
              ))}
            </div>
          )}
          <div className="inline">
            <input
              id="dish-option"
              value={option}
              maxLength={40}
              onChange={(e) => setOption(e.target.value)}
              onKeyDown={(e) => {
                // Enter also confirms a Thai/Japanese keyboard suggestion; leave that alone.
                if (e.key !== 'Enter' || e.nativeEvent.isComposing) return
                e.preventDefault() // add the option, do not submit the form
                addOption()
              }}
            />
            <button type="button" className="secondary" disabled={!option.trim()} onClick={addOption}>
              เพิ่ม
            </button>
          </div>
        </div>

        <div className="field">
          <label className="check">
            <input type="checkbox" checked={limited} onChange={(e) => setLimited(e.target.checked)} />
            <span className="label">จำกัดจำนวนต่อวัน</span>
          </label>
          {limited && (
            <div className="inline">
              <input className="short" inputMode="numeric" aria-label="จำนวนต่อวัน" value={limit} onChange={(e) => setLimit(e.target.value)} />
              <span>ที่ต่อวัน{item ? ` · วันนี้ขายแล้ว ${item.sold_today}` : ''}</span>
            </div>
          )}
        </div>

        <fieldset className="field">
          <legend className="label">ใช้แรงครัวแค่ไหน</legend>
          <p className="small muted">ใช้คำนวณว่าแต่ละช่วงเวลารับได้อีกกี่จาน</p>
          <div className="pay-options">
            {loads.map((l) => (
              <button key={l.value} type="button" className={`pay-option ${load === l.value ? 'on' : ''}`} aria-pressed={load === l.value} onClick={() => setLoad(l.value)}>
                <strong>{l.label}</strong>
                <small>{l.hint}</small>
              </button>
            ))}
          </div>
        </fieldset>

        {error && (
          <p className="danger-text" role="alert">
            {error}
          </p>
        )}
        <div className="form-actions">
          {item && (
            <button
              type="button"
              className="link danger"
              disabled={busy}
              onClick={() => {
                if (confirm(`ลบ "${item.name}" ออกจากเมนู? ออเดอร์เดิมไม่เปลี่ยน และนำกลับมาได้ภายหลัง`)) onDelete(item, setError)
              }}
            >
              ลบเมนู
            </button>
          )}
          <button className="primary big" disabled={busy}>
            {busy ? 'กำลังบันทึก…' : item ? 'บันทึก' : 'เพิ่มเมนู'}
          </button>
        </div>
      </form>
    </Modal>
  )
}
