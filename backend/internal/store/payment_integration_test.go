package store

// Integration tests for Phase 2: paying by PromptPay. Same setup as the other
// store tests (real Postgres, frozen store clock). The payment deadline is the
// one thing that uses the database clock, so the tests move it with SQL
// instead of waiting 15 minutes.

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"testing"
	"time"

	"lineorder/internal/order"
)

const payWithin = 15 * time.Minute

func promptPayOrder(s *Store, user, key string, lines []order.CartLine) order.CreateInput {
	in := newOrder(s, user, key, lines)
	in.Payment = order.PayPromptPay
	in.PayWithin = payWithin
	return in
}

func notificationsFor(t *testing.T, s *Store, orderID string) []string {
	t.Helper()
	rows, err := s.pool.Query(context.Background(), `SELECT message FROM notifications WHERE order_id = $1::uuid ORDER BY id`, orderID)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var m string
		if err := rows.Scan(&m); err != nil {
			t.Fatal(err)
		}
		out = append(out, m)
	}
	return out
}

func soldToday(t *testing.T, s *Store, itemID int64) int {
	t.Helper()
	var n int
	err := s.pool.QueryRow(context.Background(), `SELECT COALESCE(SUM(sold), 0) FROM menu_daily_sales WHERE menu_item_id = $1`, itemID).Scan(&n)
	if err != nil {
		t.Fatal(err)
	}
	return n
}

func expireNow(t *testing.T, s *Store, orderID string) {
	t.Helper()
	if _, err := s.pool.Exec(context.Background(),
		`UPDATE orders SET pay_by = now() - interval '1 minute' WHERE id = $1::uuid`, orderID); err != nil {
		t.Fatal(err)
	}
}

