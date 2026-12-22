package store

import (
	"context"
	"time"

	"github.com/jackc/pgx/v5"

	"lineorder/internal/order"
)

// AlertUnseenOrders queues one LINE message per recipient covering every open
// order that nobody in the shop acknowledged within `after`, and returns how
// many orders that was. Marking the orders and queueing the messages is one
// transaction, so an order is never marked without its alert, or alerted twice.
func (s *Store) AlertUnseenOrders(ctx context.Context, after time.Duration, recipients []string) (int, error) {
	if len(recipients) == 0 {
		return 0, nil
	}
	var missed []order.Unseen
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		// If the shop acknowledges at this very moment, the UPDATE waits for
		// that row and then re-checks seen_at, so it skips the order.
		rows, err := tx.Query(ctx, `
			WITH missed AS (
				UPDATE orders SET shop_alerted_at = now()
				WHERE seen_at IS NULL AND shop_alerted_at IS NULL
				  AND status = ANY($1)
				  AND created_at < now() - make_interval(secs => $2)
				RETURNING order_no, pickup_at, created_at)
			SELECT order_no, pickup_at FROM missed ORDER BY pickup_at, created_at`,
			[]string{string(order.StatusPendingPayment), string(order.StatusConfirmed)}, after.Seconds())
		if err != nil {
			return err
		}
		missed, err = pgx.CollectRows(rows, func(row pgx.CollectableRow) (order.Unseen, error) {
			var u order.Unseen
			err := row.Scan(&u.OrderNo, &u.PickupAt)
			u.PickupAt = u.PickupAt.In(s.loc)
			return u, err
		})
		if err != nil || len(missed) == 0 {
			return err
		}
		_, err = tx.Exec(ctx, `
			INSERT INTO notifications (line_user_id, message) SELECT unnest($1::text[]), $2`,
			recipients, order.UnseenAlert(missed))
		return err
	})
	if err != nil {
		return 0, err
	}
	return len(missed), nil
}
