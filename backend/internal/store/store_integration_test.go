package store

// These tests need a real Postgres, because what they check (locks, unique
// constraints, SKIP LOCKED) only exists in the database. Run them with:
//
//	make test-integration
//
// Without TEST_DATABASE_URL they are skipped.
//
// The store's clock is frozen at 11:00 on 14 Dec 2026 (shop time), so slot
// rules behave the same whenever the tests run. With the default settings the
// first slot a customer can still pick is 11:15 (lead time 10 minutes).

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
	loc, err := time.LoadLocation("Asia/Bangkok")
	if err != nil {
		t.Fatal(err)
	}
	s, err := New(ctx, url, loc)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.Close)
	if err := s.Migrate(ctx); err != nil {
		t.Fatal(err)
	}
	s.now = func() time.Time { return time.Date(2026, 12, 14, 11, 0, 0, 0, loc) }

	_, err = s.pool.Exec(ctx, `TRUNCATE menu_items, menu_daily_sales, daily_counters, orders,
		order_items, order_events, notifications, processed_webhook_events, slot_loads
		RESTART IDENTITY CASCADE`)
	if err != nil {
		t.Fatal(err)
	}
	// Plenty of room by default; slot tests lower the capacity themselves.
	setSettings(t, s, true, 100)
	return s
}

