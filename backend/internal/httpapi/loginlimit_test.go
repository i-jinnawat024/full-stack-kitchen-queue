package httpapi

import (
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestFailLimiterBudgetPerAddress(t *testing.T) {
	f := newFailLimiter()
	now := time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC)
	f.now = func() time.Time { return now }

	for i := 0; i < failBurst; i++ {
		if _, ok := f.reserve("1.1.1.1"); !ok {
			t.Fatalf("guess %d refused, burst is %d", i+1, failBurst)
		}
	}
	if _, ok := f.reserve("1.1.1.1"); ok {
		t.Fatal("guess beyond the burst allowed")
	}
	// Another address is unaffected: an attacker cannot lock the owner out.
	if _, ok := f.reserve("2.2.2.2"); !ok {
		t.Fatal("a different address was throttled by someone else's guesses")
	}
	// One more guess becomes available after failEvery, not before.
	now = now.Add(failEvery - time.Second)
	if _, ok := f.reserve("1.1.1.1"); ok {
		t.Fatal("budget refilled too early")
	}
	now = now.Add(time.Second)
	if _, ok := f.reserve("1.1.1.1"); !ok {
		t.Fatal("budget did not refill after failEvery")
	}
}

func TestFailLimiterRefundDoesNotChargeSuccess(t *testing.T) {
	f := newFailLimiter()
	for i := 0; i < 50; i++ {
		refund, ok := f.reserve("1.1.1.1")
		if !ok {
			t.Fatalf("successful login %d was throttled", i+1)
		}
		refund()
	}
}

func TestFailLimiterMemoryIsBounded(t *testing.T) {
	f := newFailLimiter()
	for i := 0; i < maxTrackedIPs*3; i++ {
		f.reserve("10.0." + strconv.Itoa(i/256) + "." + strconv.Itoa(i%256))
	}
	if len(f.m) > maxTrackedIPs {
		t.Fatalf("tracking %d addresses, cap is %d", len(f.m), maxTrackedIPs)
	}
}

func TestClientIPUsesLastForwardedEntry(t *testing.T) {
	r := httptest.NewRequest("POST", "/", nil)
	r.RemoteAddr = "172.18.0.5:41234"
	if got := clientIP(r); got != "172.18.0.5" {
		t.Fatalf("no header: got %q", got)
	}
	// A client can put anything first; the proxy appends the real address last.
	r.Header.Set("X-Forwarded-For", "6.6.6.6, 203.0.113.9")
	if got := clientIP(r); got != "203.0.113.9" {
		t.Fatalf("forged first entry was trusted: got %q", got)
	}
}

func TestClientIPNormalisesAddresses(t *testing.T) {
	cases := []struct {
		name, xff, remote, want string
	}{
		{"ipv4 from proxy header", "203.0.113.9", "172.18.0.5:1", "203.0.113.9"},
		{"ipv4 spaces around entry", "6.6.6.6,  203.0.113.9 ", "172.18.0.5:1", "203.0.113.9"},
		{"ipv6 counted per /64", "2001:db8:1:2:aaaa:bbbb:cccc:dddd", "172.18.0.5:1", "2001:db8:1:2::/64"},
		{"another address in the same /64", "2001:db8:1:2:1111:2222:3333:4444", "172.18.0.5:1", "2001:db8:1:2::/64"},
		{"a different /64 is a different key", "2001:db8:1:3::1", "172.18.0.5:1", "2001:db8:1:3::/64"},
		{"ipv4-mapped counts as ipv4", "::ffff:203.0.113.9", "172.18.0.5:1", "203.0.113.9"},
		{"zone is dropped", "fe80::1%eth0", "172.18.0.5:1", "fe80::/64"},
		{"garbage header falls back to the connection", "not-an-ip", "172.18.0.5:41234", "172.18.0.5"},
		{"empty last entry falls back to the connection", "203.0.113.9,", "172.18.0.5:41234", "172.18.0.5"},
		{"no header, ipv6 connection", "", "[2001:db8:1:2::9]:5000", "2001:db8:1:2::/64"},
		{"no header, unparsable connection", "", "weird", "weird"},
	}
	for _, c := range cases {
		r := httptest.NewRequest("POST", "/", nil)
		r.RemoteAddr = c.remote
		if c.xff != "" {
			r.Header.Set("X-Forwarded-For", c.xff)
		}
		if got := clientIP(r); got != c.want {
			t.Errorf("%s: clientIP = %q, want %q", c.name, got, c.want)
		}
	}
}

func TestShopLoginSharesBudgetAcrossAnIPv6Prefix(t *testing.T) {
	a := &api{
		Deps:       Deps{ShopPIN: "correct-pin-9", SessionSecret: []byte("0123456789abcdef0123456789abcdef")},
		loginFails: newFailLimiter(),
	}
	// Five wrong guesses, each from a different address inside one /64...
	for i := 0; i < failBurst; i++ {
		w := httptest.NewRecorder()
		a.shopLogin(w, loginReq("2001:db8:1:2::"+strconv.Itoa(i+1), "wrong"+strconv.Itoa(i)))
		if w.Code != http.StatusUnauthorized {
			t.Fatalf("guess %d: got %d, want 401", i+1, w.Code)
		}
	}
	// ...use up the budget of the whole /64, whichever address comes next.
	w := httptest.NewRecorder()
	a.shopLogin(w, loginReq("2001:db8:1:2:ffff::1", "wrong-again"))
	if w.Code != http.StatusTooManyRequests {
		t.Fatalf("switching address inside the /64 reset the budget: got %d, want 429", w.Code)
	}
}

func loginReq(ip, pin string) *http.Request {
	r := httptest.NewRequest("POST", "/api/shop/login", strings.NewReader(`{"pin":"`+pin+`"}`))
	r.Header.Set("Content-Type", "application/json")
	r.Header.Set("X-Forwarded-For", ip)
	return r
}

func TestShopLoginThrottlesOnlyWrongGuessesPerAddress(t *testing.T) {
	a := &api{
		Deps:       Deps{ShopPIN: "correct-pin-9", SessionSecret: []byte("0123456789abcdef0123456789abcdef")},
		loginFails: newFailLimiter(),
	}
	do := func(ip, pin string) int {
		w := httptest.NewRecorder()
		a.shopLogin(w, loginReq(ip, pin))
		return w.Code
	}

	// The attacker burns their budget...
	for i := 0; i < failBurst; i++ {
		if c := do("203.0.113.1", "guess"+strconv.Itoa(i)); c != http.StatusUnauthorized {
			t.Fatalf("wrong guess %d: got %d, want 401", i+1, c)
		}
	}
	if c := do("203.0.113.1", "another"); c != http.StatusTooManyRequests {
		t.Fatalf("guess past the budget: got %d, want 429", c)
	}
	// ...while the owner, from another address, still logs in.
	if c := do("198.51.100.7", "correct-pin-9"); c != http.StatusNoContent {
		t.Fatalf("owner locked out by an attacker: got %d, want 204", c)
	}
	// Varying the forged first X-Forwarded-For entry does not reset the budget.
	if c := do("1.2.3.4, 203.0.113.1", "yet-another"); c != http.StatusTooManyRequests {
		t.Fatalf("forged X-Forwarded-For evaded the limit: got %d, want 429", c)
	}
	// Right PIN many times from one address is never throttled.
	for i := 0; i < 30; i++ {
		if c := do("198.51.100.7", "correct-pin-9"); c != http.StatusNoContent {
			t.Fatalf("successful login %d throttled: got %d", i+1, c)
		}
	}
}
