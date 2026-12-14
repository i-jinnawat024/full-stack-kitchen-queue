package store

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
)

var ErrNoJob = errors.New("no notification due")

type Notification struct {
	ID         string
	LineUserID string
	Message    string
	Attempts   int // including the attempt that is starting now
}

// ClaimNotification takes one due notification and leases it for `lease`.
//
// FOR UPDATE SKIP LOCKED is the key: several worker goroutines (or several
// servers) can run this at once and each gets a different row, with no
// double sends and no waiting on each other. A worker that crashes mid-send
// leaves the row in SENDING; once the lease runs out another worker takes it.
func (s *Store) ClaimNotification(ctx context.Context, lease time.Duration) (Notification, error) {
	var n Notification
	err := s.pool.QueryRow(ctx, `
		UPDATE notifications
		SET status = 'SENDING', attempts = attempts + 1,
		    locked_until = now() + make_interval(secs => $1)
		WHERE id = (
			SELECT id FROM notifications
			WHERE (status = 'PENDING' AND next_attempt_at <= now())
			   OR (status = 'SENDING' AND locked_until < now())
			ORDER BY next_attempt_at
			FOR UPDATE SKIP LOCKED
			LIMIT 1)
		RETURNING id::text, line_user_id, message, attempts`, lease.Seconds()).
		Scan(&n.ID, &n.LineUserID, &n.Message, &n.Attempts)
	if errors.Is(err, pgx.ErrNoRows) {
		return Notification{}, ErrNoJob
	}
	return n, err
}

func (s *Store) MarkNotificationSent(ctx context.Context, id string) error {
	_, err := s.pool.Exec(ctx, `
		UPDATE notifications SET status = 'SENT', sent_at = now(), locked_until = NULL, last_error = NULL
		WHERE id = $1::uuid`, id)
	return err
}

// MarkNotificationFailed schedules a retry at retryAt, or gives up for good
// when retryAt is nil.
func (s *Store) MarkNotificationFailed(ctx context.Context, id, lastErr string, retryAt *time.Time) error {
	if retryAt == nil {
		_, err := s.pool.Exec(ctx, `
			UPDATE notifications SET status = 'FAILED', locked_until = NULL, last_error = $2
			WHERE id = $1::uuid`, id, lastErr)
		return err
	}
	_, err := s.pool.Exec(ctx, `
		UPDATE notifications SET status = 'PENDING', locked_until = NULL, last_error = $2, next_attempt_at = $3
		WHERE id = $1::uuid`, id, lastErr, *retryAt)
	return err
}

// MarkWebhookEventSeen records a LINE webhook event id and reports whether it
// is new. A redelivered event returns false and is skipped.
func (s *Store) MarkWebhookEventSeen(ctx context.Context, eventID string) (bool, error) {
	tag, err := s.pool.Exec(ctx,
		`INSERT INTO processed_webhook_events (event_id) VALUES ($1) ON CONFLICT DO NOTHING`, eventID)
	if err != nil {
		return false, err
	}
	return tag.RowsAffected() == 1, nil
}
