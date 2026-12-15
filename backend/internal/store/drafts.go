package store

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"

	"lineorder/internal/order"
)

// DraftTTL is how long a chat-made cart can be opened. It is only a
// suggestion, so a short life keeps stale prices and stock out of it.
const DraftTTL = 30 * time.Minute

// CreateDraft stores a suggested cart for one customer and returns it with its
// id and expiry filled in.
func (s *Store) CreateDraft(ctx context.Context, userID string, d order.Draft) (order.Draft, error) {
	lines, err := json.Marshal(d.Lines)
	if err != nil {
		return d, err
	}
	// Housekeeping rides along with the insert: drafts that expired a day ago
	// are of no use to anyone, and this keeps the table small without a job.
	if _, err := s.pool.Exec(ctx, `DELETE FROM order_drafts WHERE expires_at < now() - interval '1 day'`); err != nil {
		return d, err
	}
	err = s.pool.QueryRow(ctx, `
		INSERT INTO order_drafts (line_user_id, lines, note, pickup_hint, expires_at)
		VALUES ($1, $2, $3, $4, now() + make_interval(secs => $5))
		RETURNING id::text, expires_at`,
		userID, lines, d.Note, d.PickupHint, DraftTTL.Seconds()).Scan(&d.ID, &d.ExpiresAt)
	return d, err
}

// GetDraft returns a draft only to the customer it was made for, and only
// while it has not expired. Someone else's draft and a missing one look the
// same (ErrNotFound), so ids cannot be probed.
func (s *Store) GetDraft(ctx context.Context, id, userID string) (order.Draft, error) {
	var d order.Draft
	var lines []byte
	err := s.pool.QueryRow(ctx, `
		SELECT id::text, lines, note, pickup_hint, expires_at
		FROM order_drafts
		WHERE id = $1::uuid AND line_user_id = $2 AND expires_at > now()`, id, userID).
		Scan(&d.ID, &lines, &d.Note, &d.PickupHint, &d.ExpiresAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return order.Draft{}, order.ErrNotFound
	}
	if err != nil {
		return order.Draft{}, err
	}
	if err := json.Unmarshal(lines, &d.Lines); err != nil {
		return order.Draft{}, err
	}
	return d, nil
}
