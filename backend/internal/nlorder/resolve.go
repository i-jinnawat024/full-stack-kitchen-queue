// Package nlorder turns a customer's free-text chat message into a draft cart.
//
// The language model only reads and suggests. Everything it returns goes
// through Resolve, which keeps what matches the real menu and drops the rest,
// and the customer still reviews and confirms the cart in the ordering page.
// So a wrong, hostile or hallucinated answer can at worst produce a cart the
// customer sees and rejects; it can never create an order or change a price.
package nlorder

import (
	"fmt"
	"regexp"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"

	"lineorder/internal/order"
)

// Raw is what the model returns. It is untrusted input.
type Raw struct {
	Lines      []RawLine `json:"lines"`
	PickupTime string    `json:"pickup_time"`
	Note       string    `json:"note"`
	Unclear    string    `json:"unclear"`
}

type RawLine struct {
	MenuItemID int64    `json:"menu_item_id"`
	Qty        int      `json:"qty"`
	Options    []string `json:"options"`
}

// Result is a validated draft plus the things that could not be used, in
// Thai, ready to show to the customer.
type Result struct {
	Draft  order.Draft
	Issues []string
}

var hhmm = regexp.MustCompile(`^([01]?\d|2[0-3]):([0-5]\d)$`)

const maxUnclearRunes = 200

// Resolve checks the model's answer against the menu. It never trusts an id,
// quantity, option or time: anything that does not check out is dropped and
// explained in Issues instead of being guessed.
func Resolve(raw Raw, menu []order.MenuItem) Result {
	byID := make(map[int64]order.MenuItem, len(menu))
	for _, m := range menu {
		byID[m.ID] = m
	}

	var res Result
	issue := func(format string, a ...any) { res.Issues = append(res.Issues, fmt.Sprintf(format, a...)) }

	index := map[string]int{} // merge key -> position in res.Draft.Lines
	for _, l := range raw.Lines {
		m, ok := byID[l.MenuItemID]
		switch {
		case !ok:
			issue("มีบางรายการที่ไม่อยู่ในเมนู จึงไม่ได้ใส่ไว้ให้")
			continue
		case !m.IsAvailable || (m.Remaining != nil && *m.Remaining <= 0):
			issue("%s หมดแล้ววันนี้", m.Name)
			continue
		case l.Qty < 1:
			issue("จำนวนของ %s ไม่ถูกต้อง", m.Name)
			continue
		case l.Qty > order.MaxQty:
			issue("%s สั่งได้ไม่เกิน %d ต่อรายการ จึงไม่ได้ใส่ไว้ให้", m.Name, order.MaxQty)
			continue
		}

		opts := make([]string, 0, len(l.Options))
		for _, o := range l.Options {
			switch {
			case !slices.Contains(m.Options, o):
				issue("%s ไม่มีตัวเลือก \"%s\"", m.Name, clip(o, 30))
			case !slices.Contains(opts, o):
				opts = append(opts, o)
			}
		}
		slices.Sort(opts)

		key := fmt.Sprintf("%d|%s", m.ID, strings.Join(opts, ","))
		if i, seen := index[key]; seen {
			// "ข้าวผัด 1 จาน ... ข้าวผัดอีกจาน": the model may list one dish twice.
			line := &res.Draft.Lines[i]
			line.Qty = min(line.Qty+l.Qty, order.MaxQty)
			continue
		}
		if len(res.Draft.Lines) >= order.MaxLines {
			issue("รายการเยอะเกินไป ใส่ให้ได้ไม่เกิน %d รายการ", order.MaxLines)
			break
		}
		index[key] = len(res.Draft.Lines)
		res.Draft.Lines = append(res.Draft.Lines, order.CartLine{MenuItemID: m.ID, Qty: l.Qty, Options: opts})
	}

	if t := strings.TrimSpace(raw.PickupTime); hhmm.MatchString(t) {
		var h, mi int
		fmt.Sscanf(t, "%d:%d", &h, &mi)
		res.Draft.PickupHint = fmt.Sprintf("%02d:%02d", h, mi)
	}

	res.Draft.Note = clip(cleanText(raw.Note), order.MaxNoteRunes)
	if u := clip(cleanText(raw.Unclear), maxUnclearRunes); u != "" {
		res.Issues = append(res.Issues, u)
	}
	return res
}

// cleanText drops control characters and collapses whitespace, so model output
// cannot smuggle line breaks or markup tricks into a LINE message or a note.
func cleanText(s string) string {
	s = strings.Map(func(r rune) rune {
		if unicode.IsControl(r) {
			return ' '
		}
		return r
	}, s)
	return strings.Join(strings.Fields(s), " ")
}

// clip cuts to at most n runes without splitting a Thai character sequence's
// bytes in half.
func clip(s string, n int) string {
	if utf8.RuneCountInString(s) <= n {
		return s
	}
	return string([]rune(s)[:n])
}
