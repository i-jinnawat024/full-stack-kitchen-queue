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

// PaymentMethod is how the customer chose to pay.
type PaymentMethod string

const (
	PayAtPickup  PaymentMethod = "cash"      // pay at the counter; the order is confirmed at once
	PayPromptPay PaymentMethod = "promptpay" // transfer by QR first; the shop confirms the money arrived
)

func (m PaymentMethod) Valid() bool { return m == PayAtPickup || m == PayPromptPay }

// InitialStatusFor is where a new order starts. Paying at pickup needs no
// waiting. A PromptPay order waits in PENDING_PAYMENT, holding its dishes and
// pickup slot, until the shop confirms the transfer or the expirer gives up.
func InitialStatusFor(m PaymentMethod) Status {
	if m == PayPromptPay {
		return StatusPendingPayment
	}
	return StatusConfirmed
}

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

// CustomerMayCancel: customers can cancel only before the kitchen starts, and
// never an order they already paid for by transfer. Cancelling would drop the
// order while the shop still holds the money, so that needs the shop to cancel
// it and refund by hand. An unpaid order can always be cancelled.
func CustomerMayCancel(from Status, m PaymentMethod) bool {
	switch from {
	case StatusPendingPayment:
		return true
	case StatusConfirmed:
		return m != PayPromptPay
	}
	return false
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
	case to == StatusConfirmed && actor.Kind == ActorShop:
		// CONFIRMED is only reachable from PENDING_PAYMENT through the shop
		// (pay-at-pickup orders start there), so this means "money received".
		return "ร้านได้รับเงินออเดอร์ #" + orderNo + " แล้วครับ กำลังเตรียมอาหาร 🙏"
	case to == StatusExpired:
		return "ออเดอร์ #" + orderNo + " หมดเวลาชำระเงินและถูกยกเลิกแล้วครับ ถ้าโอนไปแล้วโปรดแจ้งร้าน"
	case to == StatusReady:
		return "ออเดอร์ #" + orderNo + " พร้อมรับแล้ว มารับได้เลยครับ 🍽️"
	case to == StatusCancelled && actor.Kind == ActorShop:
		return "ขออภัย ร้านยกเลิกออเดอร์ #" + orderNo + " แล้วครับ"
	}
	return ""
}
