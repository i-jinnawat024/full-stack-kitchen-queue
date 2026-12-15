package store

import (
	"context"
	"testing"

	"lineorder/internal/order"
)

func TestOpsSnapshotReportsWaitingWork(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()

	empty, err := s.OpsSnapshot(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(empty.NotificationsByStatus) != 0 || empty.OldestPendingSeconds != 0 || len(empty.OrdersByStatus) != 0 {
		t.Fatalf("an empty shop should report nothing waiting, got %+v", empty)
	}

	item := addMenuItem(t, s, "กะเพรา", 6000, nil)
	if _, _, err := s.CreateOrder(ctx, newOrder(s, "U1", "key-ops-0001", []order.CartLine{{MenuItemID: item, Qty: 1}})); err != nil {
		t.Fatal(err)
	}
	// Three notifications: one overdue by ~2 minutes, one failed, one sent a week ago.
	for _, q := range []string{
		`INSERT INTO notifications (line_user_id, message, next_attempt_at) VALUES ('U1', 'a', now() - interval '2 minutes')`,
		`INSERT INTO notifications (line_user_id, message, status) VALUES ('U1', 'b', 'FAILED')`,
		`INSERT INTO notifications (line_user_id, message, status, created_at) VALUES ('U1', 'c', 'SENT', now() - interval '7 days')`,
	} {
		if _, err := s.pool.Exec(ctx, q); err != nil {
			t.Fatal(err)
		}
	}

	snap, err := s.OpsSnapshot(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if snap.NotificationsByStatus["PENDING"] < 1 || snap.NotificationsByStatus["FAILED"] != 1 {
		t.Errorf("notifications by status = %v", snap.NotificationsByStatus)
	}
	if snap.NotificationsByStatus["SENT"] != 0 {
		t.Errorf("a notification sent a week ago must not count, got %v", snap.NotificationsByStatus)
	}
	if snap.OldestPendingSeconds < 110 || snap.OldestPendingSeconds > 180 {
		t.Errorf("oldest pending = %.0f s, want about 120", snap.OldestPendingSeconds)
	}
	var total int64
	for _, n := range snap.OrdersByStatus {
		total += n
	}
	if total != 1 {
		t.Errorf("orders in the last 24 h = %v, want 1", snap.OrdersByStatus)
	}
}
