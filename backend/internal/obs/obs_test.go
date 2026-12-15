package obs

import (
	"context"
	"errors"
	"fmt"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func scrape(t *testing.T, m *Metrics) string {
	t.Helper()
	w := httptest.NewRecorder()
	m.Handler().ServeHTTP(w, httptest.NewRequest("GET", "/metrics", nil))
	if w.Code != 200 {
		t.Fatalf("scrape status %d", w.Code)
	}
	return w.Body.String()
}

func TestNilMetricsIsSafe(t *testing.T) {
	var m *Metrics
	m.ObserveHTTP("GET /x", "GET", 200, time.Millisecond)
	m.HTTPError("GET /x", "boom")
	m.OrderCreated("cash")
	m.ChatOutcome("draft")
	m.ChatTokens(1, 2)
	m.RegisterPool(nil)
	m.RegisterQueues(nil, nil, nil, nil)
	m.RegisterOps(nil)
}

func TestHTTPAndBusinessCounters(t *testing.T) {
	m := New()
	m.ObserveHTTP("POST /api/orders", "POST", 201, 40*time.Millisecond)
	m.ObserveHTTP("", "GET", 404, time.Millisecond) // not matched by any route
	m.HTTPError("POST /api/orders", "slot_full")
	m.OrderCreated("promptpay")
	m.ChatOutcome("model_error")
	m.ChatTokens(700, 40)

	out := scrape(t, m)
	for _, want := range []string{
		`http_request_duration_seconds_count{method="POST",route="POST /api/orders",status="201"} 1`,
		`http_request_duration_seconds_count{method="GET",route="unmatched",status="404"} 1`,
		`http_errors_total{code="slot_full",route="POST /api/orders"} 1`,
		`orders_created_total{payment="promptpay"} 1`,
		`chat_order_messages_total{outcome="model_error"} 1`,
		`chat_order_tokens_total{direction="input"} 700`,
		`chat_order_tokens_total{direction="output"} 40`,
		`go_goroutines`,
	} {
		if !strings.Contains(out, want) {
			t.Errorf("scrape is missing %q", want)
		}
	}
}

func TestQueueGauges(t *testing.T) {
	m := New()
	m.RegisterQueues(func() int { return 200 }, func() int { return 256 }, func() int64 { return 7 }, func() int64 { return 2 })
	out := scrape(t, m)
	for _, want := range []string{"webhook_queue_length 200", "webhook_queue_capacity 256", "kitchen_stream_dropped_events_total 7", "kitchen_stream_subscribers 2"} {
		if !strings.Contains(out, want) {
			t.Errorf("scrape is missing %q", want)
		}
	}
}

type fakeOps struct {
	snap OpsSnapshot
	err  error
}

func (f fakeOps) OpsSnapshot(context.Context) (OpsSnapshot, error) { return f.snap, f.err }

func TestOpsGaugesAndDatabaseFailure(t *testing.T) {
	m := New()
	m.RegisterOps(fakeOps{snap: OpsSnapshot{
		NotificationsByStatus: map[string]int64{"PENDING": 3, "FAILED": 1},
		OldestPendingSeconds:  95,
		OrdersByStatus:        map[string]int64{"PENDING_PAYMENT": 4},
	}})
	out := scrape(t, m)
	for _, want := range []string{`notifications{status="PENDING"} 3`, `notifications{status="FAILED"} 1`,
		"notifications_oldest_pending_seconds 95", `orders_last_24h{status="PENDING_PAYMENT"} 4`, "ops_snapshot_up 1"} {
		if !strings.Contains(out, want) {
			t.Errorf("scrape is missing %q", want)
		}
	}

	// A broken database must not break the scrape: the process metrics still
	// come out and ops_snapshot_up says why the gauges are missing.
	m2 := New()
	m2.RegisterOps(fakeOps{err: errors.New("db down")})
	out = scrape(t, m2)
	if !strings.Contains(out, "ops_snapshot_up 0") || !strings.Contains(out, "go_goroutines") {
		t.Errorf("a failing snapshot should report ops_snapshot_up 0 and keep other metrics:\n%s", out)
	}
}

func TestBackupTimestampFollowsTheStatusFile(t *testing.T) {
	status := filepath.Join(t.TempDir(), "last_success")

	m := New()
	m.RegisterBackup(status)
	if out := scrape(t, m); !strings.Contains(out, "backup_last_success_timestamp_seconds 0") {
		t.Errorf("no status file means never backed up (0):\n%s", out)
	}

	if err := os.WriteFile(status, nil, 0o644); err != nil {
		t.Fatal(err)
	}
	at := time.Date(2026, 12, 15, 3, 0, 0, 0, time.UTC)
	if err := os.Chtimes(status, at, at); err != nil {
		t.Fatal(err)
	}
	want := fmt.Sprintf("backup_last_success_timestamp_seconds %.9g", float64(at.Unix()))
	if out := scrape(t, m); !strings.Contains(out, want) {
		t.Errorf("want %q in:\n%s", want, out)
	}

	// Without a configured file the metric does not exist at all, so an alert on it
	// stays silent for setups that run no backup container.
	m2 := New()
	m2.RegisterBackup("")
	if out := scrape(t, m2); strings.Contains(out, "backup_last_success") {
		t.Error("an unconfigured backup must not export the metric")
	}
}
