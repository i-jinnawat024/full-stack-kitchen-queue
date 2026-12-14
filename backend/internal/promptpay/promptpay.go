// Package promptpay builds the text inside a Thai PromptPay QR code (the
// EMVCo "merchant presented" format used by Thai banks). It only produces the
// string; the browser draws the QR image. No network, no database.
package promptpay

import (
	"errors"
	"fmt"
	"strings"
)

// Payload returns the QR text for paying `amountSatang` to a PromptPay ID.
// The ID is a mobile number (10 digits starting with 0), a national ID or tax
// ID (13 digits) or an e-wallet ID (15 digits). An amount of 0 makes a static
// QR where the payer types the amount; the shop always passes a real amount.
func Payload(id string, amountSatang int64) (string, error) {
	kind, account, err := normalizeID(id)
	if err != nil {
		return "", err
	}
	if amountSatang < 0 || amountSatang > 99_999_999_99 {
		return "", errors.New("promptpay: amount out of range")
	}

	method := "11" // static: payer may change the amount
	if amountSatang > 0 {
		method = "12" // dynamic: one-time, amount fixed
	}
	merchant := tlv("00", "A000000677010111") + tlv(kind, account) // 00 = PromptPay application ID

	p := tlv("00", "01") + // payload format version
		tlv("01", method) +
		tlv("29", merchant) +
		tlv("53", "764") + // currency: THB
		amountField(amountSatang) +
		tlv("58", "TH") +
		"6304" // CRC tag and length; the checksum itself goes after it
	return p + crc16(p), nil
}

func amountField(satang int64) string {
	if satang == 0 {
		return ""
	}
	return tlv("54", fmt.Sprintf("%d.%02d", satang/100, satang%100))
}

// normalizeID returns the EMV sub-tag for the ID type and the account value.
func normalizeID(id string) (tag, account string, err error) {
	var digits strings.Builder
	for _, r := range id {
		switch {
		case r >= '0' && r <= '9':
			digits.WriteRune(r)
		case r == '-' || r == ' ':
		default:
			return "", "", fmt.Errorf("promptpay: invalid character %q in ID", r)
		}
	}
	d := digits.String()
	switch {
	case len(d) == 10 && d[0] == '0':
		return "01", "0066" + d[1:], nil // 0812345678 -> 0066812345678
	case len(d) == 13:
		return "02", d, nil
	case len(d) == 15:
		return "03", d, nil
	}
	return "", "", errors.New("promptpay: ID must be a 10-digit mobile number, 13-digit national/tax ID or 15-digit e-wallet ID")
}

// tlv is the EMV "tag, two-digit length, value" encoding.
func tlv(tag, value string) string {
	return fmt.Sprintf("%s%02d%s", tag, len(value), value)
}

// crc16 is CRC-16/CCITT-FALSE (polynomial 0x1021, start value 0xFFFF) over the
// whole payload including the "6304" prefix, written as 4 upper-case hex digits.
func crc16(s string) string {
	crc := uint16(0xFFFF)
	for i := 0; i < len(s); i++ {
		crc ^= uint16(s[i]) << 8
		for range 8 {
			if crc&0x8000 != 0 {
				crc = crc<<1 ^ 0x1021
			} else {
				crc <<= 1
			}
		}
	}
	return fmt.Sprintf("%04X", crc)
}
