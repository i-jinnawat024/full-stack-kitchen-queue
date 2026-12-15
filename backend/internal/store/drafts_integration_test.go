package store

import (
	"context"
	"errors"
	"testing"
	"time"

	"lineorder/internal/order"
)

func TestDraftIsPrivateAndExpires(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	if _, err := s.pool.Exec(ctx, `TRUNCATE order_drafts`); err != nil {
		t.Fatal(err)
	}

	in := order.Draft{
		Lines:      []order.CartLine{{MenuItemID: 1, Qty: 2, Options: []string{"ไม่เผ็ด"}}, {MenuItemID: 6, Qty: 1, Options: []string{}}},
		Note:       "แยกถุง",
		PickupHint: "12:15",
	}
	d, err := s.CreateDraft(ctx, "UA", in)
	if err != nil {
		t.Fatal(err)
	}
	if d.ID == "" || time.Until(d.ExpiresAt) < 29*time.Minute || time.Until(d.ExpiresAt) > DraftTTL+time.Minute {
		t.Fatalf("id=%q expires in %v, want about %v (the database clock sets it, so allow a little skew)", d.ID, time.Until(d.ExpiresAt), DraftTTL)
	}

	got, err := s.GetDraft(ctx, d.ID, "UA")
	if err != nil {
		t.Fatal(err)
	}
	if len(got.Lines) != 2 || got.Lines[0].Qty != 2 || got.Lines[0].Options[0] != "ไม่เผ็ด" || got.Note != "แยกถุง" || got.PickupHint != "12:15" {
		t.Fatalf("draft did not round-trip: %+v", got)
	}

	// Someone else's draft looks exactly like a missing one.
	if _, err := s.GetDraft(ctx, d.ID, "UB"); !errors.Is(err, order.ErrNotFound) {
		t.Fatalf("another customer must not read the draft, got %v", err)
	}
	if _, err := s.GetDraft(ctx, "00000000-0000-0000-0000-000000000000", "UA"); !errors.Is(err, order.ErrNotFound) {
		t.Fatalf("unknown id must be not found, got %v", err)
	}

	// Expired drafts cannot be opened, and old ones are purged by the next insert.
	if _, err := s.pool.Exec(ctx, `UPDATE order_drafts SET expires_at = now() - interval '1 minute' WHERE id = $1::uuid`, d.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := s.GetDraft(ctx, d.ID, "UA"); !errors.Is(err, order.ErrNotFound) {
		t.Fatalf("an expired draft must not open, got %v", err)
	}
	if _, err := s.pool.Exec(ctx, `UPDATE order_drafts SET expires_at = now() - interval '2 days' WHERE id = $1::uuid`, d.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := s.CreateDraft(ctx, "UA", in); err != nil {
		t.Fatal(err)
	}
	var n int
	if err := s.pool.QueryRow(ctx, `SELECT count(*) FROM order_drafts`).Scan(&n); err != nil {
		t.Fatal(err)
	}
	if n != 1 {
		t.Fatalf("the two-day-old draft should have been purged, %d rows left", n)
	}
}
