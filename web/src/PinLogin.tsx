import { useRef, useState, type FormEvent } from 'react'
import { api, ApiError, errorText, SHOP_NAME } from './api'
import { CatNap } from './art'

const OPEN_MS = 1_100 // as long as the animations of .gate.opening

const isWrongPin = (e: unknown) => e instanceof ApiError && e.code === 'wrong_pin'
const still = () => matchMedia('(prefers-reduced-motion: reduce)').matches

/** Rolls the door up off the board behind it. On a copy, because React takes the page itself away at once. */
function rollUp(gate: HTMLElement) {
  if (still()) return
  const copy = gate.cloneNode(true) as HTMLElement
  copy.classList.add('opening')
  copy.inert = true
  document.body.append(copy)
  setTimeout(() => copy.remove(), OPEN_MS)
}

/** The shop with its steel door down. The right PIN rolls it up; a wrong one only rattles it. */
export default function PinLogin({ onDone }: { onDone: () => void }) {
  const [pin, setPin] = useState('')
  const [shown, setShown] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const gate = useRef<HTMLElement>(null)
  const door = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLInputElement>(null)

  async function submit(e: FormEvent) {
    e.preventDefault()
    if (busy) return // each try counts towards the server's limit
    setBusy(true)
    setError(null)
    try {
      await api.shopLogin(pin)
      rollUp(gate.current!)
      onDone()
    } catch (err) {
      setBusy(false)
      setError(err)
      if (!isWrongPin(err)) return
      // Typing replaces it, and showing it tells which letter was wrong.
      input.current?.focus()
      input.current?.select()
      if (!still()) {
        door.current?.animate(
          { transform: ['none', 'translateY(-12px)', 'none', 'translateY(-5px)', 'none'], easing: 'ease-in-out' },
          380,
        )
      }
    }
  }

  let help = 'เครื่องนี้จะยังไม่ขึ้นออเดอร์ใหม่จนกว่าจะใส่ PIN'
  if (isWrongPin(error)) help = `PIN ไม่ถูกต้อง ${shown ? 'ตรวจตัวที่พิมพ์อีกครั้ง' : 'กด “แสดง” เพื่อดูตัวที่พิมพ์'}`
  else if (error instanceof TypeError) help = 'ต่ออินเทอร์เน็ตไม่ได้ ตรวจเน็ตของเครื่องนี้แล้วลองใหม่' // fetch's own words are in English
  else if (error) help = errorText(error)

  return (
    <main className="gate" ref={gate}>
      <h1 className="gate-name">{SHOP_NAME}</h1>
      <div className="gate-door" ref={door}>
        <form className="lock" onSubmit={submit}>
          <label htmlFor="pin">PIN พนักงานหรือเจ้าของร้าน</label>
          <div className="lock-pin">
            {/* The PIN has letters too, so not a number pad. */}
            <input
              ref={input}
              id="pin"
              type={shown ? 'text' : 'password'}
              autoComplete="current-password"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              enterKeyHint="go"
              autoFocus
              required
              aria-invalid={isWrongPin(error)}
              aria-describedby="pin-help"
              value={pin}
              onChange={(e) => {
                setPin(e.target.value)
                setError(null)
              }}
            />
            {/* Pressing it leaves the keyboard open. */}
            <button type="button" aria-label={shown ? 'ซ่อน PIN' : 'แสดง PIN'} onMouseDown={(e) => e.preventDefault()} onClick={() => setShown(!shown)}>
              {shown ? 'ซ่อน' : 'แสดง'}
            </button>
          </div>
          <button className="main big" disabled={busy}>
            {busy ? 'กำลังเข้า…' : 'เข้าหน้าร้าน'}
          </button>
          <p id="pin-help" className={error ? 'urgent' : ''} role={error ? 'alert' : undefined}>
            {help}
          </p>
        </form>
      </div>
      <div className="gate-street">
        <CatNap />
      </div>
    </main>
  )
}
