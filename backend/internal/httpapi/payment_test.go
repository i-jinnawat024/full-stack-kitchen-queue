package httpapi

import (
	"io"
	"log/slog"
	"strings"
	"testing"

	"lineorder/internal/order"
)

func testAPI(promptPayID string) *api {
	return &api{Deps: Deps{PromptPayID: promptPayID, Log: slog.New(slog.NewTextHandler(io.Discard, nil))}}
}

func TestPaymentMethodsFollowConfig(t *testing.T) {
	if got := testAPI("").paymentMethods(); len(got) != 1 || got[0] != order.PayAtPickup {
		t.Fatalf("without an account only pay-at-pickup is offered, got %v", got)
	}
	if got := testAPI("0812345678").paymentMethods(); len(got) != 2 {
		t.Fatalf("with an account both methods are offered, got %v", got)
	}
}

func TestQROnlyForOrdersWaitingForTransfer(t *testing.T) {
	a := testAPI("0812345678")
	waiting := order.Order{Status: order.StatusPendingPayment, Payment: order.PayPromptPay, TotalSatang: 15050}
	got := a.withQR(waiting)
	if !strings.Contains(got.PayQR, "5406150.50") {
		t.Fatalf("QR must carry the order total (150.50), got %q", got.PayQR)
	}

	for name, o := range map[string]order.Order{
		"already paid":  {Status: order.StatusConfirmed, Payment: order.PayPromptPay, TotalSatang: 100},
		"pay at pickup": {Status: order.StatusPendingPayment, Payment: order.PayAtPickup, TotalSatang: 100},
		"expired":       {Status: order.StatusExpired, Payment: order.PayPromptPay, TotalSatang: 100},
	} {
		if q := a.withQR(o).PayQR; q != "" {
			t.Errorf("%s: no QR expected, got %q", name, q)
		}
	}
	if q := testAPI("").withQR(waiting).PayQR; q != "" {
		t.Errorf("no QR expected when PromptPay is off, got %q", q)
	}
}
