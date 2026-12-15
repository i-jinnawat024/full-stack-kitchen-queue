package store

import (
	"context"
	"testing"
)

// deploy.sh rolls back to the previous image when a release does not come up.
// That image may be older than the schema, and it only checks /healthz, so a
// schema the old code cannot write to would roll back "successfully" into an
// app that fails every order. This inserts an order exactly the way the
// Phase 0 code did (only the columns that existed then) against the current
// schema.
func TestOldImageCanStillInsertOrders(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()

	_, err := s.pool.Exec(ctx, `
		INSERT INTO orders (order_no, sale_date, line_user_id, status, total_satang, note, idempotency_key)
		VALUES ('A001', '2026-12-14', 'U-old-image', 'CONFIRMED', 12000, '', 'key-old-image')`)
	if err != nil {
		t.Fatalf("a Phase 0 style INSERT is rejected by the current schema, so rolling back to that image would break ordering: %v", err)
	}

	var gotNow bool
	err = s.pool.QueryRow(ctx, `
		SELECT pickup_at IS NOT NULL AND abs(extract(epoch FROM (now() - pickup_at))) < 60
		FROM orders WHERE idempotency_key = 'key-old-image'`).Scan(&gotNow)
	if err != nil || !gotNow {
		t.Fatalf("pickup_at should default to now() (err=%v, ok=%v)", err, gotNow)
	}
}
