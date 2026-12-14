package worker

import (
	"context"
	"io"
	"log/slog"
	"sync"
	"testing"
	"time"

	"lineorder/internal/line"
	"lineorder/internal/store"
)

func TestBackoffGrowsAndIsCapped(t *testing.T) {
	for attempt := 1; attempt <= 20; attempt++ {
		d := backoff(attempt)
		full := min(time.Second<<min(attempt, 10), 5*time.Minute)
		if d < full/2 || d >= full {
			t.Fatalf("attempt %d: %v outside [%v, %v)", attempt, d, full/2, full)
		}
	}
}

// fakeStore hands out the given jobs once each and records the outcomes.
type fakeStore struct {
	mu     sync.Mutex
	jobs   []store.Notification
	sent   []string
	failed map[string]*time.Time
}

func (f *fakeStore) ClaimNotification(context.Context, time.Duration) (store.Notification, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if len(f.jobs) == 0 {
		return store.Notification{}, store.ErrNoJob
	}
	j := f.jobs[0]
	f.jobs = f.jobs[1:]
	return j, nil
}

func (f *fakeStore) MarkNotificationSent(_ context.Context, id string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.sent = append(f.sent, id)
	return nil
}

func (f *fakeStore) MarkNotificationFailed(_ context.Context, id, _ string, retryAt *time.Time) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.failed[id] = retryAt
	return nil
}

type fakePusher struct{ errFor map[string]error }

func (p fakePusher) Push(_ context.Context, _, retryKey string, _ ...line.Message) error {
	return p.errFor[retryKey]
}

func TestNotifierDeliversAndClassifiesFailures(t *testing.T) {
	st := &fakeStore{
		jobs: []store.Notification{
			{ID: "ok", Attempts: 1},
			{ID: "rate-limited", Attempts: 1},
			{ID: "blocked-user", Attempts: 1},
			{ID: "gave-up", Attempts: 5},
		},
		failed: map[string]*time.Time{},
	}
	pusher := fakePusher{errFor: map[string]error{
		"rate-limited": &line.APIError{Status: 429},
		"blocked-user": &line.APIError{Status: 400},
		"gave-up":      &line.APIError{Status: 500},
	}}
	n := NewNotifier(st, pusher, 3, slog.New(slog.NewTextHandler(io.Discard, nil)))
	n.poll = 10 * time.Millisecond

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { n.Run(ctx); close(done) }()

	deadline := time.After(2 * time.Second)
	for {
		st.mu.Lock()
		finished := len(st.sent)+len(st.failed) == 4
		st.mu.Unlock()
		if finished {
			break
		}
		select {
		case <-deadline:
			t.Fatal("jobs were not all processed")
		case <-time.After(5 * time.Millisecond):
		}
	}
	cancel()
	<-done // Run must return after cancel: no leaked goroutines

	if len(st.sent) != 1 || st.sent[0] != "ok" {
		t.Errorf("sent = %v", st.sent)
	}
	if st.failed["rate-limited"] == nil {
		t.Error("429 should be retried later")
	}
	if st.failed["blocked-user"] != nil {
		t.Error("400 should not be retried")
	}
	if st.failed["gave-up"] != nil {
		t.Error("should stop after maxAttempts")
	}
}
