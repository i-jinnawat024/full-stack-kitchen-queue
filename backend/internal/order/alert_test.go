package order

import (
	"strings"
	"testing"
	"time"
)

func TestUnseenAlertListsOrdersAndCapsTheList(t *testing.T) {
	at := time.Date(2026, 12, 22, 12, 15, 0, 0, time.UTC)
	one := UnseenAlert([]Unseen{{"007", at}})
	if !strings.Contains(one, "มี 1 ออเดอร์") || !strings.Contains(one, "#007 รับ 12:15 น.") || strings.Contains(one, "และอีก") {
		t.Errorf("unexpected message: %q", one)
	}
	many := UnseenAlert(make([]Unseen, maxAlertLines+3))
	if !strings.Contains(many, "มี 13 ออเดอร์") || !strings.Contains(many, "และอีก 3 ออเดอร์") || strings.Count(many, "รับ 00:00") != maxAlertLines {
		t.Errorf("a long list should be cut and say how many are left: %q", many)
	}
}
