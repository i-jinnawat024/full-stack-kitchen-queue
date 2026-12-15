package store

import (
	"context"

	"github.com/jackc/pgx/v5/pgxpool"

	"lineorder/internal/obs"
)

// PoolStat reports connection pool usage for the db_pool_* metrics.
func (s *Store) PoolStat() *pgxpool.Stat { return s.pool.Stat() }

// OpsSnapshot answers "is work piling up?" for the notifications_* and
// orders_last_24h gauges. Both queries are cheap index/seq scans on small
// recent slices of data, run once per metrics scrape.
func (s *Store) OpsSnapshot(ctx context.Context) (obs.OpsSnapshot, error) {
	snap := obs.OpsSnapshot{NotificationsByStatus: map[string]int64{}, OrdersByStatus: map[string]int64{}}

	rows, err := s.pool.Query(ctx, `
		SELECT status, count(*) FROM notifications
		WHERE status <> 'SENT' OR created_at > now() - interval '24 hours'
		GROUP BY status`)
	if err != nil {
		return snap, err
	}
	for rows.Next() {
		var st string
		var n int64
		if err := rows.Scan(&st, &n); err != nil {
			rows.Close()
			return snap, err
		}
		snap.NotificationsByStatus[st] = n
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return snap, err
	}

	if err := s.pool.QueryRow(ctx, `
		SELECT COALESCE(EXTRACT(EPOCH FROM now() - min(next_attempt_at)), 0)::float8
		FROM notifications
		WHERE (status = 'PENDING' AND next_attempt_at <= now())
		   OR (status = 'SENDING' AND locked_until < now())`).Scan(&snap.OldestPendingSeconds); err != nil {
		return snap, err
	}

	rows, err = s.pool.Query(ctx, `
		SELECT status, count(*) FROM orders
		WHERE created_at > now() - interval '24 hours'
		GROUP BY status`)
	if err != nil {
		return snap, err
	}
	defer rows.Close()
	for rows.Next() {
		var st string
		var n int64
		if err := rows.Scan(&st, &n); err != nil {
			return snap, err
		}
		snap.OrdersByStatus[st] = n
	}
	return snap, rows.Err()
}