func countWithStatus(t *testing.T, s *Store, st order.Status) int {
	t.Helper()
	var n int
	if err := s.pool.QueryRow(context.Background(), `SELECT count(*) FROM orders WHERE status = $1`, string(st)).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

func TestPromptPayOrderWaitsAndHoldsItsPlace(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	item := addMenuItem(t, s, "ผัดไทย", 8000, ptr(5))

	o, _, err := s.CreateOrder(ctx, promptPayOrder(s, "UA", "a-1", cart(item, 2)))
	if err != nil {
		t.Fatal(err)
	}
	if o.Status != order.StatusPendingPayment || o.Payment != order.PayPromptPay {
		t.Fatalf("want PENDING_PAYMENT/promptpay, got %s/%s", o.Status, o.Payment)
	}
	if o.PaidAt != nil || o.PayBy == nil {
		t.Fatalf("a waiting order has a deadline and no payment time: pay_by=%v paid_at=%v", o.PayBy, o.PaidAt)
	}
	if left := time.Until(*o.PayBy); left < 14*time.Minute || left > 15*time.Minute+time.Second {
		t.Fatalf("deadline should be about 15 minutes away, got %v", left)
	}
	// It already holds its dishes and its place in the kitchen queue.
	if got := soldToday(t, s, item); got != 2 {
		t.Fatalf("stock held = %d, want 2", got)
	}
	if got := slotLoad(t, s, slotAt(s, 12, 0)); got != 2 {
		t.Fatalf("slot load = %d, want 2", got)
	}

	// Paying at pickup is unchanged: confirmed at once, no deadline.
	c, _, err := s.CreateOrder(ctx, newOrder(s, "UB", "b-1", cart(item, 1)))
	if err != nil {
		t.Fatal(err)
	}
	if c.Status != order.StatusConfirmed || c.Payment != order.PayAtPickup || c.PayBy != nil {
		t.Fatalf("cash order = %s/%s pay_by=%v", c.Status, c.Payment, c.PayBy)
	}
}

func TestShopConfirmsPayment(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	item := addMenuItem(t, s, "ผัดไทย", 8000, nil)
	o, _, err := s.CreateOrder(ctx, promptPayOrder(s, "UA", "a-1", cart(item, 1)))
	if err != nil {
		t.Fatal(err)
	}

	// The customer cannot mark their own order as paid.
	if _, err := s.Transition(ctx, o.ID, order.StatusConfirmed, order.Actor{Kind: order.ActorCustomer, LineUserID: "UA"}); !errors.Is(err, order.ErrInvalidTransition) {
		t.Fatalf("customer confirming payment must be refused, got %v", err)
	}

	got, err := s.Transition(ctx, o.ID, order.StatusConfirmed, order.Actor{Kind: order.ActorShop})
	if err != nil {
		t.Fatal(err)
	}
	if got.Status != order.StatusConfirmed || got.PaidAt == nil || got.PayBy != nil {
		t.Fatalf("after confirm: status=%s paid_at=%v pay_by=%v", got.Status, got.PaidAt, got.PayBy)
	}
	if n := notificationsFor(t, s, o.ID); len(n) != 1 {
		t.Fatalf("customer should be told the money arrived, got %v", n)
	}
	// The money is in, so the customer can no longer cancel it by themselves.
	if _, err := s.Transition(ctx, o.ID, order.StatusCancelled, order.Actor{Kind: order.ActorCustomer, LineUserID: "UA"}); !errors.Is(err, order.ErrInvalidTransition) {
		t.Fatalf("customer cancelling a paid PromptPay order must be refused, got %v", err)
	}
	// And the order must now go through the normal kitchen flow.
	for _, st := range []order.Status{order.StatusPreparing, order.StatusReady, order.StatusPickedUp} {
		if _, err := s.Transition(ctx, o.ID, st, order.Actor{Kind: order.ActorShop}); err != nil {
			t.Fatalf("%s: %v", st, err)
		}
	}
}

func TestUnpaidOrderExpiresAndGivesEverythingBack(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	item := addMenuItem(t, s, "ข้าวมันไก่", 5000, ptr(1)) // one plate only
	slot := slotAt(s, 12, 0)

	o, _, err := s.CreateOrder(ctx, promptPayOrder(s, "UA", "a-1", cart(item, 1)))
	if err != nil {
		t.Fatal(err)
	}
	// Still inside its 15 minutes: the expirer must leave it alone.
	if ids, err := s.StalePendingOrderIDs(ctx); err != nil || len(ids) != 0 {
		t.Fatalf("fresh order listed as stale: %v %v", ids, err)
	}
	var so *order.SoldOutError
	if _, _, err := s.CreateOrder(ctx, newOrder(s, "UB", "b-1", cart(item, 1))); !errors.As(err, &so) {
		t.Fatalf("the plate is held, so UB must be sold out, got %v", err)
	}

	expireNow(t, s, o.ID)
	ids, err := s.StalePendingOrderIDs(ctx)
	if err != nil || len(ids) != 1 || ids[0] != o.ID {
		t.Fatalf("stale ids = %v err=%v, want [%s]", ids, err, o.ID)
	}
	got, err := s.Transition(ctx, o.ID, order.StatusExpired, order.Actor{Kind: order.ActorSystem})
	if err != nil {
		t.Fatal(err)
	}
	if got.Status != order.StatusExpired || got.PayBy != nil {
		t.Fatalf("after expiry: %s pay_by=%v", got.Status, got.PayBy)
	}
	if soldToday(t, s, item) != 0 || slotLoad(t, s, slot) != 0 {
		t.Fatalf("expiry must release stock and slot: sold=%d load=%d", soldToday(t, s, item), slotLoad(t, s, slot))
	}
	if _, _, err := s.CreateOrder(ctx, newOrder(s, "UB", "b-2", cart(item, 1))); err != nil {
		t.Fatalf("the freed plate should be sellable, got %v", err)
	}
	if n := notificationsFor(t, s, o.ID); len(n) != 1 {
		t.Fatalf("customer should be told it expired, got %v", n)
	}
	if ids, _ := s.StalePendingOrderIDs(ctx); len(ids) != 0 {
		t.Fatalf("expired order must leave the stale list, got %v", ids)
	}
}

// The shop confirms at the same moment the expirer fires. Exactly one wins, and
// whichever it is, stock and slot agree with the final status.
func TestConfirmRacingExpiryStaysConsistent(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	item := addMenuItem(t, s, "ผัดไทย", 8000, ptr(100)) // a limit, so stock is tracked and can be counted

	for round := range 20 {
		o, _, err := s.CreateOrder(ctx, promptPayOrder(s, fmt.Sprintf("U%d", round), fmt.Sprintf("k-%d", round), cart(item, 1)))
		if err != nil {
			t.Fatal(err)
		}
		expireNow(t, s, o.ID)

		var wg sync.WaitGroup
		errs := make([]error, 2)
		wg.Go(func() {
			_, errs[0] = s.Transition(ctx, o.ID, order.StatusConfirmed, order.Actor{Kind: order.ActorShop})
		})
		wg.Go(func() {
			_, errs[1] = s.Transition(ctx, o.ID, order.StatusExpired, order.Actor{Kind: order.ActorSystem})
		})
		wg.Wait()

		if (errs[0] == nil) == (errs[1] == nil) {
			t.Fatalf("round %d: exactly one must win, got confirm=%v expire=%v", round, errs[0], errs[1])
		}
		final, err := s.GetOrder(ctx, o.ID)
		if err != nil {
			t.Fatal(err)
		}
		wantStatus := order.StatusExpired
		if errs[0] == nil {
			wantStatus = order.StatusConfirmed
		}
		if final.Status != wantStatus {
			t.Fatalf("round %d: status %s does not match the winner (%s)", round, final.Status, wantStatus)
		}
	}
	// Confirmed orders keep their dish, expired ones gave it back: sold must
	// equal the confirmed count, with nothing leaked or released twice.
	confirmed := countWithStatus(t, s, order.StatusConfirmed)
	if got := soldToday(t, s, item); got != confirmed {
		t.Fatalf("sold today = %d but %d orders are confirmed: stock leaked or released twice", got, confirmed)
	}
	if got := slotLoad(t, s, slotAt(s, 12, 0)); got != confirmed {
		t.Fatalf("slot load = %d but %d orders are confirmed", got, confirmed)
	}
}

func TestUnpaidOrdersPerCustomerAreLimited(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	item := addMenuItem(t, s, "ผัดไทย", 8000, ptr(100)) // a limit, so stock is tracked and can be counted

	// Six taps at once from one customer, each a different cart (different key).
	var wg sync.WaitGroup
	var mu sync.Mutex
	ok, limited := 0, 0
	for i := range 6 {
		wg.Go(func() {
			_, _, err := s.CreateOrder(ctx, promptPayOrder(s, "UA", fmt.Sprintf("a-%d", i), cart(item, 1)))
			mu.Lock()
			defer mu.Unlock()
			var tm *order.TooManyUnpaidError
			switch {
			case err == nil:
				ok++
			case errors.As(err, &tm):
				limited++
			default:
				t.Errorf("unexpected error: %v", err)
			}
		})
	}
	wg.Wait()
	if ok != order.MaxUnpaidOrders || limited != 6-order.MaxUnpaidOrders {
		t.Fatalf("want %d accepted and %d refused, got %d and %d", order.MaxUnpaidOrders, 6-order.MaxUnpaidOrders, ok, limited)
	}
	if got := soldToday(t, s, item); got != order.MaxUnpaidOrders {
		t.Fatalf("refused orders must not keep stock: sold=%d", got)
	}

	// Other customers and pay-at-pickup orders are not affected.
	if _, _, err := s.CreateOrder(ctx, promptPayOrder(s, "UB", "b-1", cart(item, 1))); err != nil {
		t.Fatalf("another customer must not be limited: %v", err)
	}
	if _, _, err := s.CreateOrder(ctx, newOrder(s, "UA", "a-cash", cart(item, 1))); err != nil {
		t.Fatalf("pay-at-pickup must not count: %v", err)
	}
	// Cancelling one frees a place.
	list, err := s.ListOrdersForUser(ctx, "UA", 10)
	if err != nil {
		t.Fatal(err)
	}
	for _, o := range list {
		if o.Status == order.StatusPendingPayment {
			if _, err := s.Transition(ctx, o.ID, order.StatusCancelled, order.Actor{Kind: order.ActorCustomer, LineUserID: "UA"}); err != nil {
				t.Fatal(err)
			}
			break
		}
	}
	if _, _, err := s.CreateOrder(ctx, promptPayOrder(s, "UA", "a-again", cart(item, 1))); err != nil {
		t.Fatalf("after cancelling, ordering again must work: %v", err)
	}
}

func TestBadPaymentSettingsAreRejected(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	item := addMenuItem(t, s, "ผัดไทย", 8000, nil)

	in := newOrder(s, "UA", "a-1", cart(item, 1))
	in.Payment = "bitcoin"
	var ve *order.ValidationError
	if _, _, err := s.CreateOrder(ctx, in); !errors.As(err, &ve) {
		t.Fatalf("unknown payment method must be a validation error, got %v", err)
	}
	in = newOrder(s, "UA", "a-2", cart(item, 1))
	in.Payment = order.PayPromptPay // no PayWithin: a deadline-less PromptPay order would wait forever
	if _, _, err := s.CreateOrder(ctx, in); err == nil {
		t.Fatal("PromptPay without a deadline must be refused")
	}
	if got := soldToday(t, s, item); got != 0 {
		t.Fatalf("refused orders must not hold stock, sold=%d", got)
	}
}
