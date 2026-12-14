package order

import "time"

// Draft is a cart prepared for a customer from their chat message. It is
// only a suggestion: nothing is reserved and no order exists until the
// customer opens it in the ordering page and confirms.
type Draft struct {
	ID         string     `json:"id"`
	Lines      []CartLine `json:"lines"`
	Note       string     `json:"note"`
	PickupHint string     `json:"pickup_hint"` // "HH:MM" the customer asked for, or ""
	ExpiresAt  time.Time  `json:"expires_at"`
}
