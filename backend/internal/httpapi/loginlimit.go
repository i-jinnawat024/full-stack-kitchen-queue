package httpapi

import (
	"net"
	"net/http"
	"strings"
	"sync"
	"time"

	"golang.org/x/time/rate"
)

// Wrong-PIN budget per client address: a burst of failBurst guesses, then one
// more every failEvery. A successful login costs nothing, so an attacker who
// burns their own budget never locks the owner out (the owner comes from a
// different address). With an 8+ character PIN that is years of guessing per
// address, not hours.
const (
	failBurst = 5
	failEvery = 12 * time.Second
	// The table is swept when it grows past this many addresses, so a flood
	// of fake addresses cannot grow memory without bound.
	maxTrackedIPs = 10000
	idleAfter     = 10 * time.Minute
)

type ipEntry struct {
	lim  *rate.Limiter
	seen time.Time
}

// failLimiter hands out a wrong-guess budget per client address.
type failLimiter struct {
	mu  sync.Mutex
	m   map[string]*ipEntry
	now func() time.Time
}

func newFailLimiter() *failLimiter {
	return &failLimiter{m: map[string]*ipEntry{}, now: time.Now}
}

// reserve takes one guess from ip's budget before the PIN is checked, so many
// parallel requests cannot all slip through a "check then spend" gap. The
// returned func gives the guess back; call it when the PIN was right. ok is
// false when the budget is spent.
func (f *failLimiter) reserve(ip string) (refund func(), ok bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	now := f.now()
	e := f.m[ip]
	if e == nil {
		if len(f.m) >= maxTrackedIPs {
			f.sweep(now)
		}
		e = &ipEntry{lim: rate.NewLimiter(rate.Every(failEvery), failBurst)}
		f.m[ip] = e
	}
	e.seen = now
	r := e.lim.ReserveN(now, 1)
	if !r.OK() || r.DelayFrom(now) > 0 {
		r.CancelAt(now)
		return nil, false
	}
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		// Cancel at the time of the reservation: the limiter only gives the
		// token back if the action "has not happened yet" by that instant.
		r.CancelAt(now)
	}, true
}

// sweep drops addresses that have been quiet long enough to be back at a full
// budget anyway. If that frees nothing (a real flood), it drops everything:
// worst case some attackers get a fresh budget, but memory stays bounded.
func (f *failLimiter) sweep(now time.Time) {
	for ip, e := range f.m {
		if now.Sub(e.seen) > idleAfter {
			delete(f.m, ip)
		}
	}
	if len(f.m) >= maxTrackedIPs {
		f.m = map[string]*ipEntry{}
	}
}

// clientIP is the address to rate limit by. Behind Caddy (the only thing that
// reaches the app in production) the last X-Forwarded-For entry is the one
// Caddy itself appended, so it cannot be forged by the client; earlier entries
// can. With no header the connection's own address is used.
func clientIP(r *http.Request) string {
	if xff := r.Header.Get("X-Forwarded-For"); xff != "" {
		parts := strings.Split(xff, ",")
		if ip := strings.TrimSpace(parts[len(parts)-1]); ip != "" {
			return ip
		}
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}
