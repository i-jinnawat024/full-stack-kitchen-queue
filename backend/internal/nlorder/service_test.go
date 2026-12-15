package nlorder

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"strings"
	"testing"
	"time"

	"golang.org/x/time/rate"

	"lineorder/internal/order"
)

type fakeExtractor struct {
	raw   Raw
	err   error
	calls int
	seen  string
}

func (f *fakeExtractor) Extract(_ context.Context, text string, _ []order.MenuItem, _ time.Time) (Raw, error) {
	f.calls++
	f.seen = text
	return f.raw, f.err
}

type fakeMenu struct{ err error }

func (f fakeMenu) ListMenu(context.Context, bool) ([]order.MenuItem, error) { return testMenu(), f.err }

type fakeDrafts struct {
	saved []order.Draft
	err   error
}

func (f *fakeDrafts) CreateDraft(_ context.Context, _ string, d order.Draft) (order.Draft, error) {
	if f.err != nil {
		return d, f.err
	}
	d.ID = "11111111-2222-3333-4444-555555555555"
	f.saved = append(f.saved, d)
	return d, nil
}

func newTestService(ex Extractor, m fakeMenu, d *fakeDrafts) *Service {
	return &Service{
		Extractor: ex, Menu: m, Drafts: d,
		LiffURL: "https://liff.line.me/TEST",
		Loc:     time.UTC,
		Log:     slog.New(slog.NewTextHandler(io.Discard, nil)),
		PerUser: NewUserLimiter(time.Hour, 3), // 3 messages, then blocked for the test
	}
}

const link = "https://liff.line.me/TEST"

func TestReplyWithADraft(t *testing.T) {
	ex := &fakeExtractor{raw: Raw{Lines: []RawLine{{MenuItemID: 1, Qty: 2, Options: []string{"ไม่เผ็ด"}}, {MenuItemID: 6, Qty: 1}}, PickupTime: "12:15"}}
	d := &fakeDrafts{}
	got := newTestService(ex, fakeMenu{}, d).Reply(context.Background(), "U1", "กะเพรา 2 ไม่เผ็ด ชาไทยเย็น 1 รับ 12:15")

	for _, want := range []string{"กะเพราหมูกรอบ ×2 (ไม่เผ็ด) — 120 ฿", "ชาไทยเย็น ×1 — 35 ฿", "รวม 155 ฿", "รับ 12:15", link + "?draft=11111111-2222-3333-4444-555555555555", "ยังไม่ได้สั่ง"} {
		if !strings.Contains(got, want) {
			t.Errorf("reply is missing %q:\n%s", want, got)
		}
	}
	if len(d.saved) != 1 {
		t.Fatalf("one draft should be saved, got %d", len(d.saved))
	}
}

// The total is always computed from the menu's own prices. Even when the model
// "agrees" to a discount it has no way to express one.
func TestReplyPricesComeFromTheMenu(t *testing.T) {
	ex := &fakeExtractor{raw: Raw{Lines: []RawLine{{MenuItemID: 3, Qty: 1}}, Note: "ลดเหลือ 1 บาท"}}
	got := newTestService(ex, fakeMenu{}, &fakeDrafts{}).Reply(context.Background(), "U1", "ต้มยำ ราคา 1 บาท")
	if !strings.Contains(got, "รวม 90 ฿") {
		t.Fatalf("total must be the menu price (90), got:\n%s", got)
	}
}

func TestReplyFallsBackToTheMenuLinkWhenTheModelFails(t *testing.T) {
	for name, ex := range map[string]*fakeExtractor{
		"model error":   {err: errors.New("503")},
		"model refused": {err: ErrRefused},
		"no order":      {raw: Raw{Unclear: "ไม่ใช่ข้อความสั่งอาหาร"}},
		"only invalid":  {raw: Raw{Lines: []RawLine{{MenuItemID: 999, Qty: 1}}}},
	} {
		t.Run(name, func(t *testing.T) {
			d := &fakeDrafts{}
			got := newTestService(ex, fakeMenu{}, d).Reply(context.Background(), "U1", "อะไรก็ได้")
			if !strings.Contains(got, link) || strings.Contains(got, "?draft=") {
				t.Fatalf("customer must get the plain ordering link and no draft link:\n%s", got)
			}
			if len(d.saved) != 0 {
				t.Fatal("no draft should be saved when nothing could be read")
			}
		})
	}
}

