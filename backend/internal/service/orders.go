// Package service glues the store to the side effects that follow a
// committed change: telling kitchen screens and waking the notifier.
package service

import (
	"context"

	"lineorder/internal/order"
	"lineorder/internal/realtime"
	"lineorder/internal/store"
)

type Orders struct {
	store    *store.Store
	hub      *realtime.Hub
	onNotify func() // wakes the notifier so a push goes out right away
}

func NewOrders(st *store.Store, hub *realtime.Hub, onNotify func()) *Orders {
	return &Orders{store: st, hub: hub, onNotify: onNotify}
}

func (s *Orders) Create(ctx context.Context, in order.CreateInput) (order.Order, bool, error) {
	o, created, err := s.store.CreateOrder(ctx, in)
	// Publish only after commit, and only for a new order (not an
	// idempotent replay), so screens never see something that was rolled back.
	if err == nil && created {
		s.hub.Publish(event("order.created", o))
	}
	return o, created, err
}

func (s *Orders) Transition(ctx context.Context, id string, to order.Status, actor order.Actor) (order.Order, error) {
	o, err := s.store.Transition(ctx, id, to, actor)
	if err != nil {
		return o, err
	}
	s.hub.Publish(event("order.updated", o))
	s.onNotify()
	return o, nil
}

// MarkSeen acknowledges an order and tells every kitchen screen, so all of
// them stop ringing when one person has taken it.
func (s *Orders) MarkSeen(ctx context.Context, id string) (order.Order, error) {
	o, err := s.store.MarkSeen(ctx, id)
	if err == nil {
		s.hub.Publish(event("order.updated", o))
	}
	return o, err
}

// UpdateSettings changes the shop's ordering rules and tells every open
// kitchen screen, so two tablets never disagree about the pause switch.
func (s *Orders) UpdateSettings(ctx context.Context, p store.SettingsPatch) (order.Settings, error) {
	st, err := s.store.UpdateSettings(ctx, p)
	if err == nil {
		s.hub.Publish(realtime.Event{Type: "settings.updated"})
	}
	return st, err
}

// ExpireStale moves unpaid orders past their deadline to EXPIRED (which gives
// their dishes and pickup slot back) and returns how many it changed. Another
// request may change an order between the list and the update, for example
// the shop confirming payment at the last second; that one fails with
// ErrInvalidTransition and is skipped.
func (s *Orders) ExpireStale(ctx context.Context) (int, error) {
	ids, err := s.store.StalePendingOrderIDs(ctx)
	if err != nil {
		return 0, err
	}
	n := 0
	for _, id := range ids {
		if _, err := s.Transition(ctx, id, order.StatusExpired, order.Actor{Kind: order.ActorSystem}); err == nil {
			n++
		}
	}
	return n, nil
}

func event(typ string, o order.Order) realtime.Event {
	return realtime.Event{Type: typ, OrderID: o.ID, OrderNo: o.OrderNo, Status: string(o.Status)}
}
