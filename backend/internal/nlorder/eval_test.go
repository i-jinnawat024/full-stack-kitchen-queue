package nlorder

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"slices"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"lineorder/internal/order"
)

// The eval set: Thai chat messages against the seed menu, with the cart each
// should produce AFTER validation (sold-out dishes dropped, quantities capped).
// It measures how well the model reads orders; it is the instrument for
// choosing a model (try ANTHROPIC_MODEL=claude-haiku-5-5) or changing the prompt.
//
//	make eval                 # calls the API: needs ANTHROPIC_API_KEY or `ant auth login`
//
// Without EVAL=1 only TestEvalSetIsConsistent runs (free, offline).

type evalLine struct {
	Item    string   `json:"item"`
	Qty     int      `json:"qty"`
	Options []string `json:"options"`
}

type evalCase struct {
	ID     string `json:"id"`
	Kind   string `json:"kind"`
	Text   string `json:"text"`
	Now    string `json:"now"`
	Expect struct {
		Lines  []evalLine `json:"lines"`
		Pickup string     `json:"pickup"`
	} `json:"expect"`
}

func loadEval(t testing.TB) []evalCase {
	t.Helper()
	f, err := os.Open("testdata/eval.jsonl")
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	var cases []evalCase
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		if strings.TrimSpace(sc.Text()) == "" {
			continue
		}
		var c evalCase
		if err := json.Unmarshal(sc.Bytes(), &c); err != nil {
			t.Fatalf("eval.jsonl: %v in %q", err, sc.Text())
		}
		cases = append(cases, c)
	}
	return cases
}

// canon turns a cart into sorted comparable strings, so order does not matter.
func canon(lines []evalLine) []string {
	var out []string
	for _, l := range lines {
		o := slices.Clone(l.Options)
		sort.Strings(o)
		out = append(out, fmt.Sprintf("%s ×%d [%s]", l.Item, l.Qty, strings.Join(o, ",")))
	}
	sort.Strings(out)
	return out
}

func cartOf(d order.Draft, menu []order.MenuItem) []evalLine {
	name := map[int64]string{}
	for _, m := range menu {
		name[m.ID] = m.Name
	}
	var out []evalLine
	for _, l := range d.Lines {
		out = append(out, evalLine{Item: name[l.MenuItemID], Qty: l.Qty, Options: l.Options})
	}
	return out
}

func rawOf(lines []evalLine, pickup string, menu []order.MenuItem) Raw {
	id := map[string]int64{}
	for _, m := range menu {
		id[m.Name] = m.ID
	}
	r := Raw{PickupTime: pickup}
	for _, l := range lines {
		r.Lines = append(r.Lines, RawLine{MenuItemID: id[l.Item], Qty: l.Qty, Options: l.Options})
	}
	return r
}

// The set itself must be right before it can judge a model: every expected
// dish exists, its options are real, and a perfect model answer survives
// Resolve unchanged. Runs offline on every `go test`.
func TestEvalSetIsConsistent(t *testing.T) {
	menu := testMenu()
	cases := loadEval(t)
	if len(cases) < 30 {
		t.Fatalf("only %d cases; the set should stay broad", len(cases))
	}
	byName := map[string]order.MenuItem{}
	for _, m := range menu {
		byName[m.Name] = m
	}
	seen := map[string]bool{}
	for _, c := range cases {
		if seen[c.ID] {
			t.Errorf("duplicate id %s", c.ID)
		}
		seen[c.ID] = true
		for _, l := range c.Expect.Lines {
			m, ok := byName[l.Item]
			if !ok {
				t.Errorf("%s: %q is not on the menu", c.ID, l.Item)
				continue
			}
			for _, o := range l.Options {
				if !slices.Contains(m.Options, o) {
					t.Errorf("%s: %q has no option %q", c.ID, l.Item, o)
				}
			}
		}
		got := cartOf(Resolve(rawOf(c.Expect.Lines, c.Expect.Pickup, menu), menu).Draft, menu)
		if !slices.Equal(canon(got), canon(c.Expect.Lines)) {
			t.Errorf("%s: the expected cart does not survive validation:\n  want %v\n  got  %v", c.ID, canon(c.Expect.Lines), canon(got))
		}
	}
}

type kindStats struct{ n, exact, pickupOK, pickupN int }

