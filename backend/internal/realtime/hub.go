// Package realtime fans order events out to every open kitchen screen.
package realtime

import (
	"context"
	"sync"
	"sync/atomic"
)

type Event struct {
	Type    string `json:"type"` // "order.created" | "order.updated"
	OrderID string `json:"order_id"`
	OrderNo string `json:"order_no"`
	Status  string `json:"status"`
}

// subscriberBuffer is how many events a slow screen may fall behind before
// it starts missing events.
const subscriberBuffer = 16

// Hub is the classic "one goroutine owns the state" pattern. Only Run touches
// the subscribers map, so there is no mutex: other goroutines talk to it
// through channels instead of sharing memory.
type Hub struct {
	subscribe   chan chan Event
	unsubscribe chan chan Event
	publish     chan Event
	done        chan struct{}
	dropped     atomic.Int64
	subscribers atomic.Int64
}

func NewHub() *Hub {
	return &Hub{
		subscribe:   make(chan chan Event),
		unsubscribe: make(chan chan Event),
		publish:     make(chan Event, 64),
		done:        make(chan struct{}),
	}
}

// Run serves the hub until ctx ends, then closes every subscriber channel so
// their SSE handlers return.
func (h *Hub) Run(ctx context.Context) {
	subs := map[chan Event]struct{}{}
	defer func() {
		close(h.done)
		for c := range subs {
			close(c)
		}
	}()
	for {
		select {
		case <-ctx.Done():
			return
		case c := <-h.subscribe:
			subs[c] = struct{}{}
			h.subscribers.Store(int64(len(subs)))
		case c := <-h.unsubscribe:
			delete(subs, c)
			close(c)
			h.subscribers.Store(int64(len(subs)))
		case e := <-h.publish:
			for c := range subs {
				select {
				case c <- e:
				default:
					// This screen is not keeping up. Drop the event rather
					// than block every other screen. The kitchen page reloads
					// the full order list when it reconnects, so a missed
					// event is never a lost order.
					h.dropped.Add(1)
				}
			}
		}
	}
}

// Subscribe returns a channel of events and a function to stop listening.
// The channel is closed when the subscription ends.
func (h *Hub) Subscribe() (<-chan Event, func()) {
	c := make(chan Event, subscriberBuffer)
	select {
	case h.subscribe <- c:
	case <-h.done:
		close(c)
		return c, func() {}
	}
	var once sync.Once
	return c, func() {
		once.Do(func() {
			select {
			case h.unsubscribe <- c:
			case <-h.done: // Run already closed c on its way out
			}
		})
	}
}

// Publish hands an event to the hub. It never blocks once the hub stopped.
func (h *Hub) Publish(e Event) {
	select {
	case h.publish <- e:
	case <-h.done:
	}
}

// Dropped counts events skipped because a screen was too slow. It is exported
// as kitchen_stream_dropped_events_total.
func (h *Hub) Dropped() int64 { return h.dropped.Load() }

// Subscribers is how many kitchen screens are connected right now.
func (h *Hub) Subscribers() int64 { return h.subscribers.Load() }
