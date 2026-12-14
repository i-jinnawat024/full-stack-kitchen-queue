package store

// These tests need a real Postgres, because what they check (locks, unique
// constraints, SKIP LOCKED) only exists in the database. Run them with:
//
//	make test-integration
//
// Without TEST_DATABASE_URL they are skipped.

import (
	"context"
	"errors"
	"fmt"
	"os"
	"sync"
	"testing"
	"time"

	"lineorder/internal/order"
)

func testStore(t *testing.T) *Store {
	t.Helper()
	url := os.Getenv("TEST_DATABASE_URL")
	if url == "" {
		t.Skip("set TEST_DATABASE_URL to run Postgres integration tests")
	}
	ctx := context.Background()
	loc, _ := time.LoadLocation("Asia/Bangkok")
	s, err := New(ctx, url, loc)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.Close)
	if err := s.Migrate(ctx); err != nil {
		t.Fatal(err)
	}
	_, err = s.pool.Exec(ctx, `TRUNCATE menu_items, menu_daily_sales, daily_counters, orders,
		order_items, order_events, notifications, processed_webhook_events RESTART IDENTITY CASCADE`)
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func addMenuItem(t *testing.T, s *Store, name string, price int64, limit *int) int64 {
	t.Helper()
	var id int64
	err := s.pool.QueryRow(context.Background(), `
		INSERT INTO menu_items (name, price_satang, daily_limit, options)
		VALUES ($1, $2, $3, '{"ไม่เผ็ด"}') RETURNING id`, name, price, limit).Scan(&id)
	if err != nil {
		t.Fatal(err)
	}
	return id
}

func ptr[T any](v T) *T { return &v }

func cart(itemID int64, qty int) []order.CartLine {
	return []order.CartLine{{MenuItemID: itemID, Qty: qty}}
}

// The headline test: 50 customers race for 10 plates. Exactly 10 must win.
func TestDailyLimitHoldsUnderConcurrency(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	itemID := addMenuItem(t, s, "ต้มยำกุ้ง", 9000, ptr(10))

	const customers = 50
	var wg sync.WaitGroup
	var mu sync.Mutex
	won, soldOut := 0, 0
	for i := range customers {
		wg.Go(func() {
			_, created, err := s.CreateOrder(ctx, order.CreateInput{
				LineUserID:     fmt.Sprintf("U%d", i),
				IdempotencyKey: fmt.Sprintf("key-%d", i),
				Lines:          cart(itemID, 1),
			})
			mu.Lock()
			defer mu.Unlock()
			var so *order.SoldOutError
			switch {
			case err == nil && created:
				won++
			case errors.As(err, &so):
				soldOut++
			default:
				t.Errorf("unexpected result: created=%v err=%v", created, err)
			}
		})
	}
	wg.Wait()

	if won != 10 || soldOut != 40 {
		t.Fatalf("want 10 orders and 40 sold out, got %d and %d", won, soldOut)
	}
	menu, err := s.ListMenu(ctx, false)
	if err != nil {
		t.Fatal(err)
	}
	if menu[0].SoldToday != 10 || *menu[0].Remaining != 0 {
		t.Fatalf("want sold 10 remaining 0, got sold %d remaining %d", menu[0].SoldToday, *menu[0].Remaining)
	}
}

// A customer double-taps "order" (or the network retries): 20 identical
// requests at once must produce exactly one order.
func TestIdempotentCreateUnderConcurrency(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	itemID := addMenuItem(t, s, "กะเพราหมูกรอบ", 6000, ptr(100))

	in := order.CreateInput{LineUserID: "U1", IdempotencyKey: "same-key", Lines: cart(itemID, 2)}
	var wg sync.WaitGroup
	var mu sync.Mutex
	ids := map[string]bool{}
	createdCount := 0
	for range 20 {
		wg.Go(func() {
			o, created, err := s.CreateOrder(ctx, in)
			if err != nil {
				t.Error(err)
				return
			}
			mu.Lock()
			defer mu.Unlock()
			ids[o.ID] = true
			if created {
				createdCount++
			}
		})
	}
	wg.Wait()

	if len(ids) != 1 || createdCount != 1 {
		t.Fatalf("want 1 order created once, got %d ids, created %d times", len(ids), createdCount)
	}
	menu, _ := s.ListMenu(ctx, false)
	if menu[0].SoldToday != 2 {
		t.Fatalf("stock must be reserved once (2), got %d", menu[0].SoldToday)
	}
}

