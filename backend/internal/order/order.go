package order

import (
	"errors"
	"fmt"
	"slices"
	"time"
	"unicode/utf8"
)

var (
	ErrNotFound          = errors.New("not found")
	ErrInvalidTransition = errors.New("invalid status transition")
)

// ValidationError is a bad request whose message can be shown to the customer.
type ValidationError struct{ Msg string }

func (e *ValidationError) Error() string { return e.Msg }

// SoldOutError means the dish is switched off or today's limit is used up.
type SoldOutError struct{ ItemName string }

func (e *SoldOutError) Error() string { return fmt.Sprintf("%s หมดแล้ว", e.ItemName) }

// PriceChangedError: the owner changed a price after the customer loaded the
// menu, so the total they agreed to is not what the order would cost.
type PriceChangedError struct{}

func (e *PriceChangedError) Error() string {
	return "ราคาเมนูเพิ่งเปลี่ยน กรุณาดูยอดใหม่แล้วกดยืนยันอีกครั้ง"
}

// ClosedError: the shop switched orders off (the "pause" button).
type ClosedError struct{}

func (e *ClosedError) Error() string {
	return "ร้านหยุดรับออเดอร์ชั่วคราว"
}

// SlotUnavailableError: the chosen time is not a slot customers may pick
// (passed, too soon, or outside opening hours). The client should reload slots.
type SlotUnavailableError struct{}

func (e *SlotUnavailableError) Error() string {
	return "เวลานี้เลือกไม่ได้แล้ว กรุณาเลือกเวลารับใหม่"
}

// SlotFullError: the kitchen has no room left in that slot.
type SlotFullError struct{}

func (e *SlotFullError) Error() string {
	return "ช่วงเวลานี้เต็มแล้ว กรุณาเลือกเวลาอื่น"
}

// MaxUnpaidOrders is how many PromptPay orders one customer may have waiting
// for payment. Each holds dishes and kitchen time, so without a limit one
// person could block a whole rush by ordering and never paying.
const MaxUnpaidOrders = 2

// TooManyUnpaidError: the customer already has MaxUnpaidOrders waiting.
type TooManyUnpaidError struct{}

func (e *TooManyUnpaidError) Error() string {
	return "คุณมีออเดอร์ที่รอชำระเงินอยู่แล้ว กรุณาชำระหรือยกเลิกก่อนสั่งใหม่"
}

const (
	MaxLines     = 30
	MaxQty       = 20
	MaxNoteRunes = 200
)

type MenuItem struct {
	ID          int64    `json:"id"`
	Name        string   `json:"name"`
	PriceSatang int64    `json:"price_satang"` // money is always integer satang, never float
	IsAvailable bool     `json:"is_available"`
	PrepLoad    int      `json:"prep_load"` // kitchen load units per portion; 0 for drinks
	DailyLimit  *int     `json:"daily_limit"`
	SoldToday   int      `json:"sold_today"`
	Remaining   *int     `json:"remaining"` // nil = unlimited
	Options     []string `json:"options"`
	SortOrder   int      `json:"sort_order"`
	Deleted     bool     `json:"deleted,omitempty"` // removed by the owner; only the shop sees these
}

type Item struct {
	MenuItemID  int64    `json:"menu_item_id"`
	Name        string   `json:"name"`         // snapshot at order time
	PriceSatang int64    `json:"price_satang"` // snapshot at order time
	Qty         int      `json:"qty"`
	Options     []string `json:"options"`
}

type Order struct {
	ID          string        `json:"id"`
	OrderNo     string        `json:"order_no"`
	LineUserID  string        `json:"-"`
	Status      Status        `json:"status"`
	TotalSatang int64         `json:"total_satang"`
	Note        string        `json:"note"`
	PickupAt    time.Time     `json:"pickup_at"` // start of the pickup slot
	Payment     PaymentMethod `json:"payment_method"`
	PayBy       *time.Time    `json:"pay_by,omitempty"`  // PromptPay orders: expires if unpaid by then
	PaidAt      *time.Time    `json:"paid_at,omitempty"` // when the shop confirmed the money
	SeenAt      *time.Time    `json:"seen_at,omitempty"` // when the shop acknowledged the order; nil = nobody has yet
	PayQR       string        `json:"pay_qr,omitempty"`  // PromptPay QR text; only while waiting for payment
	Items       []Item        `json:"items"`
	CreatedAt   time.Time     `json:"created_at"`
	UpdatedAt   time.Time     `json:"updated_at"`
}

// CartLine is what the client sends. Note there is no price: prices always
// come from the database, never from the client.
type CartLine struct {
	MenuItemID int64    `json:"menu_item_id"`
	Qty        int      `json:"qty"`
	Options    []string `json:"options"`
}

type CreateInput struct {
	LineUserID     string
	IdempotencyKey string
	Note           string
	PickupAt       time.Time
	Payment        PaymentMethod // empty means pay at pickup
	PayWithin      time.Duration // how long a PromptPay order may wait for the transfer
	Lines          []CartLine
	ExpectedTotal  *int64 // satang the customer saw; the order is refused if it differs. nil = not checked
}

// ValidateCart checks the shape of a cart before touching the database.
func ValidateCart(lines []CartLine, note string) error {
	if len(lines) == 0 {
		return &ValidationError{"ตะกร้าว่าง"}
	}
	if len(lines) > MaxLines {
		return &ValidationError{fmt.Sprintf("สั่งได้ไม่เกิน %d รายการต่อออเดอร์", MaxLines)}
	}
	for _, l := range lines {
		if l.Qty < 1 || l.Qty > MaxQty {
			return &ValidationError{fmt.Sprintf("จำนวนต่อรายการต้องอยู่ระหว่าง 1-%d", MaxQty)}
		}
	}
	if utf8.RuneCountInString(note) > MaxNoteRunes {
		return &ValidationError{fmt.Sprintf("หมายเหตุยาวได้ไม่เกิน %d ตัวอักษร", MaxNoteRunes)}
	}
	return nil
}

// NormalizeOptions removes duplicates and checks every chosen option is one
// the dish offers. It never returns nil, because the column is NOT NULL.
func NormalizeOptions(chosen, allowed []string, itemName string) ([]string, error) {
	out := make([]string, 0, len(chosen))
	for _, o := range chosen {
		if !slices.Contains(allowed, o) {
			return nil, &ValidationError{fmt.Sprintf("ตัวเลือก %q ไม่มีใน %s", o, itemName)}
		}
		if !slices.Contains(out, o) {
			out = append(out, o)
		}
	}
	return out, nil
}