// TestEval calls the real model. It reports, never fails: a score is something
// to watch and compare between models/prompts, not a pass/fail gate.
func TestEval(t *testing.T) {
	if os.Getenv("EVAL") != "1" {
		t.Skip("set EVAL=1 (or run `make eval`) to call the model")
	}
	model := os.Getenv("ANTHROPIC_MODEL")
	if model == "" {
		model = "claude-opus-5-5"
	}
	cl := NewClaude(model)
	var inTok, outTok atomic.Int64
	cl.OnUsage = func(i, o int64) { inTok.Add(i); outTok.Add(o) }

	menu := testMenu()
	cases := loadEval(t)

	type result struct {
		c          evalCase
		got        []string
		pickup     string
		exact      bool
		pickupOK   bool
		err        error
		tp, fp, fn int
	}
	results := make([]result, len(cases))

	var wg sync.WaitGroup
	sem := make(chan struct{}, 4) // gentle on the rate limit
	for i, c := range cases {
		wg.Add(1)
		go func() {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()

			now := time.Date(2026, 12, 14, 0, 0, 0, 0, time.UTC)
			if hm, err := time.Parse("15:04", c.Now); err == nil {
				now = now.Add(time.Duration(hm.Hour())*time.Hour + time.Duration(hm.Minute())*time.Minute)
			}
			ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
			defer cancel()
			raw, err := cl.Extract(ctx, c.Text, menu, now)
			r := result{c: c, err: err}
			if err == nil {
				d := Resolve(raw, menu).Draft
				r.got = canon(cartOf(d, menu))
				r.pickup = d.PickupHint
				want := canon(c.Expect.Lines)
				r.exact = slices.Equal(r.got, want)
				r.pickupOK = r.pickup == c.Expect.Pickup
				for _, g := range r.got {
					if slices.Contains(want, g) {
						r.tp++
					} else {
						r.fp++
					}
				}
				r.fn = len(want) - r.tp
			}
			results[i] = r
		}()
	}
	wg.Wait()

	stats := map[string]*kindStats{}
	var tp, fp, fn, errs, exact int
	for _, r := range results {
		ks := stats[r.c.Kind]
		if ks == nil {
			ks = &kindStats{}
			stats[r.c.Kind] = ks
		}
		ks.n++
		if r.err != nil {
			errs++
			t.Logf("ERROR %-9s %v", r.c.ID, r.err)
			continue
		}
		if r.exact {
			ks.exact++
			exact++
		}
		if r.c.Expect.Pickup != "" {
			ks.pickupN++
			if r.pickupOK {
				ks.pickupOK++
			}
		}
		tp, fp, fn = tp+r.tp, fp+r.fp, fn+r.fn
		if !r.exact || (r.c.Expect.Pickup != "" && !r.pickupOK) {
			t.Logf("MISS  %-9s %q\n        want %v pickup=%q\n        got  %v pickup=%q",
				r.c.ID, r.c.Text, canon(r.c.Expect.Lines), r.c.Expect.Pickup, r.got, r.pickup)
		}
	}

	kinds := make([]string, 0, len(stats))
	for k := range stats {
		kinds = append(kinds, k)
	}
	sort.Strings(kinds)
	var b strings.Builder
	fmt.Fprintf(&b, "\nmodel %s, %d cases\n", model, len(cases))
	fmt.Fprintf(&b, "%-10s %5s %12s %12s\n", "kind", "n", "exact cart", "pickup time")
	for _, k := range kinds {
		s := stats[k]
		pk := "-"
		if s.pickupN > 0 {
			pk = fmt.Sprintf("%d/%d", s.pickupOK, s.pickupN)
		}
		fmt.Fprintf(&b, "%-10s %5d %9d/%-2d %12s\n", k, s.n, s.exact, s.n, pk)
	}
	prec, rec := 1.0, 1.0
	if tp+fp > 0 {
		prec = float64(tp) / float64(tp+fp)
	}
	if tp+fn > 0 {
		rec = float64(tp) / float64(tp+fn)
	}
	fmt.Fprintf(&b, "\nexact cart %d/%d  line precision %.2f  line recall %.2f  api errors %d\n", exact, len(cases), prec, rec, errs)
	fmt.Fprintf(&b, "tokens: %d in, %d out (check your model's price to turn this into a cost per message)\n", inTok.Load(), outTok.Load())
	t.Log(b.String())
}
