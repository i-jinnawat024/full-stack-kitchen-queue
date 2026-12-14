package httpapi

import (
	"testing"
	"time"
)

func TestSessionRoundTrip(t *testing.T) {
	secret := []byte("0123456789abcdef0123456789abcdef")
	now := time.Now()
	v := signSession(secret, now.Add(time.Hour))

	if !validSession(secret, v, now) {
		t.Fatal("fresh session rejected")
	}
	if validSession(secret, v, now.Add(2*time.Hour)) {
		t.Fatal("expired session accepted")
	}
	if validSession([]byte("another-secret-another-secret-xx"), v, now) {
		t.Fatal("session signed with another secret accepted")
	}
	// Pushing the expiry forward without re-signing must fail.
	forged := signSession(secret, now.Add(time.Hour))
	forged = "9999999999" + forged[len("9999999999"):]
	if validSession(secret, forged, now) {
		t.Fatal("forged expiry accepted")
	}
	for _, bad := range []string{"", ".", "abc", "123.zz"} {
		if validSession(secret, bad, now) {
			t.Fatalf("garbage %q accepted", bad)
		}
	}
}
