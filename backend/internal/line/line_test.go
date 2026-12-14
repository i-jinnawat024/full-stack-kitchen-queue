package line

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"
)

func sign(secret string, body []byte) string {
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write(body)
	return base64.StdEncoding.EncodeToString(mac.Sum(nil))
}

func TestVerifySignature(t *testing.T) {
	body := []byte(`{"events":[]}`)
	good := sign("secret", body)
	if !VerifySignature("secret", body, good) {
		t.Fatal("valid signature rejected")
	}
	if VerifySignature("other-secret", body, good) {
		t.Fatal("wrong secret accepted")
	}
	if VerifySignature("secret", []byte(`{"events":[{}]}`), good) {
		t.Fatal("tampered body accepted")
	}
	if VerifySignature("secret", body, "not base64!!") {
		t.Fatal("garbage signature accepted")
	}
}

func TestPushTreats409AsSuccess(t *testing.T) {
	var gotKey string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotKey = r.Header.Get("X-Line-Retry-Key")
		w.WriteHeader(http.StatusConflict)
	}))
	defer srv.Close()
	c := NewClient("token", "")
	c.BaseURL = srv.URL
	if err := c.Push(context.Background(), "U1", "key-1", Text("hi")); err != nil {
		t.Fatalf("409 means already sent, want nil, got %v", err)
	}
	if gotKey != "key-1" {
		t.Fatalf("retry key not sent, got %q", gotKey)
	}
}

func TestIsRetryable(t *testing.T) {
	cases := map[error]bool{
		&APIError{Status: 429}:         true,
		&APIError{Status: 503}:         true,
		&APIError{Status: 400}:         false,
		errors.New("connection reset"): true,
		context.Canceled:               false,
	}
	for err, want := range cases {
		if IsRetryable(err) != want {
			t.Errorf("IsRetryable(%v) = %v, want %v", err, !want, want)
		}
	}
}

type countingVerifier struct{ calls atomic.Int32 }

func (c *countingVerifier) VerifyIDToken(context.Context, string) (Profile, error) {
	c.calls.Add(1)
	return Profile{UserID: "U1", ExpiresAt: time.Now().Add(time.Hour)}, nil
}

func TestCachingVerifier(t *testing.T) {
	next := &countingVerifier{}
	v := NewCachingVerifier(next, time.Minute)
	now := time.Now()
	v.now = func() time.Time { return now }

	for range 5 {
		if p, err := v.VerifyIDToken(context.Background(), "tok"); err != nil || p.UserID != "U1" {
			t.Fatal(p, err)
		}
	}
	if next.calls.Load() != 1 {
		t.Fatalf("want 1 call to LINE, got %d", next.calls.Load())
	}
	now = now.Add(2 * time.Minute) // past the cache TTL
	v.VerifyIDToken(context.Background(), "tok")
	if next.calls.Load() != 2 {
		t.Fatalf("expired entry should be re-verified, calls = %d", next.calls.Load())
	}
}
