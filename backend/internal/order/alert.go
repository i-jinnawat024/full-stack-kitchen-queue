package order

import (
	"fmt"
	"strings"
	"time"
)

// Unseen is an order nobody in the shop has acknowledged. PickupAt is in the
// shop's time zone.
type Unseen struct {
	OrderNo  string
	PickupAt time.Time
}

// maxAlertLines keeps the message readable, and far below LINE's length limit.
const maxAlertLines = 10

// UnseenAlert is the LINE message for the owner. Several missed orders share
// one message, because each push counts against the LINE quota.
func UnseenAlert(missed []Unseen) string {
	var b strings.Builder
	fmt.Fprintf(&b, "⚠️ มี %d ออเดอร์ที่ยังไม่มีใครกดรับทราบ", len(missed))
	for i, u := range missed {
		if i == maxAlertLines {
			fmt.Fprintf(&b, "\nและอีก %d ออเดอร์", len(missed)-i)
			break
		}
		fmt.Fprintf(&b, "\n#%s รับ %s น.", u.OrderNo, u.PickupAt.Format("15:04"))
	}
	b.WriteString("\nกรุณาเช็คว่าจอครัวเปิดอยู่และมีคนดู")
	return b.String()
}
