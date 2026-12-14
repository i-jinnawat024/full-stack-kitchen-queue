package nlorder

import (
	"slices"
	"strings"
	"testing"

	"lineorder/internal/order"
)

func lines(r Result) []order.CartLine { return r.Draft.Lines }

func TestResolveKeepsValidLines(t *testing.T) {
	r := Resolve(Raw{
		Lines: []RawLine{
			{MenuItemID: 1, Qty: 2, Options: []string{"ไม่เผ็ด"}},
			{MenuItemID: 6, Qty: 1},
		},
		PickupTime: "12:15",
		Note:       "แยกถุง",
	}, testMenu())
	if len(r.Issues) != 0 {
		t.Fatalf("unexpected issues: %v", r.Issues)
	}
	want := []order.CartLine{{MenuItemID: 1, Qty: 2, Options: []string{"ไม่เผ็ด"}}, {MenuItemID: 6, Qty: 1, Options: []string{}}}
	if !slices.EqualFunc(lines(r), want, func(a, b order.CartLine) bool {
		return a.MenuItemID == b.MenuItemID && a.Qty == b.Qty && slices.Equal(a.Options, b.Options)
	}) {
		t.Fatalf("lines = %+v, want %+v", lines(r), want)
	}
	if r.Draft.PickupHint != "12:15" || r.Draft.Note != "แยกถุง" {
		t.Fatalf("pickup=%q note=%q", r.Draft.PickupHint, r.Draft.Note)
	}
}

// Everything the model says is untrusted. Each case is something a confused or
// manipulated model could return; none of it may reach the cart.
func TestResolveRejectsWhatDoesNotCheckOut(t *testing.T) {
	cases := []struct {
		name      string
		raw       Raw
		wantLines int
		wantIssue string // substring of an expected issue
	}{
		{"id not on the menu", Raw{Lines: []RawLine{{MenuItemID: 999, Qty: 1}}}, 0, "ไม่อยู่ในเมนู"},
		{"negative id", Raw{Lines: []RawLine{{MenuItemID: -1, Qty: 1}}}, 0, "ไม่อยู่ในเมนู"},
		{"zero quantity", Raw{Lines: []RawLine{{MenuItemID: 1, Qty: 0}}}, 0, "จำนวน"},
		{"negative quantity", Raw{Lines: []RawLine{{MenuItemID: 1, Qty: -3}}}, 0, "จำนวน"},
		{"absurd quantity", Raw{Lines: []RawLine{{MenuItemID: 1, Qty: 9999}}}, 0, "ไม่เกิน"},
		{"sold out dish", Raw{Lines: []RawLine{{MenuItemID: 4, Qty: 1}}}, 0, "หมดแล้ว"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			r := Resolve(c.raw, testMenu())
			if len(r.Draft.Lines) != c.wantLines {
				t.Fatalf("lines = %+v, want %d", r.Draft.Lines, c.wantLines)
			}
			if !strings.Contains(strings.Join(r.Issues, "|"), c.wantIssue) {
				t.Fatalf("issues %v should mention %q", r.Issues, c.wantIssue)
			}
		})
	}
}

func TestResolveDropsUnknownOptionsButKeepsTheDish(t *testing.T) {
	r := Resolve(Raw{Lines: []RawLine{{MenuItemID: 1, Qty: 1, Options: []string{"เผ็ดน้อย", "ฟรีทุกอย่าง", "เผ็ดน้อย"}}}}, testMenu())
	if len(r.Draft.Lines) != 1 || !slices.Equal(r.Draft.Lines[0].Options, []string{"เผ็ดน้อย"}) {
		t.Fatalf("options should be deduplicated and filtered, got %+v", r.Draft.Lines)
	}
	if len(r.Issues) != 1 || !strings.Contains(r.Issues[0], "ฟรีทุกอย่าง") {
		t.Fatalf("the dropped option should be reported, got %v", r.Issues)
	}
}

func TestResolveMergesRepeatedDishes(t *testing.T) {
	r := Resolve(Raw{Lines: []RawLine{
		{MenuItemID: 2, Qty: 1},
		{MenuItemID: 2, Qty: 2},
		{MenuItemID: 2, Qty: 1, Options: []string{"เพิ่มมะนาว"}}, // different option set: a separate line
	}}, testMenu())
	if len(r.Draft.Lines) != 2 || r.Draft.Lines[0].Qty != 3 || r.Draft.Lines[1].Qty != 1 {
		t.Fatalf("lines = %+v", r.Draft.Lines)
	}
	big := Resolve(Raw{Lines: []RawLine{{MenuItemID: 2, Qty: 15}, {MenuItemID: 2, Qty: 15}}}, testMenu())
	if big.Draft.Lines[0].Qty != order.MaxQty {
		t.Fatalf("merged quantity must stay within %d, got %d", order.MaxQty, big.Draft.Lines[0].Qty)
	}
}

func TestResolveNormalisesPickupTime(t *testing.T) {
	for in, want := range map[string]string{"12:15": "12:15", " 9:05 ": "09:05", "00:00": "00:00", "23:59": "23:59",
		"24:00": "", "12:60": "", "noon": "", "12.15": "", "": "", "12:15:00": ""} {
		if got := Resolve(Raw{PickupTime: in}, testMenu()).Draft.PickupHint; got != want {
			t.Errorf("pickup %q -> %q, want %q", in, got, want)
		}
	}
}

func TestResolveCleansFreeText(t *testing.T) {
	long := strings.Repeat("ก", 500)
	r := Resolve(Raw{Note: "แยกถุง\n\n  ด้วย\tนะ\x00" + long, Unclear: "\x1b[31mไม่แน่ใจ\r\nว่า..."}, testMenu())
	if strings.ContainsAny(r.Draft.Note, "\n\r\t\x00") || len([]rune(r.Draft.Note)) > order.MaxNoteRunes {
		t.Fatalf("note not cleaned: %q (%d runes)", r.Draft.Note, len([]rune(r.Draft.Note)))
	}
	if len(r.Issues) != 1 || strings.ContainsAny(r.Issues[0], "\n\r\x1b") {
		t.Fatalf("unclear text not cleaned: %q", r.Issues)
	}
}

func TestResolveCapsNumberOfLines(t *testing.T) {
	// A menu with more distinct dishes than a cart may hold, so the cap is reached.
	var menu []order.MenuItem
	var raw Raw
	for i := range order.MaxLines + 5 {
		menu = append(menu, order.MenuItem{ID: int64(i + 1), Name: "เมนู", PriceSatang: 1000, IsAvailable: true})
		raw.Lines = append(raw.Lines, RawLine{MenuItemID: int64(i + 1), Qty: 1})
	}
	r := Resolve(raw, menu)
	if len(r.Draft.Lines) != order.MaxLines {
		t.Fatalf("got %d lines, want exactly the cap of %d", len(r.Draft.Lines), order.MaxLines)
	}
	if len(r.Issues) == 0 {
		t.Fatal("hitting the cap should be reported to the customer")
	}
}
