package nlorder

import (
	"context"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"golang.org/x/time/rate"

	"lineorder/internal/order"
)

// MaxTextRunes caps how much of a message is sent to the model. An order is a
// sentence or two; a long message is either not an order or an attempt to
// burn tokens.
const MaxTextRunes = 300

type MenuSource interface {
	ListMenu(ctx context.Context, onlyAvailable bool) ([]order.MenuItem, error)
}

type DraftStore interface {
	CreateDraft(ctx context.Context, userID string, d order.Draft) (order.Draft, error)
}

// Service answers a chat message with the text to send back. It never fails:
// whatever goes wrong (model down, rate limit, nonsense) the customer still
// gets a working link to the normal menu, so ordering by chat can only ever
// make things better than the plain link.
type Service struct {
	Extractor Extractor
	Menu      MenuSource
	Drafts    DraftStore
	LiffURL   string
	Loc       *time.Location
	Log       *slog.Logger
	Now       func() time.Time // nil means time.Now; tests set it

	// Cost control: each model call costs money, and anyone who adds the shop
	// as a friend can chat with it.
	PerUser *UserLimiter
	Global  *rate.Limiter

	// OnOutcome, if set, is told how each message ended (see reply).
	OnOutcome func(outcome string)
}

func (s *Service) now() time.Time {
	if s.Now != nil {
		return s.Now().In(s.Loc)
	}
	return time.Now().In(s.Loc)
}

func (s *Service) fallback(lead string) string {
	return lead + "\nสั่งอาหารที่นี่ได้เลยครับ 👉 " + s.LiffURL
}

// Reply is called for each text message a customer sends.
func (s *Service) Reply(ctx context.Context, userID, text string) string {
	reply, outcome := s.reply(ctx, userID, text)
	if s.OnOutcome != nil {
		s.OnOutcome(outcome)
	}
	return reply
}

// reply returns the text to send and how it ended: draft, no_order, empty,
// too_long, rate_limited, model_error or error. The outcome feeds a metric,
// so a model outage or a flood of rate-limited chats is visible, not silent.
func (s *Service) reply(ctx context.Context, userID, text string) (string, string) {
	text = strings.TrimSpace(text)
	switch {
	case text == "":
		return s.fallback("สั่งอาหารได้เลยครับ"), "empty"
	case utf8.RuneCountInString(text) > MaxTextRunes:
		return s.fallback("ข้อความยาวเกินไปครับ ลองพิมพ์สั้นๆ เช่น \"กะเพราหมูกรอบ 2 ชาไทยเย็น 1 รับ 12:15\" หรือเลือกจากเมนู"), "too_long"
	case !s.PerUser.Allow(userID):
		return s.fallback("ส่งข้อความถี่เกินไปครับ รอสักครู่แล้วลองใหม่ หรือเลือกจากเมนู"), "rate_limited"
	case s.Global != nil && !s.Global.Allow():
		return s.fallback("ตอนนี้มีคนสั่งเยอะมากครับ ขออภัย เลือกจากเมนูได้เลย"), "rate_limited"
	}

	menu, err := s.Menu.ListMenu(ctx, true)
	if err != nil {
		s.Log.Error("chat order: load menu", "err", err)
		return s.fallback("ขออภัย ระบบขัดข้องชั่วคราวครับ"), "error"
	}

	raw, err := s.Extractor.Extract(ctx, text, menu, s.now())
	if err != nil {
		// Nothing about the customer's text goes into the log, only the error.
		s.Log.Warn("chat order: model failed", "err", err)
		return s.fallback("ขออภัย อ่านข้อความนี้ไม่ได้ในตอนนี้ครับ"), "model_error"
	}

	res := Resolve(raw, menu)
	if len(res.Draft.Lines) == 0 {
		lead := "ยังอ่านออเดอร์จากข้อความนี้ไม่ได้ครับ"
		if len(res.Issues) > 0 {
			lead += "\n⚠️ " + strings.Join(res.Issues, "\n⚠️ ")
		}
		return s.fallback(lead), "no_order"
	}

	d, err := s.Drafts.CreateDraft(ctx, userID, res.Draft)
	if err != nil {
		s.Log.Error("chat order: save draft", "err", err)
		return s.fallback("ขออภัย ระบบขัดข้องชั่วคราวครับ"), "error"
	}
	return FormatReply(d, res.Issues, menu, s.LiffURL+"?draft="+d.ID), "draft"
}

// FormatReply is the summary the customer sees before opening the link.
func FormatReply(d order.Draft, issues []string, menu []order.MenuItem, link string) string {
	byID := make(map[int64]order.MenuItem, len(menu))
	for _, m := range menu {
		byID[m.ID] = m
	}
	var b strings.Builder
	b.WriteString("อ่านออเดอร์ได้ดังนี้ครับ 👇\n")
	var total int64
	for _, l := range d.Lines {
		m := byID[l.MenuItemID]
		sum := m.PriceSatang * int64(l.Qty)
		total += sum
		fmt.Fprintf(&b, "• %s ×%d", m.Name, l.Qty)
		if len(l.Options) > 0 {
			fmt.Fprintf(&b, " (%s)", strings.Join(l.Options, ", "))
		}
		fmt.Fprintf(&b, " — %s ฿\n", baht(sum))
	}
	fmt.Fprintf(&b, "รวม %s ฿\n", baht(total))
	if d.PickupHint != "" {
		fmt.Fprintf(&b, "🕒 รับ %s น. (ถ้าช่วงนี้ยังว่าง)\n", d.PickupHint)
	}
	if d.Note != "" {
		fmt.Fprintf(&b, "📝 %s\n", d.Note)
	}
	for _, is := range issues {
		fmt.Fprintf(&b, "⚠️ %s\n", is)
	}
	b.WriteString("\nยังไม่ได้สั่งนะครับ ตรวจสอบและกดยืนยันที่นี่ 👉 " + link)
	return b.String()
}

func baht(satang int64) string {
	if satang%100 == 0 {
		return fmt.Sprintf("%d", satang/100)
	}
	return fmt.Sprintf("%d.%02d", satang/100, satang%100)
}

// UserLimiter gives every customer their own small allowance of model calls.
type UserLimiter struct {
	every time.Duration
	burst int

	mu      sync.Mutex
	entries map[string]*limiterEntry
}

type limiterEntry struct {
	l    *rate.Limiter
	last time.Time
}

// NewUserLimiter allows `burst` messages at once, then one per `every`.
func NewUserLimiter(every time.Duration, burst int) *UserLimiter {
	return &UserLimiter{every: every, burst: burst, entries: map[string]*limiterEntry{}}
}

// Allow is safe for concurrent use. A nil limiter allows everything.
func (u *UserLimiter) Allow(userID string) bool {
	if u == nil {
		return true
	}
	u.mu.Lock()
	defer u.mu.Unlock()
	now := time.Now()
	e := u.entries[userID]
	if e == nil {
		if len(u.entries) >= 5000 { // bound memory: forget people who have not chatted for a while
			for k, v := range u.entries {
				if now.Sub(v.last) > 10*time.Minute {
					delete(u.entries, k)
				}
			}
		}
		e = &limiterEntry{l: rate.NewLimiter(rate.Every(u.every), u.burst)}
		u.entries[userID] = e
	}
	e.last = now
	return e.l.Allow()
}
