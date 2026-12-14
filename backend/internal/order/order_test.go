package order

import (
	"errors"
	"strings"
	"testing"
)

func TestCanTransition(t *testing.T) {
	all := []Status{StatusPendingPayment, StatusConfirmed, StatusPreparing, StatusReady,
		StatusPickedUp, StatusCancelled, StatusExpired}
	allowed := map[[2]Status]bool{
		{StatusPendingPayment, StatusConfirmed}: true,
		{StatusPendingPayment, StatusCancelled}: true,
		{StatusPendingPayment, StatusExpired}:   true,
		{StatusConfirmed, StatusPreparing}:      true,
		{StatusConfirmed, StatusCancelled}:      true,
		{StatusPreparing, StatusReady}:          true,
		{StatusPreparing, StatusCancelled}:      true,
		{StatusReady, StatusPickedUp}:           true,
	}
	// Check every pair, so a transition added by accident fails the test.
	for _, from := range all {
		for _, to := range all {
			want := allowed[[2]Status{from, to}]
			if got := CanTransition(from, to); got != want {
				t.Errorf("CanTransition(%s, %s) = %v, want %v", from, to, got, want)
			}
		}
	}
}

func TestTerminalStatusesHaveNoWayOut(t *testing.T) {
	for _, s := range []Status{StatusPickedUp, StatusCancelled, StatusExpired} {
		if len(transitions[s]) != 0 {
			t.Errorf("%s should be terminal", s)
		}
	}
}

func TestCustomerMayCancel(t *testing.T) {
	cases := []struct {
		from   Status
		method PaymentMethod
		want   bool
		why    string
	}{
		{StatusConfirmed, PayAtPickup, true, "an order paid at pickup can be cancelled before cooking"},
		{StatusPendingPayment, PayPromptPay, true, "an unpaid transfer order can always be cancelled"},
		{StatusConfirmed, PayPromptPay, false, "the money is already with the shop, so the shop must refund"},
		{StatusPreparing, PayAtPickup, false, "not once the kitchen started"},
		{StatusReady, PayAtPickup, false, "not once it is ready"},
	}
	for _, c := range cases {
		if got := CustomerMayCancel(c.from, c.method); got != c.want {
			t.Errorf("%s/%s = %v, want %v: %s", c.from, c.method, got, c.want, c.why)
		}
	}
}

func TestInitialStatusFor(t *testing.T) {
	if got := InitialStatusFor(PayAtPickup); got != StatusConfirmed {
		t.Errorf("pay at pickup starts %s, want CONFIRMED", got)
	}
	if got := InitialStatusFor(PayPromptPay); got != StatusPendingPayment {
		t.Errorf("PromptPay starts %s, want PENDING_PAYMENT", got)
	}
	if InitialStatusFor("") != StatusConfirmed {
		t.Error("an unset method must behave like pay at pickup")
	}
}

func TestPaymentNotifications(t *testing.T) {
	shop, system, customer := Actor{Kind: ActorShop}, Actor{Kind: ActorSystem}, Actor{Kind: ActorCustomer}
	if NotificationFor(StatusConfirmed, "007", shop) == "" {
		t.Error("the customer should be told the shop received the money")
	}
	if NotificationFor(StatusExpired, "007", system) == "" {
		t.Error("the customer should be told the order expired")
	}
	// A customer's own cancel needs no message, they just did it.
	if m := NotificationFor(StatusCancelled, "007", customer); m != "" {
		t.Errorf("unexpected message for a self-cancel: %q", m)
	}
}

func TestValidateCart(t *testing.T) {
	ok := []CartLine{{MenuItemID: 1, Qty: 2}}
	tests := []struct {
		name  string
		lines []CartLine
		note  string
		ok    bool
	}{
		{"valid", ok, "ไม่เผ็ด", true},
		{"empty cart", nil, "", false},
		{"zero qty", []CartLine{{MenuItemID: 1, Qty: 0}}, "", false},
		{"negative qty", []CartLine{{MenuItemID: 1, Qty: -3}}, "", false},
		{"qty too big", []CartLine{{MenuItemID: 1, Qty: MaxQty + 1}}, "", false},
		{"too many lines", make([]CartLine, MaxLines+1), "", false},
		{"note at limit (Thai counts runes, not bytes)", ok, strings.Repeat("ก", MaxNoteRunes), true},
		{"note too long", ok, strings.Repeat("ก", MaxNoteRunes+1), false},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			err := ValidateCart(tt.lines, tt.note)
			if tt.ok && err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			var ve *ValidationError
			if !tt.ok && !errors.As(err, &ve) {
				t.Fatalf("want ValidationError, got %v", err)
			}
		})
	}
}

func TestNormalizeOptions(t *testing.T) {
	allowed := []string{"ไม่เผ็ด", "ไข่ดาว"}
	got, err := NormalizeOptions([]string{"ไข่ดาว", "ไข่ดาว"}, allowed, "กะเพรา")
	if err != nil || len(got) != 1 {
		t.Fatalf("want deduped [ไข่ดาว], got %v %v", got, err)
	}
	got, err = NormalizeOptions(nil, allowed, "กะเพรา")
	if err != nil || got == nil {
		t.Fatalf("want non-nil empty slice, got %#v %v", got, err)
	}
	if _, err := NormalizeOptions([]string{"ใส่ทองคำ"}, allowed, "กะเพรา"); err == nil {
		t.Fatal("unknown option should fail")
	}
}

func TestNotificationFor(t *testing.T) {
	if NotificationFor(StatusReady, "007", Actor{Kind: ActorShop}) == "" {
		t.Error("READY must notify")
	}
	if NotificationFor(StatusCancelled, "007", Actor{Kind: ActorCustomer}) != "" {
		t.Error("customer cancelling their own order needs no push")
	}
	if NotificationFor(StatusPreparing, "007", Actor{Kind: ActorShop}) != "" {
		t.Error("PREPARING sends nothing (saves LINE push quota)")
	}
}
