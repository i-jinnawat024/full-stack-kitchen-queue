// Package order holds the domain rules: order statuses, the allowed
// transitions between them, and cart validation. It has no database or
// HTTP code, so every rule here can be unit-tested in isolation.
package order

type Status string

const (
	StatusPendingPayment Status = "PENDING_PAYMENT"
	StatusConfirmed      Status = "CONFIRMED"
	StatusPreparing      Status = "PREPARING"
	StatusReady          Status = "READY"
	StatusPickedUp       Status = "PICKED_UP"
	StatusCancelled      Status = "CANCELLED"
	StatusExpired        Status = "EXPIRED"
)

// InitialStatus is where a new order starts. Phase 0 is "pay at pickup", so
// orders are confirmed straight away. In Phase 2 (prepay with PromptPay) this
// becomes StatusPendingPayment and the expirer worker starts doing real work.
const InitialStatus = StatusConfirmed

// ActiveStatuses are the ones the kitchen board shows.
var ActiveStatuses = []Status{StatusPendingPayment, StatusConfirmed, StatusPreparing, StatusReady}

var transitions = map[Status][]Status{
	StatusPendingPayment: {StatusConfirmed, StatusCancelled, StatusExpired},
	StatusConfirmed:      {StatusPreparing, StatusCancelled},
	StatusPreparing:      {StatusReady, StatusCancelled},
	StatusReady:          {StatusPickedUp},
}

func (s Status) Valid() bool {
	switch s {
	case StatusPendingPayment, StatusConfirmed, StatusPreparing, StatusReady,
		StatusPickedUp, StatusCancelled, StatusExpired:
		return true
	}
	return false
}

// CanTransition reports whether the state machine allows from -> to.
func CanTransition(from, to Status) bool {
	for _, next := range transitions[from] {
		if next == to {
			return true
		}
	}
	return false
}

// ReleasesStock reports whether entering this status gives reserved daily
// stock back, so the dishes can be sold to someone else.
func (s Status) ReleasesStock() bool {
	return s == StatusCancelled || s == StatusExpired
}

// CustomerMayCancel: customers can cancel only before the kitchen starts.
func CustomerMayCancel(from Status) bool {
	return from == StatusPendingPayment || from == StatusConfirmed
}

type ActorKind string

const (
	ActorCustomer ActorKind = "customer"
	ActorShop     ActorKind = "shop"
	ActorSystem   ActorKind = "system"
)

// Actor is who asked for a status change. It is written to order_events.
type Actor struct {
	Kind       ActorKind
	LineUserID string // set when Kind == ActorCustomer
}

// NotificationFor returns the LINE message to send the customer when an
// order enters status `to`, or "" when nothing should be sent.
func NotificationFor(to Status, orderNo string, actor Actor) string {
	switch {
	case to == StatusReady:
		return "ออเดอร์ #" + orderNo + " พร้อมรับแล้ว มารับได้เลยครับ 🍽️"
	case to == StatusCancelled && actor.Kind == ActorShop:
		return "ขออภัย ร้านยกเลิกออเดอร์ #" + orderNo + " แล้วครับ"
	}
	return ""
}