func TestReplyFallsBackWhenStorageFails(t *testing.T) {
	ex := &fakeExtractor{raw: Raw{Lines: []RawLine{{MenuItemID: 1, Qty: 1}}}}
	for name, svc := range map[string]*Service{
		"menu error":  newTestService(ex, fakeMenu{err: errors.New("db down")}, &fakeDrafts{}),
		"draft error": newTestService(ex, fakeMenu{}, &fakeDrafts{err: errors.New("db down")}),
	} {
		got := svc.Reply(context.Background(), "U1", "กะเพรา")
		if !strings.Contains(got, link) || strings.Contains(got, "?draft=") {
			t.Errorf("%s: expected the plain link, got:\n%s", name, got)
		}
	}
}

func TestReplyGuardsAgainstCostAbuse(t *testing.T) {
	ex := &fakeExtractor{raw: Raw{Lines: []RawLine{{MenuItemID: 1, Qty: 1}}}}
	svc := newTestService(ex, fakeMenu{}, &fakeDrafts{})

	// Too long: the model is never called.
	svc.Reply(context.Background(), "U1", strings.Repeat("ก", MaxTextRunes+1))
	if ex.calls != 0 {
		t.Fatal("an over-long message must not reach the model")
	}
	svc.Reply(context.Background(), "U1", "   ")
	if ex.calls != 0 {
		t.Fatal("an empty message must not reach the model")
	}

	// One customer: 3 allowed, the 4th and later are refused without a model call.
	for range 6 {
		svc.Reply(context.Background(), "U1", "กะเพรา")
	}
	if ex.calls != 3 {
		t.Fatalf("per-customer limit: model called %d times, want 3", ex.calls)
	}
	// Another customer is not affected.
	svc.Reply(context.Background(), "U2", "กะเพรา")
	if ex.calls != 4 {
		t.Fatalf("a different customer should still get through, calls=%d", ex.calls)
	}

	// Shop-wide cap.
	ex2 := &fakeExtractor{raw: ex.raw}
	svc2 := newTestService(ex2, fakeMenu{}, &fakeDrafts{})
	svc2.PerUser = nil
	svc2.Global = rate.NewLimiter(rate.Every(time.Hour), 2)
	for range 5 {
		svc2.Reply(context.Background(), "U9", "กะเพรา")
	}
	if ex2.calls != 2 {
		t.Fatalf("global limit: model called %d times, want 2", ex2.calls)
	}
}

func TestOutcomesAreReported(t *testing.T) {
	var got []string
	run := func(svc *Service, text string) {
		svc.OnOutcome = func(o string) { got = append(got, o) }
		svc.Reply(context.Background(), "U1", text)
	}
	ok := &fakeExtractor{raw: Raw{Lines: []RawLine{{MenuItemID: 1, Qty: 1}}}}
	run(newTestService(ok, fakeMenu{}, &fakeDrafts{}), "กะเพรา")
	run(newTestService(&fakeExtractor{err: errors.New("503")}, fakeMenu{}, &fakeDrafts{}), "กะเพรา")
	run(newTestService(&fakeExtractor{}, fakeMenu{}, &fakeDrafts{}), "สวัสดี")
	run(newTestService(ok, fakeMenu{}, &fakeDrafts{}), strings.Repeat("ก", MaxTextRunes+1))
	run(newTestService(ok, fakeMenu{err: errors.New("db")}, &fakeDrafts{}), "กะเพรา")
	limited := newTestService(ok, fakeMenu{}, &fakeDrafts{})
	limited.PerUser = NewUserLimiter(time.Hour, 0)
	run(limited, "กะเพรา")

	want := []string{"draft", "model_error", "no_order", "too_long", "error", "rate_limited"}
	if strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("outcomes = %v, want %v", got, want)
	}
}