func setSettings(t *testing.T, s *Store, accepting bool, capacity int) {
	t.Helper()
	if _, err := s.UpdateSettings(context.Background(), SettingsPatch{AcceptingOrders: &accepting, SlotCapacity: &capacity}); err != nil {
		t.Fatal(err)
	}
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

func setPrepLoad(t *testing.T, s *Store, itemID int64, load int) {
	t.Helper()
	if _, err := s.pool.Exec(context.Background(), `UPDATE menu_items SET prep_load = $2 WHERE id = $1`, itemID, load); err != nil {
		t.Fatal(err)
	}
}

func ptr[T any](v T) *T { return &v }

func cart(itemID int64, qty int) []order.CartLine {
	return []order.CartLine{{MenuItemID: itemID, Qty: qty}}
}

// slotAt returns today's slot starting at h:m (shop time).
func slotAt(s *Store, h, m int) time.Time {
	return time.Date(2026, 12, 14, h, m, 0, 0, s.loc)
}

// newOrder builds a valid input: one customer, one pickup slot at 12:00.
func newOrder(s *Store, user, key string, lines []order.CartLine) order.CreateInput {
	return order.CreateInput{LineUserID: user, IdempotencyKey: key, PickupAt: slotAt(s, 12, 0), Lines: lines}
}

func slotLoad(t *testing.T, s *Store, at time.Time) int {
	t.Helper()
	var load int
	err := s.pool.QueryRow(context.Background(), `SELECT COALESCE(MAX(load), 0) FROM slot_loads WHERE slot_start = $1`, at).Scan(&load)
	if err != nil {
		t.Fatal(err)
	}
	return load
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
			_, created, err := s.CreateOrder(ctx, newOrder(s, fmt.Sprintf("U%d", i), fmt.Sprintf("key-%d", i), cart(itemID, 1)))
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

// The Phase 1 headline: the kitchen can do 10 load units in the 12:00 slot.
// 30 customers each want 2 units for that slot. Exactly 5 may win.
func TestSlotCapacityHoldsUnderConcurrency(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	setSettings(t, s, true, 10)
	itemID := addMenuItem(t, s, "กะเพรา", 6000, nil)

	const customers = 30
	var wg sync.WaitGroup
	var mu sync.Mutex
	won, full := 0, 0
	for i := range customers {
		wg.Go(func() {
			_, created, err := s.CreateOrder(ctx, newOrder(s, fmt.Sprintf("U%d", i), fmt.Sprintf("key-%d", i), cart(itemID, 2)))
			mu.Lock()
			defer mu.Unlock()
			var sf *order.SlotFullError
			switch {
			case err == nil && created:
				won++
			case errors.As(err, &sf):
				full++
			default:
				t.Errorf("unexpected result: created=%v err=%v", created, err)
			}
		})
	}
	wg.Wait()

	if won != 5 || full != 25 {
		t.Fatalf("want 5 orders and 25 slot-full, got %d and %d", won, full)
	}
	if got := slotLoad(t, s, slotAt(s, 12, 0)); got != 10 {
		t.Fatalf("slot load = %d, want 10", got)
	}
	// Losers must not leave anything behind: no stray orders, no stray stock.
	var orders int
	s.pool.QueryRow(ctx, `SELECT count(*) FROM orders`).Scan(&orders)
	if orders != 5 {
		t.Fatalf("%d orders stored, want 5", orders)
	}

	_, slots, err := s.ListSlots(ctx, false)
	if err != nil {
		t.Fatal(err)
	}
	for _, sl := range slots {
		if sl.Start.Equal(slotAt(s, 12, 0)) && (sl.Available || sl.Remaining != 0) {
			t.Fatalf("12:00 should show as full, got %+v", sl)
		}
		if sl.Start.Equal(slotAt(s, 12, 15)) && (!sl.Available || sl.Remaining != 10) {
			t.Fatalf("12:15 should be untouched, got %+v", sl)
		}
	}
}

func TestSlotsAreIndependent(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	setSettings(t, s, true, 2)
	itemID := addMenuItem(t, s, "กะเพรา", 6000, nil)

	if _, _, err := s.CreateOrder(ctx, newOrder(s, "UA", "a-1", cart(itemID, 2))); err != nil {
		t.Fatal(err)
	}
	var sf *order.SlotFullError
	if _, _, err := s.CreateOrder(ctx, newOrder(s, "UB", "b-1", cart(itemID, 1))); !errors.As(err, &sf) {
		t.Fatalf("12:00 is full, want SlotFullError, got %v", err)
	}
	next := newOrder(s, "UB", "b-2", cart(itemID, 1))
	next.PickupAt = slotAt(s, 12, 15)
	if _, _, err := s.CreateOrder(ctx, next); err != nil {
		t.Fatalf("12:15 is empty and should accept the order, got %v", err)
	}
}

func TestCancelReleasesSlot(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	setSettings(t, s, true, 2)
	itemID := addMenuItem(t, s, "กะเพรา", 6000, nil)

	a, _, err := s.CreateOrder(ctx, newOrder(s, "UA", "a-1", cart(itemID, 2)))
	if err != nil {
		t.Fatal(err)
	}
	if got := slotLoad(t, s, slotAt(s, 12, 0)); got != 2 {
		t.Fatalf("load = %d, want 2", got)
	}
	if _, err := s.Transition(ctx, a.ID, order.StatusCancelled, order.Actor{Kind: order.ActorCustomer, LineUserID: "UA"}); err != nil {
		t.Fatal(err)
	}
	if got := slotLoad(t, s, slotAt(s, 12, 0)); got != 0 {
		t.Fatalf("cancel should free the slot, load = %d", got)
	}
	if _, _, err := s.CreateOrder(ctx, newOrder(s, "UB", "b-1", cart(itemID, 2))); err != nil {
		t.Fatalf("freed slot should accept a new order, got %v", err)
	}
}

// Drinks have prep_load 0: they need a pickup time but never use up kitchen room.
func TestDrinksDoNotUseSlotCapacity(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	setSettings(t, s, true, 1)
	tea := addMenuItem(t, s, "ชาไทยเย็น", 3500, nil)
	setPrepLoad(t, s, tea, 0)

	for i := range 5 {
		if _, _, err := s.CreateOrder(ctx, newOrder(s, "UA", fmt.Sprintf("tea-%d", i), cart(tea, 3))); err != nil {
			t.Fatalf("drink order %d: %v", i, err)
		}
	}
	if got := slotLoad(t, s, slotAt(s, 12, 0)); got != 0 {
		t.Fatalf("drinks reserved kitchen load %d, want 0", got)
	}
}

func TestPausedShopRefusesOrders(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	itemID := addMenuItem(t, s, "กะเพรา", 6000, nil)

	setSettings(t, s, false, 100)
	var closed *order.ClosedError
	if _, _, err := s.CreateOrder(ctx, newOrder(s, "UA", "a-1", cart(itemID, 1))); !errors.As(err, &closed) {
		t.Fatalf("want ClosedError while paused, got %v", err)
	}
	_, slots, _ := s.ListSlots(ctx, false)
	for _, sl := range slots {
		if sl.Available {
			t.Fatalf("slot %v offered while paused", sl.Start)
		}
	}
	setSettings(t, s, true, 100)
	if _, _, err := s.CreateOrder(ctx, newOrder(s, "UA", "a-2", cart(itemID, 1))); err != nil {
		t.Fatalf("after resume the order should go through, got %v", err)
	}
}

func TestPickupTimeIsChecked(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	itemID := addMenuItem(t, s, "กะเพรา", 6000, nil)

	unavailable := map[string]time.Time{
		"not on a slot boundary": slotAt(s, 12, 7),
		"already past":           slotAt(s, 10, 45),
		"starts right now":       slotAt(s, 11, 0),
		"after closing":          slotAt(s, 21, 0),
		"tomorrow":               slotAt(s, 12, 0).AddDate(0, 0, 1),
	}
	for name, at := range unavailable {
		in := newOrder(s, "UA", "k-"+name, cart(itemID, 1))
		in.PickupAt = at
		var su *order.SlotUnavailableError
		if _, _, err := s.CreateOrder(ctx, in); !errors.As(err, &su) {
			t.Errorf("%s: want SlotUnavailableError, got %v", name, err)
		}
	}

	in := newOrder(s, "UA", "k-none", cart(itemID, 1))
	in.PickupAt = time.Time{}
	var ve *order.ValidationError
	if _, _, err := s.CreateOrder(ctx, in); !errors.As(err, &ve) {
		t.Errorf("missing pickup time: want ValidationError, got %v", err)
	}

	// The earliest valid slot (lead time 10 min after 11:00) is 11:15.
	ok := newOrder(s, "UA", "k-ok", cart(itemID, 1))
	ok.PickupAt = slotAt(s, 11, 15)
	if _, _, err := s.CreateOrder(ctx, ok); err != nil {
		t.Fatalf("11:15 should be valid, got %v", err)
	}
}

// An order that could never fit in any slot gets a clear message, not "slot full".
func TestOrderBiggerThanWholeSlotIsRejected(t *testing.T) {
	s := testStore(t)
	setSettings(t, s, true, 3)
	itemID := addMenuItem(t, s, "กะเพรา", 6000, nil)

	var ve *order.ValidationError
	_, _, err := s.CreateOrder(context.Background(), newOrder(s, "UA", "a-1", cart(itemID, 4)))
	if !errors.As(err, &ve) {
		t.Fatalf("want ValidationError, got %v", err)
	}
}

// The shop lowers capacity while orders are booked: those orders stay, new
// ones are refused, and the slot never shows a negative remainder.
func TestLoweringCapacityKeepsExistingOrders(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	setSettings(t, s, true, 10)
	itemID := addMenuItem(t, s, "กะเพรา", 6000, nil)
	if _, _, err := s.CreateOrder(ctx, newOrder(s, "UA", "a-1", cart(itemID, 5))); err != nil {
		t.Fatal(err)
	}

	setSettings(t, s, true, 3)
	var sf *order.SlotFullError
	if _, _, err := s.CreateOrder(ctx, newOrder(s, "UB", "b-1", cart(itemID, 1))); !errors.As(err, &sf) {
		t.Fatalf("want SlotFullError, got %v", err)
	}
	_, slots, _ := s.ListSlots(ctx, true)
	for _, sl := range slots {
		if sl.Start.Equal(slotAt(s, 12, 0)) && (sl.Load != 5 || sl.Remaining != 0) {
			t.Fatalf("want load 5 remaining 0, got %+v", sl)
		}
	}
	if _, err := s.UpdateSettings(ctx, SettingsPatch{SlotCapacity: ptr(0)}); err == nil {
		t.Fatal("capacity 0 should be rejected")
	}
}

// Cancel many orders that share dishes (listed in opposite orders) all at
// once. Every cancel must succeed and give back exactly what it reserved, so
// the counters end at zero. This checks the release arithmetic under
// concurrency. It is not proof of the lock ordering in Transition: this test
// also passes with that ordering removed (the planner locks consistently on
// a table this small), so the ordering is defensive.
func TestConcurrentCancelsReleaseExactly(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	a := addMenuItem(t, s, "A", 5000, ptr(1000))
	b := addMenuItem(t, s, "B", 5000, ptr(1000))

	const n = 30
	ids := make([]string, n)
	for i := range n {
		lines := []order.CartLine{{MenuItemID: a, Qty: 1}, {MenuItemID: b, Qty: 1}}
		if i%2 == 1 {
			lines[0], lines[1] = lines[1], lines[0]
		}
		o, _, err := s.CreateOrder(ctx, newOrder(s, fmt.Sprintf("U%d", i), fmt.Sprintf("key-%d", i), lines))
		if err != nil {
			t.Fatal(err)
		}
		ids[i] = o.ID
	}

	var wg sync.WaitGroup
	for i, id := range ids {
		wg.Go(func() {
			actor := order.Actor{Kind: order.ActorCustomer, LineUserID: fmt.Sprintf("U%d", i)}
			if _, err := s.Transition(ctx, id, order.StatusCancelled, actor); err != nil {
				t.Errorf("cancel %d: %v", i, err)
			}
		})
	}
	wg.Wait()

	menu, _ := s.ListMenu(ctx, false)
	for _, m := range menu {
		if m.SoldToday != 0 {
			t.Errorf("%s: sold %d after cancelling everything, want 0", m.Name, m.SoldToday)
		}
	}
	if got := slotLoad(t, s, slotAt(s, 12, 0)); got != 0 {
		t.Errorf("slot load = %d after cancelling everything, want 0", got)
	}
}

// A customer double-taps "order" (or the network retries): 20 identical
// requests at once must produce exactly one order.
func TestIdempotentCreateUnderConcurrency(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	itemID := addMenuItem(t, s, "กะเพราหมูกรอบ", 6000, ptr(100))

	in := newOrder(s, "U1", "same-key", cart(itemID, 2))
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
	if got := slotLoad(t, s, slotAt(s, 12, 0)); got != 2 {
		t.Fatalf("slot must be reserved once (2), got %d", got)
	}
}

func TestCancelReleasesStock(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	itemID := addMenuItem(t, s, "ข้าวมันไก่", 5000, ptr(1))

	a, _, err := s.CreateOrder(ctx, newOrder(s, "UA", "a-1", cart(itemID, 1)))
	if err != nil {
		t.Fatal(err)
	}
	var so *order.SoldOutError
	if _, _, err := s.CreateOrder(ctx, newOrder(s, "UB", "b-1", cart(itemID, 1))); !errors.As(err, &so) {
		t.Fatalf("second order should be sold out, got %v", err)
	}
	if _, err := s.Transition(ctx, a.ID, order.StatusCancelled, order.Actor{Kind: order.ActorCustomer, LineUserID: "UA"}); err != nil {
		t.Fatal(err)
	}
	if _, _, err := s.CreateOrder(ctx, newOrder(s, "UB", "b-2", cart(itemID, 1))); err != nil {
		t.Fatalf("after cancel the plate should be free again, got %v", err)
	}
}

func TestCustomerCannotTouchSomeoneElsesOrder(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	itemID := addMenuItem(t, s, "ผัดไทย", 6000, nil)
	o, _, err := s.CreateOrder(ctx, newOrder(s, "UA", "a-1", cart(itemID, 1)))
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

	in := newOrder(s, "UA", "a-1", []order.CartLine{{MenuItemID: itemID, Qty: 3, Options: []string{"ไม่เผ็ด"}}})
	o, _, err := s.CreateOrder(ctx, in)
	if err != nil {
		t.Fatal(err)
	}
	if o.TotalSatang != 18000 || o.OrderNo != "001" || o.Status != order.InitialStatusFor(order.PayAtPickup) {
		t.Fatalf("unexpected order %+v", o)
	}
	if !o.PickupAt.Equal(slotAt(s, 12, 0)) {
		t.Fatalf("pickup_at = %v, want 12:00", o.PickupAt)
	}
	var ve *order.ValidationError
	bad := newOrder(s, "UA", "a-2", []order.CartLine{{MenuItemID: itemID, Qty: 1, Options: []string{"ฟรี"}}})
	if _, _, err = s.CreateOrder(ctx, bad); !errors.As(err, &ve) {
		t.Fatalf("unknown option should be rejected, got %v", err)
	}
}

// The kitchen sees orders in pickup order, not in the order they arrived.
func TestActiveOrdersSortedByPickupTime(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	itemID := addMenuItem(t, s, "กะเพรา", 6000, nil)
	for i, at := range []time.Time{slotAt(s, 13, 0), slotAt(s, 12, 0), slotAt(s, 12, 30)} {
		in := newOrder(s, "UA", fmt.Sprintf("k-%d", i), cart(itemID, 1))
		in.PickupAt = at
		if _, _, err := s.CreateOrder(ctx, in); err != nil {
			t.Fatal(err)
		}
	}
	list, err := s.ListActiveOrders(ctx)
	if err != nil {
		t.Fatal(err)
	}
	want := []time.Time{slotAt(s, 12, 0), slotAt(s, 12, 30), slotAt(s, 13, 0)}
	for i, o := range list {
		if !o.PickupAt.Equal(want[i]) {
			t.Fatalf("position %d pickup %v, want %v", i, o.PickupAt, want[i])
		}
	}
}

func TestReadyQueuesOneNotification(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	itemID := addMenuItem(t, s, "กะเพรา", 6000, nil)
	o, _, err := s.CreateOrder(ctx, newOrder(s, "UA", "a-1", cart(itemID, 1)))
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
