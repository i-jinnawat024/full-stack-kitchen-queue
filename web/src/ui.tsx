import { useEffect, useRef, type ReactNode } from 'react'
import type { OrderItem } from './api'

/** A native dialog, open as long as it is mounted: a bottom sheet on phones, centred on a tablet. */
export function Sheet({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    if (ref.current && !ref.current.open) ref.current.showModal()
  }, [])
  return (
    <dialog ref={ref} className="sheet" aria-label={title} onClose={onClose}>
      <div className="sheet-head">
        <h2>{title}</h2>
        <button type="button" className="round" onClick={onClose} aria-label="ปิด">
          ×
        </button>
      </div>
      {children}
    </dialog>
  )
}

export interface Question {
  title: string
  detail: string
  yes: string // what the button does, in words
  no: string
  danger?: boolean
  run: () => void
}

/** Asks before something that cannot be taken back. */
export function Confirm({ question: q, onClose }: { question: Question; onClose: () => void }) {
  return (
    <Sheet title={q.title} onClose={onClose}>
      <p>{q.detail}</p>
      <div className="sheet-foot">
        <button className="quiet" autoFocus onClick={onClose}>
          {q.no}
        </button>
        <button
          className={`main grow ${q.danger ? 'danger' : ''}`}
          onClick={() => {
            onClose()
            q.run()
          }}
        >
          {q.yes}
        </button>
      </div>
    </Sheet>
  )
}

export function Stepper({ qty, max, min = 0, onChange, label }: { qty: number; max: number; min?: number; onChange: (delta: number) => void; label: string }) {
  return (
    <div className="stepper">
      <button type="button" className="round" onClick={() => onChange(-1)} disabled={qty <= min} aria-label={`ลด ${label}`}>
        −
      </button>
      <span aria-live="polite">{qty}</span>
      <button type="button" className="round" onClick={() => onChange(1)} disabled={qty >= max} aria-label={`เพิ่ม ${label}`}>
        +
      </button>
    </div>
  )
}

export function Switch({ on, label, disabled, onChange }: { on: boolean; label: string; disabled?: boolean; onChange: () => void }) {
  return <button type="button" role="switch" className="switch" aria-checked={on} aria-label={label} disabled={disabled} onClick={onChange} />
}

/** The dishes of an order, the same on the customer's bill and the kitchen's ticket. */
export function Lines({ items }: { items: OrderItem[] }) {
  return (
    <ul className="lines">
      {items.map((it, i) => (
        <li key={i}>
          <b>{it.qty}</b>
          <span>
            {it.name}
            {it.options.length > 0 && <em>{it.options.join(', ')}</em>}
          </span>
        </li>
      ))}
    </ul>
  )
}
