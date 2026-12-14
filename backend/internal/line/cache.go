package line

import (
	"context"
	"crypto/sha256"
	"sync"
	"time"
)

// CachingVerifier remembers verified ID tokens for a short time. Without it,
// every API call (including the customer page polling its order status)
// would make a round trip to LINE, adding latency and LINE rate-limit risk.
//
// Exercise: when many requests with the same new token arrive together, all
// of them miss the cache and call LINE. golang.org/x/sync/singleflight can
// collapse them into one call.
type CachingVerifier struct {
	Next IDTokenVerifier
	TTL  time.Duration

	mu      sync.Mutex
	entries map[[32]byte]Profile
	now     func() time.Time
}

const maxCacheEntries = 10_000

func NewCachingVerifier(next IDTokenVerifier, ttl time.Duration) *CachingVerifier {
	return &CachingVerifier{Next: next, TTL: ttl, entries: map[[32]byte]Profile{}, now: time.Now}
}

func (v *CachingVerifier) VerifyIDToken(ctx context.Context, idToken string) (Profile, error) {
	// Key by hash so raw tokens are never kept in memory longer than needed.
	key := sha256.Sum256([]byte(idToken))
	now := v.now()

	v.mu.Lock()
	p, ok := v.entries[key]
	v.mu.Unlock()
	if ok && now.Before(p.ExpiresAt) {
		return p, nil
	}

	p, err := v.Next.VerifyIDToken(ctx, idToken)
	if err != nil {
		return Profile{}, err
	}
	cached := p
	if until := now.Add(v.TTL); until.Before(cached.ExpiresAt) {
		cached.ExpiresAt = until
	}

	v.mu.Lock()
	if len(v.entries) >= maxCacheEntries {
		clear(v.entries) // crude but bounded; an LRU would be the next step
	}
	v.entries[key] = cached
	v.mu.Unlock()
	return p, nil
}
