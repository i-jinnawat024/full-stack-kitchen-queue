package order

import (
	"fmt"
	"slices"
	"strings"
	"unicode/utf8"
)

const (
	MaxDishNameRunes = 60
	MaxDishPrice     = 10_000_00 // satang; a guard against a slipped finger
	MaxDailyLimit    = 9999
	MaxPrepLoad      = 10
	MaxOptions       = 12
	MaxOptionRunes   = 40
)

// MenuInput is what the owner fills in for a dish.
type MenuInput struct {
	Name        string   `json:"name"`
	PriceSatang int64    `json:"price_satang"`
	Options     []string `json:"options"`
	DailyLimit  *int     `json:"daily_limit"` // nil = unlimited
	PrepLoad    int      `json:"prep_load"`
}

// Normalize trims the text, drops empty and repeated options, and checks the
// limits. Options is never nil in the result, because the column is NOT NULL.
func (in MenuInput) Normalize() (MenuInput, error) {
	in.Name = strings.Join(strings.Fields(in.Name), " ")
	if in.Name == "" {
		return in, &ValidationError{"กรุณาใส่ชื่อเมนู"}
	}
	if utf8.RuneCountInString(in.Name) > MaxDishNameRunes {
		return in, &ValidationError{fmt.Sprintf("ชื่อเมนูยาวได้ไม่เกิน %d ตัวอักษร", MaxDishNameRunes)}
	}
	if in.PriceSatang <= 0 || in.PriceSatang > MaxDishPrice {
		return in, &ValidationError{fmt.Sprintf("ราคาต้องมากกว่า 0 และไม่เกิน %d บาท", MaxDishPrice/100)}
	}
	if in.DailyLimit != nil && (*in.DailyLimit < 1 || *in.DailyLimit > MaxDailyLimit) {
		return in, &ValidationError{fmt.Sprintf("จำนวนต่อวันต้องอยู่ระหว่าง 1-%d", MaxDailyLimit)}
	}
	if in.PrepLoad < 0 || in.PrepLoad > MaxPrepLoad {
		return in, &ValidationError{fmt.Sprintf("ภาระครัวต้องอยู่ระหว่าง 0-%d", MaxPrepLoad)}
	}
	opts := make([]string, 0, len(in.Options))
	for _, o := range in.Options {
		o = strings.Join(strings.Fields(o), " ")
		if o == "" || slices.Contains(opts, o) {
			continue
		}
		if utf8.RuneCountInString(o) > MaxOptionRunes {
			return in, &ValidationError{fmt.Sprintf("ตัวเลือกยาวได้ไม่เกิน %d ตัวอักษร", MaxOptionRunes)}
		}
		opts = append(opts, o)
	}
	if len(opts) > MaxOptions {
		return in, &ValidationError{fmt.Sprintf("ใส่ตัวเลือกได้ไม่เกิน %d อย่าง", MaxOptions)}
	}
	in.Options = opts
	return in, nil
}