func TestCancelReleasesStock(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	itemID := addMenuItem(t, s, "ข้าวมันไก่", 5000, ptr(1))

	a, _, err := s.CreateOrder(ctx, order.CreateInput{LineUserID: "UA", IdempotencyKey: "a-1", Lines: cart(itemID, 1)})
	if err != nil {
		t.Fatal(err)
	}
	var so *order.SoldOutError
	if _, _, err := s.CreateOrder(ctx, order.CreateInput{LineUserID: "UB", IdempotencyKey: "b-1", Lines: cart(itemID, 1)}); !errors.As(err, &so) {
		t.Fatalf("second order should be sold out, got %v", err)
	}
	if _, err := s.Transition(ctx, a.ID, order.StatusCancelled, order.Actor{Kind: order.ActorCustomer, LineUserID: "UA"}); err != nil {
		t.Fatal(err)
	}
	if _, _, err := s.CreateOrder(ctx, order.CreateInput{LineUserID: "UB", IdempotencyKey: "b-2", Lines: cart(itemID, 1)}); err != nil {
		t.Fatalf("after cancel the plate should be free again, got %v", err)
	}
}

func TestCustomerCannotTouchSomeoneElsesOrder(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	itemID := addMenuItem(t, s, "ผัดไทย", 6000, nil)
	o, _, err := s.CreateOrder(ctx, order.CreateInput{LineUserID: "UA", IdempotencyKey: "a-1", Lines: cart(itemID, 1)})
	if err != nil {
		t.Fatal(err)
	}
	_, err = s.Transition(ctx, o.ID, order.StatusCancelled, order.Actor{Kind: order.ActorCustomer, LineUserID: "UB"})
	if !errors.Is(err, order.ErrNotFound) {
		t.Fatalf("want ErrNotFound, got %v", err)
	}
}

func TestPricesComeFromDatabaseAndOptionsAreChecked(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	itemID := addMenuItem(t, s, "กะเพรา", 6000, nil)

	o, _, err := s.CreateOrder(ctx, order.CreateInput{LineUserID: "UA", IdempotencyKey: "a-1",
		Lines: []order.CartLine{{MenuItemID: itemID, Qty: 3, Options: []string{"ไม่เผ็ด"}}}})
	if err != nil {
		t.Fatal(err)
	}
	if o.TotalSatang != 18000 || o.OrderNo != "001" || o.Status != order.InitialStatus {
		t.Fatalf("unexpected order %+v", o)
	}
	var ve *order.ValidationError
	_, _, err = s.CreateOrder(ctx, order.CreateInput{LineUserID: "UA", IdempotencyKey: "a-2",
		Lines: []order.CartLine{{MenuItemID: itemID, Qty: 1, Options: []string{"ฟรี"}}}})
	if !errors.As(err, &ve) {
		t.Fatalf("unknown option should be rejected, got %v", err)
	}
}

func TestReadyQueuesOneNotification(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	itemID := addMenuItem(t, s, "กะเพรา", 6000, nil)
	o, _, err := s.CreateOrder(ctx, order.CreateInput{LineUserID: "UA", IdempotencyKey: "a-1", Lines: cart(itemID, 1)})
	if err != nil {
		t.Fatal(err)
	}
	shop := order.Actor{Kind: order.ActorShop}
	if _, err := s.Transition(ctx, o.ID, order.StatusReady, shop); !errors.Is(err, order.ErrInvalidTransition) {
		t.Fatalf("CONFIRMED -> READY must skip nothing, got %v", err)
	}
	for _, st := range []order.Status{order.StatusPreparing, order.StatusReady} {
		if _, err := s.Transition(ctx, o.ID, st, shop); err != nil {
			t.Fatal(err)
		}
	}
	n, err := s.ClaimNotification(ctx, time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	if n.LineUserID != "UA" || n.Attempts != 1 {
		t.Fatalf("unexpected notification %+v", n)
	}
	if _, err := s.ClaimNotification(ctx, time.Minute); !errors.Is(err, ErrNoJob) {
		t.Fatalf("a leased job must not be claimed twice, got %v", err)
	}
}
