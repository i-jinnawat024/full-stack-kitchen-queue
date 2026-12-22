// The text inside a Thai PromptPay QR code (EMVCo "merchant presented" format).
// The browser draws the picture.

/** ID: mobile number (10 digits), national/tax ID (13) or e-wallet ID (15). */
export function promptPayPayload(id: string, satang: number): string {
  const [kind, account] = normalizeId(id)
  if (!Number.isInteger(satang) || satang < 0 || satang > 99_999_999_99) throw new Error('promptpay: amount out of range')
  const amount = satang
    ? tlv('54', `${Math.floor(satang / 100)}.${String(satang % 100).padStart(2, '0')}`)
    : ''
  const p =
    tlv('00', '01') +
    tlv('01', satang ? '12' : '11') + // 12 = one-time with a fixed amount, 11 = the payer types it
    tlv('29', tlv('00', 'A000000677010111') + tlv(kind, account)) +
    tlv('53', '764') + // THB
    amount +
    tlv('58', 'TH') +
    '6304' // CRC tag and length; the checksum covers these too
  return p + crc16(p)
}

function normalizeId(id: string): [kind: string, account: string] {
  const d = id.replace(/[- ]/g, '')
  if (/^0\d{9}$/.test(d)) return ['01', '0066' + d.slice(1)]
  if (/^\d{13}$/.test(d)) return ['02', d]
  if (/^\d{15}$/.test(d)) return ['03', d]
  throw new Error('promptpay: ID must be a 10-digit mobile number, 13-digit national/tax ID or 15-digit e-wallet ID')
}

const tlv = (tag: string, value: string) => tag + String(value.length).padStart(2, '0') + value

/** CRC-16/CCITT-FALSE as 4 upper-case hex digits. */
export function crc16(s: string): string {
  let crc = 0xffff
  for (let i = 0; i < s.length; i++) {
    crc ^= s.charCodeAt(i) << 8
    for (let b = 0; b < 8; b++) crc = (crc & 0x8000 ? (crc << 1) ^ 0x1021 : crc << 1) & 0xffff
  }
  return crc.toString(16).toUpperCase().padStart(4, '0')
}
