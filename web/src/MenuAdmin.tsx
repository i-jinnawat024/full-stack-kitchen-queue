import { useCallback, useEffect, useState } from 'react'
import { api, baht, errorText, photoUrl, type MenuItem, type MenuInput } from './api'
import { shrinkPhoto } from './photo'
import { Confirm, Sheet, Switch } from './ui'

/**
 * The menu tab. Anyone in the kitchen can mark a dish sold out; only who logged
 * in with the owner's PIN can change the menu itself.
 */
export default function MenuAdmin() {
  const [items, setItems] = useState<MenuItem[] | null>(null)
  const [owner, setOwner] = useState(false)
  const [editing, setEditing] = useState<MenuItem | 'new' | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  const load = useCallback(async () => {
    try {
      const r = await api.shopMenu()
      setItems(r.items)
      setOwner(r.is_owner)
    } catch (e) {
      setError(errorText(e))
    }
  }, [])
  useEffect(() => {
    load()
  }, [load])

  async function asOwner(action: () => Promise<unknown>, onError: (msg: string) => void = setError) {
    setBusy(true)
    onError('')
    try {
      await action()
      await load()
    } catch (e) {
      onError(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  async function toggle(m: MenuItem) {
    try {
      const updated = await api.shopSetAvailable(m.id, !m.is_available)
      setItems((list) => list && list.map((x) => (x.id === m.id ? updated : x)))
    } catch (e) {
      setError(errorText(e))
      load()
    }
  }

  if (!items) return <div className="blank">{error || 'กำลังโหลด…'}</div>
  const active = items.filter((m) => !m.deleted)
  const removed = items.filter((m) => m.deleted)

  function swap(i: number, j: number) {
    const ids = active.map((m) => m.id)
    ;[ids[i], ids[j]] = [ids[j], ids[i]]
    asOwner(() => api.ownerReorderMenu(ids))
  }

  return (
    <div className="settings">
      <section>
        <div className="row">
          <div>
            <h2>เมนู {active.length} อย่าง</h2>
            <p className="soft">ปิดสวิตช์เมื่อของหมด ลูกค้าจะสั่งเมนูนั้นไม่ได้</p>
          </div>
          {owner && (
            <button className="main" onClick={() => setEditing('new')}>
              เพิ่มเมนู
            </button>
          )}
        </div>
        {error && (
          <p className="notice bad" role="alert">
            {error}
          </p>
        )}
        {active.length === 0 && <p className="empty">{owner ? 'ยังไม่มีเมนู กดเพิ่มเมนูได้เลย' : 'ยังไม่มีเมนู เจ้าของร้านเพิ่มได้โดยเข้าด้วย PIN เจ้าของ'}</p>}
        <ul className="stock">
          {active.map((m, i) => (
            <li key={m.id} className={m.is_available ? '' : 'off'}>
              {m.photo && <img className="thumb" src={photoUrl(m.photo)} alt="" loading="lazy" />}
              <div className="grow">
                <strong>{m.name}</strong>
                <span className="soft">
                  {baht(m.price_satang)}, วันนี้ขายไป {m.sold_today}
                  {m.daily_limit !== null && ` จาก ${m.daily_limit}`}
                </span>
              </div>
              {owner && (
                <div className="actions">
                  <button className="round" disabled={busy || i === 0} onClick={() => swap(i, i - 1)} aria-label={`เลื่อน ${m.name} ขึ้น`}>
                    ↑
                  </button>
                  <button className="round" disabled={busy || i === active.length - 1} onClick={() => swap(i, i + 1)} aria-label={`เลื่อน ${m.name} ลง`}>
                    ↓
                  </button>
                  <button className="quiet" onClick={() => setEditing(m)}>
                    แก้ไข
                  </button>
                </div>
              )}
              <div className="on-sale">
                <span>{m.is_available ? 'ขายอยู่' : 'ของหมด'}</span>
                <Switch on={m.is_available} label={`ขาย ${m.name}`} onChange={() => toggle(m)} />
              </div>
            </li>
          ))}
        </ul>
      </section>

      {owner && removed.length > 0 && (
        <details className="removed">
          <summary>เมนูที่ลบไปแล้ว {removed.length} อย่าง</summary>
          <ul className="stock">
            {removed.map((m) => (
              <li key={m.id}>
                <div className="grow">
                  <strong>{m.name}</strong>
                  <span className="soft">{baht(m.price_satang)}</span>
                </div>
                <button className="quiet" disabled={busy} onClick={() => asOwner(() => api.ownerRestoreMenu(m.id))}>
                  นำกลับมา
                </button>
              </li>
            ))}
          </ul>
        </details>
      )}

      {editing && (
        <DishForm
          item={editing === 'new' ? null : editing}
          busy={busy}
          onClose={() => setEditing(null)}
          onSave={(input, photo, onError) =>
            asOwner(async () => {
              const saved = editing === 'new' ? await api.ownerCreateMenu(input) : await api.ownerUpdateMenu(editing.id, input)
              if (photo !== undefined) {
                // The dish exists by now. If the photo fails, trying again must not add the dish twice.
                setEditing(saved)
                await api.ownerSetPhoto(saved.id, photo)
              }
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
    </div>
  )
}

type OnError = (msg: string) => void
type PhotoChange = Blob | null | undefined // a new one, taken away, or left as it is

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
  onSave: (input: MenuInput, photo: PhotoChange, onError: OnError) => void
  onDelete: (item: MenuItem, onError: OnError) => void
}) {
  const [name, setName] = useState(item?.name ?? '')
  const [price, setPrice] = useState(item ? String(item.price_satang / 100) : '')
  const [options, setOptions] = useState(item?.options ?? [])
  const [option, setOption] = useState('') // being typed
  const [limited, setLimited] = useState(item ? item.daily_limit !== null : false)
  const [limit, setLimit] = useState(String(item?.daily_limit ?? ''))
  const [error, setError] = useState('')
  const [deleting, setDeleting] = useState(false)
  const [photo, setPhoto] = useState<PhotoChange>(undefined)
  const [preview, setPreview] = useState('') // address of the new photo, only in this browser
  useEffect(() => {
    if (!photo) return setPreview('')
    const url = URL.createObjectURL(photo)
    setPreview(url)
    return () => URL.revokeObjectURL(url)
  }, [photo])
  const picture = photo === undefined ? item?.photo && photoUrl(item.photo) : preview

  async function choosePhoto(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    e.target.value = '' // the same file can be chosen again
    if (!file) return
    setError('')
    try {
      setPhoto(await shrinkPhoto(file))
    } catch (err) {
      setError(errorText(err))
    }
  }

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
      },
      photo,
      setError,
    )
  }

  if (deleting && item) {
    return (
      <Confirm
        question={{
          title: `ลบ ${item.name}?`,
          detail: 'ลูกค้าจะไม่เห็นเมนูนี้อีก ออเดอร์เดิมไม่เปลี่ยน และนำกลับมาได้ภายหลัง',
          yes: 'ลบเมนู',
          no: 'เก็บไว้',
          danger: true,
          run: () => onDelete(item, setError),
        }}
        onClose={() => setDeleting(false)}
      />
    )
  }

  return (
    <Sheet title={item ? 'แก้ไขเมนู' : 'เพิ่มเมนู'} onClose={onClose}>
      <form onSubmit={submit}>
        <label className="field">
          <span>ชื่อเมนู</span>
          <input value={name} maxLength={60} required onChange={(e) => setName(e.target.value)} />
        </label>
        <label className="field">
          <span>ราคา (บาท)</span>
          <input className="short" inputMode="decimal" value={price} required onChange={(e) => setPrice(e.target.value)} />
        </label>

        <div className="field">
          <span>รูปอาหาร (ไม่บังคับ)</span>
          {picture && <img className="photo" src={picture} alt="รูปที่ลูกค้าจะเห็น" />}
          <div className="actions">
            {/* The label is the button: the browser's own file button cannot be translated. */}
            <label className="quiet file">
              {picture ? 'เปลี่ยนรูป' : 'เลือกรูป'}
              <input id="dish-photo" type="file" accept="image/*" onChange={choosePhoto} />
            </label>
            {picture && (
              <button type="button" className="text" onClick={() => setPhoto(null)}>
                เอารูปออก
              </button>
            )}
          </div>
        </div>

        <div className="field">
          <label htmlFor="dish-option">ตัวเลือกให้ลูกค้า ไม่คิดเงินเพิ่ม เช่น ไม่เผ็ด</label>
          {options.length > 0 && (
            <div className="chips">
              {options.map((o) => (
                <button key={o} type="button" onClick={() => setOptions(options.filter((x) => x !== o))} aria-label={`เอา ${o} ออก`}>
                  {o} ×
                </button>
              ))}
            </div>
          )}
          <div className="actions">
            <input
              id="dish-option"
              value={option}
              maxLength={40}
              onChange={(e) => setOption(e.target.value)}
              onKeyDown={(e) => {
                // Enter also confirms a keyboard suggestion; leave that alone.
                if (e.key !== 'Enter' || e.nativeEvent.isComposing) return
                e.preventDefault() // add the option, do not submit the form
                addOption()
              }}
            />
            <button type="button" className="quiet" disabled={!option.trim()} onClick={addOption}>
              เพิ่ม
            </button>
          </div>
        </div>

        <label className="choice">
          <input type="checkbox" checked={limited} onChange={(e) => setLimited(e.target.checked)} />
          <span>จำกัดจำนวนที่ขายต่อวัน</span>
        </label>
        {limited && (
          <label className="field">
            <span>ขายได้กี่ที่ต่อวัน{item ? ` (วันนี้ขายไป ${item.sold_today})` : ''}</span>
            <input className="short" inputMode="numeric" value={limit} onChange={(e) => setLimit(e.target.value)} />
          </label>
        )}

        {error && (
          <p className="urgent" role="alert">
            {error}
          </p>
        )}
        <div className="sheet-foot">
          {item && (
            <button type="button" className="text" disabled={busy} onClick={() => setDeleting(true)}>
              ลบเมนู
            </button>
          )}
          <button className="main big" disabled={busy}>
            {busy ? 'กำลังบันทึก…' : item ? 'บันทึก' : 'เพิ่มเมนู'}
          </button>
        </div>
      </form>
    </Sheet>
  )
}
