package promptpay

import (
	"fmt"
	"strings"
	"testing"
)

// The standard check value for CRC-16/CCITT-FALSE, from the CRC catalogue.
func TestCRC16CheckValue(t *testing.T) {
	if got := crc16("123456789"); got != "29B1" {
		t.Fatalf("crc16 = %s, want 29B1", got)
	}
}

// parse reads a flat TLV string into tag -> value.
func parse(t *testing.T, s string) map[string]string {
	t.Helper()
	out := map[string]string{}
	for len(s) > 0 {
		if len(s) < 4 {
			t.Fatalf("truncated TLV near %q", s)
		}
		var n int
		if _, err := fmt.Sscanf(s[2:4], "%d", &n); err != nil || len(s) < 4+n {
			t.Fatalf("bad length in %q", s)
		}
		out[s[:2]] = s[4 : 4+n]
		s = s[4+n:]
	}
	return out
}

func TestPayloadPhone(t *testing.T) {
	p, err := Payload("081-234-5678", 15050)
	if err != nil {
		t.Fatal(err)
	}
	// The checksum must verify, whatever the content is.
	body, sum := p[:len(p)-4], p[len(p)-4:]
	if !strings.HasSuffix(body, "6304") || crc16(body) != sum {
		t.Fatalf("bad checksum in %s", p)
	}
	f := parse(t, p)
	if f["00"] != "01" || f["01"] != "12" || f["53"] != "764" || f["58"] != "TH" {
		t.Fatalf("fixed fields wrong: %v", f)
	}
	if f["54"] != "150.50" {
		t.Fatalf("amount = %q, want 150.50", f["54"])
	}
	m := parse(t, f["29"])
	if m["00"] != "A000000677010111" || m["01"] != "0066812345678" {
		t.Fatalf("merchant block wrong: %v", m)
	}
}

func TestPayloadIDKinds(t *testing.T) {
	cases := []struct{ id, tag, account string }{
		{"0812345678", "01", "0066812345678"},
		{"1-2345-67890-12-3", "02", "1234567890123"},
		{"004999999999999", "03", "004999999999999"},
	}
	for _, c := range cases {
		p, err := Payload(c.id, 100)
		if err != nil {
			t.Fatalf("%s: %v", c.id, err)
		}
		m := parse(t, parse(t, p)["29"])
		if m[c.tag] != c.account {
			t.Errorf("%s: sub-tag %s = %q, want %q", c.id, c.tag, m[c.tag], c.account)
		}
	}
}

func TestPayloadStaticHasNoAmount(t *testing.T) {
	p, err := Payload("0812345678", 0)
	if err != nil {
		t.Fatal(err)
	}
	f := parse(t, p)
	if f["01"] != "11" {
		t.Errorf("method = %s, want 11 (static)", f["01"])
	}
	if _, has := f["54"]; has {
		t.Error("static payload must not carry an amount")
	}
}

func TestPayloadAmountFormatting(t *testing.T) {
	for satang, want := range map[int64]string{5: "0.05", 100: "1.00", 12345: "123.45", 9_900_00: "9900.00"} {
		p, _ := Payload("0812345678", satang)
		if got := parse(t, p)["54"]; got != want {
			t.Errorf("%d satang -> %q, want %q", satang, got, want)
		}
	}
}

func TestPayloadRejectsBadInput(t *testing.T) {
	for _, id := range []string{"", "12345", "1812345678", "08123456789", "08123x5678", "0812345678901234567"} {
		if _, err := Payload(id, 100); err == nil {
			t.Errorf("ID %q should be rejected", id)
		}
	}
	if _, err := Payload("0812345678", -1); err == nil {
		t.Error("negative amount should be rejected")
	}
}
