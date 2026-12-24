import { useEffect, useState } from 'react'
import { api, baht, clock, errorText, type Order } from './api'
import { Lines } from './ui'

const ENDED: Partial<Record<Order['status'], string>> = {
  PICKED_UP: 'รับแล้ว',
  CANCELLED: 'ยกเลิก',
  EXPIRED: 'หมดเวลาโอน',
}
const when = (iso: string) =>
  new Date(iso).toLocaleString('th-TH', { day: 'numeric', month: 'short', year: '2-digit', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Bangkok' })

/** The customer's orders that are over. It asks again when `changed` changes. */
export function History({ changed }: { changed: string }) {
  const [orders, setOrders] = useState<Order[] | null>(null)
  const [more, setMore] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [tries, setTries] = useState(0)

  useEffect(() => {
    let stopped = false
    api.myHistory().then(
      (page) => {
        if (stopped) return
        setOrders(page.orders)
        setMore(page.more)
        setError('')
      },
      (e) => !stopped && setError(errorText(e)),
    )
    return () => {
      stopped = true
    }
  }, [changed, tries])

  async function older() {
    const last = orders?.at(-1)
    if (!last) return setTries((n) => n + 1)
    setLoading(true)
    try {
      const page = await api.myHistory(last.id)
      // If the list was loaded anew meanwhile, this page may not follow it any more.
      setOrders((list) => (list?.at(-1)?.id === last.id ? [...list, ...page.orders] : list))
      setMore(page.more)
      setError('')
    } catch (e) {
      setError(errorText(e))
    } finally {
      setLoading(false)
    }
  }

  return (
    <>
      {!orders && !error && <p className="soft">กำลังโหลด…</p>}
      {orders?.length === 0 && <p className="soft">ยังไม่มีออเดอร์ที่จบแล้ว ออเดอร์ที่รับอาหารแล้วจะอยู่ที่นี่</p>}
      {orders?.map((o) => (
        <details key={o.id} className="past">
          <summary>
            <span className="past-what">
              <strong>{o.items.map((it) => (it.qty > 1 ? `${it.name} ${it.qty}` : it.name)).join(', ')}</strong>
              <span className="soft">{when(o.created_at)}</span>
            </span>
            <span className="past-sum">
              <strong>{baht(o.total_satang)}</strong>
              <span className={o.status === 'PICKED_UP' ? 'soft' : 'urgent'}>{ENDED[o.status]}</span>
            </span>
          </summary>
          <p className="soft">
            คิว {o.order_no} {o.payment_method === 'cash' ? 'จ่ายที่ร้าน' : 'โอนพร้อมเพย์'}
            {o.pickup_at && ` นัดรับ ${clock(o.pickup_at)} น.`}
          </p>
          <Lines items={o.items} />
          {o.note && <p className="note">{o.note}</p>}
        </details>
      ))}
      {error && (
        <p className="notice bad" role="alert">
          {error}
        </p>
      )}
      {(more || (error && !orders)) && (
        <button className="text" disabled={loading} onClick={older}>
          {loading ? 'กำลังโหลด…' : orders ? 'ดูเก่ากว่านี้' : 'ลองใหม่'}
        </button>
      )}
    </>
  )
}
