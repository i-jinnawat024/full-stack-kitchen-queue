package store

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"slices"
	"time"

	"github.com/jackc/pgx/v5"

	"lineorder/internal/order"
)

// CreateOrder validates the cart, reserves daily stock and stores the order in
// one transaction. The bool is true when a new order was created, and false
// when the idempotency key matched an order that already exists (a retried
// or double-tapped request), in which case that order is returned.
func (s *Store) CreateOrder(ctx context.Context, in order.CreateInput) (order.Order, bool, error) {
	if err := order.ValidateCart(in.Lines, in.Note); err != nil {
		return order.Order{}, false, err
	}
	if in.PickupAt.IsZero() {
		return order.Order{}, false, &order.ValidationError{Msg: "กรุณาเลือกเวลารับอาหาร"}
	}

	// Fast path: this exact request was already handled.
	if o, err := s.orderByIdempotencyKey(ctx, in.LineUserID, in.IdempotencyKey); err == nil {
		return o, false, nil
	} else if !errors.Is(err, order.ErrNotFound) {
		return order.Order{}, false, err
	}

	var id string
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		var err error
		id, err = s.insertOrder(ctx, tx, in)
		return err
	})
	// Two identical requests can both pass the fast path at the same moment.
	// The unique constraint lets only one insert win; the loser's transaction
	// rolls back (stock included) and it returns the winner's order.
	if isUniqueViolation(err, "orders_idempotency_uniq") {
		o, err := s.orderByIdempotencyKey(ctx, in.LineUserID, in.IdempotencyKey)
		return o, false, err
	}
	if err != nil {
		return order.Order{}, false, err
	}
	o, err := s.GetOrder(ctx, id)
	return o, true, err
}

// reserveStockSQL adds qty to today's sold count only if it stays within the
// limit (NULL = no limit, just count, so a limit the owner sets at noon already
// knows the morning's sales). It is one atomic statement, so 50 customers racing for the last 10
// plates can never oversell: the row lock makes them take turns, and the
// WHERE clause refuses anyone who would go over.
const reserveStockSQL = `
INSERT INTO menu_daily_sales (menu_item_id, sale_date, sold)
VALUES ($1, $2::date, $3)
ON CONFLICT (menu_item_id, sale_date)
DO UPDATE SET sold = menu_daily_sales.sold + EXCLUDED.sold
WHERE $4::int IS NULL OR menu_daily_sales.sold + EXCLUDED.sold <= $4::int
RETURNING sold`

// reserveSlotSQL is the same idea as reserveStockSQL, one row per 15-minute
// slot. The caller has already checked that one order alone fits in a slot,
// because the WHERE clause only guards the update path, not a first insert.
const reserveSlotSQL = `
INSERT INTO slot_loads (slot_start, load) VALUES ($1, $2)
ON CONFLICT (slot_start)
DO UPDATE SET load = slot_loads.load + EXCLUDED.load
WHERE slot_loads.load + EXCLUDED.load <= $3
RETURNING load`

func (s *Store) insertOrder(ctx context.Context, tx pgx.Tx, in order.CreateInput) (string, error) {
	saleDate := s.today()

	settings, err := readSettings(ctx, tx)
	if err != nil {
		return "", err
	}
	if !settings.AcceptingOrders {
		return "", &order.ClosedError{}
	}
	pickup, ok := settings.FindSlot(s.now(), s.loc, in.PickupAt)
	if !ok {
		return "", &order.SlotUnavailableError{}
	}

	method := in.Payment
	if method == "" {
		method = order.PayAtPickup
	}
	if !method.Valid() {
		return "", &order.ValidationError{Msg: "วิธีชำระเงินไม่ถูกต้อง"}
	}
	var payWithinSecs float64 // 0 = no deadline
	if method == order.PayPromptPay {
		if in.PayWithin <= 0 {
			return "", errors.New("PromptPay order without a payment deadline")
		}
		payWithinSecs = in.PayWithin.Seconds()
		// Count and insert as one step per customer. The advisory lock makes
		// two simultaneous taps from the same person take turns, so the limit
		// is exact. It is released when the transaction ends.
		if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtext($1))`, "unpaid:"+in.LineUserID); err != nil {
			return "", err
		}
		var waiting int
		if err := tx.QueryRow(ctx, `SELECT count(*) FROM orders WHERE line_user_id = $1 AND status = $2`,
			in.LineUserID, string(order.StatusPendingPayment)).Scan(&waiting); err != nil {
			return "", err
		}
		if waiting >= order.MaxUnpaidOrders {
			return "", &order.TooManyUnpaidError{}
		}
	}

	ids := make([]int64, 0, len(in.Lines))
	for _, l := range in.Lines {
		ids = append(ids, l.MenuItemID)
	}
	rows, err := tx.Query(ctx, `
		SELECT id, name, price_satang, is_available AND deleted_at IS NULL, prep_load, daily_limit, options
		FROM menu_items WHERE id = ANY($1)`, ids)
	if err != nil {
		return "", err
	}
	menuList, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (order.MenuItem, error) {
		var m order.MenuItem
		err := row.Scan(&m.ID, &m.Name, &m.PriceSatang, &m.IsAvailable, &m.PrepLoad, &m.DailyLimit, &m.Options)
		return m, err
	})
	if err != nil {
		return "", err
	}
	menu := make(map[int64]order.MenuItem, len(menuList))
	for _, m := range menuList {
		menu[m.ID] = m
	}

	// Price every line from the database. Never trust a price from the client.
	items := make([]order.Item, 0, len(in.Lines))
	qtyByItem := map[int64]int{}
	var total int64
	var load int // kitchen load units this order needs from its slot
	for _, l := range in.Lines {
		m, ok := menu[l.MenuItemID]
		if !ok {
			return "", &order.ValidationError{Msg: "ไม่พบเมนูที่เลือก"}
		}
		if !m.IsAvailable {
			return "", &order.SoldOutError{ItemName: m.Name}
		}
		opts, err := order.NormalizeOptions(l.Options, m.Options, m.Name)
		if err != nil {
			return "", err
		}
		items = append(items, order.Item{
			MenuItemID: m.ID, Name: m.Name, PriceSatang: m.PriceSatang, Qty: l.Qty, Options: opts,
		})
		qtyByItem[m.ID] += l.Qty
		total += m.PriceSatang * int64(l.Qty)
		load += m.PrepLoad * l.Qty
	}

	if in.ExpectedTotal != nil && *in.ExpectedTotal != total {
		return "", &order.PriceChangedError{}
	}

	// Reserve stock in ascending id order. Every transaction locks rows in the
	// same order, so two orders for the same dishes can never deadlock.
	for _, id := range slices.Sorted(maps.Keys(qtyByItem)) {
		m := menu[id]
		qty := qtyByItem[id]
		if m.DailyLimit != nil && qty > *m.DailyLimit {
			return "", &order.SoldOutError{ItemName: m.Name}
		}
		var sold int
		err := tx.QueryRow(ctx, reserveStockSQL, id, saleDate, qty, m.DailyLimit).Scan(&sold)
		if errors.Is(err, pgx.ErrNoRows) {
			return "", &order.SoldOutError{ItemName: m.Name}
		}
		if err != nil {
			return "", err
		}
	}

	// Then the pickup slot. Lock order is always: dish stock rows (by id),
	// then the slot row, then the daily counter. A fixed order means two
	// transactions can wait on each other but never deadlock.
	if load > 0 {
		if load > settings.SlotCapacity {
			return "", &order.ValidationError{Msg: "ออเดอร์ใหญ่เกินกว่าที่ครัวทำได้ใน 1 ช่วง กรุณาแยกสั่งเป็นหลายเวลา"}
		}
		var booked int
		err := tx.QueryRow(ctx, reserveSlotSQL, pickup, load, settings.SlotCapacity).Scan(&booked)
		if errors.Is(err, pgx.ErrNoRows) {
			return "", &order.SlotFullError{}
		}
		if err != nil {
			return "", err
		}
	}

	// Every order of the day updates this one row, so order creation is
	// serialized here. That is fine for one shop (a few orders per second at
	// most) and a good thing to measure when you load test.
	var no int
	err = tx.QueryRow(ctx, `
		INSERT INTO daily_counters (sale_date, last_no) VALUES ($1::date, 1)
		ON CONFLICT (sale_date) DO UPDATE SET last_no = daily_counters.last_no + 1
		RETURNING last_no`, saleDate).Scan(&no)
	if err != nil {
		return "", err
	}

	var id string
	err = tx.QueryRow(ctx, `
		INSERT INTO orders (order_no, sale_date, line_user_id, status, total_satang, note,
		                    idempotency_key, pickup_at, slot_load, payment_method, pay_by)
		VALUES ($1, $2::date, $3, $4, $5, $6, $7, $8, $9, $10,
		        CASE WHEN $11::float8 > 0 THEN now() + make_interval(secs => $11::float8) END)
		RETURNING id::text`,
		fmt.Sprintf("%03d", no), saleDate, in.LineUserID, string(order.InitialStatusFor(method)),
		total, in.Note, in.IdempotencyKey, pickup, load, string(method), payWithinSecs).Scan(&id)
	if err != nil {
		return "", err
	}

	// A batch sends all inserts in one network round trip.
	batch := &pgx.Batch{}
	for i, it := range items {
		batch.Queue(`
			INSERT INTO order_items (order_id, line_no, menu_item_id, name_snapshot, price_snapshot, qty, options)
			VALUES ($1::uuid, $2, $3, $4, $5, $6, $7)`,
			id, i+1, it.MenuItemID, it.Name, it.PriceSatang, it.Qty, it.Options)
	}
	batch.Queue(`INSERT INTO order_events (order_id, from_status, to_status, actor) VALUES ($1::uuid, NULL, $2, $3)`,
		id, string(order.InitialStatusFor(method)), string(order.ActorCustomer))
	if err := tx.SendBatch(ctx, batch).Close(); err != nil {
		return "", err
	}
	return id, nil
}

// Transition moves an order to a new status, enforcing the state machine and
// who may do what. Related writes (audit event, stock release, LINE message)
// happen in the same transaction, so they all happen or none do.
func (s *Store) Transition(ctx context.Context, id string, to order.Status, actor order.Actor) (order.Order, error) {
	if !to.Valid() {
		return order.Order{}, order.ErrInvalidTransition
	}
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		var from, owner, orderNo, saleDate, payment string
		var pickupAt time.Time
		var slotLoad int
		// FOR UPDATE locks the row: if the cook taps "ready" while the
		// customer taps "cancel", one waits for the other and then sees the
		// new status, so only one of them succeeds.
		err := tx.QueryRow(ctx, `
			SELECT status, line_user_id, order_no, sale_date::text, pickup_at, slot_load, payment_method
			FROM orders WHERE id = $1::uuid FOR UPDATE`, id).
			Scan(&from, &owner, &orderNo, &saleDate, &pickupAt, &slotLoad, &payment)
		if errors.Is(err, pgx.ErrNoRows) {
			return order.ErrNotFound
		}
		if err != nil {
			return err
		}
		fromStatus := order.Status(from)

		if actor.Kind == order.ActorCustomer {
			if actor.LineUserID != owner {
				return order.ErrNotFound // do not reveal that someone else's order exists
			}
			if to != order.StatusCancelled || !order.CustomerMayCancel(fromStatus, order.PaymentMethod(payment)) {
				return order.ErrInvalidTransition
			}
		}
		if !order.CanTransition(fromStatus, to) {
			return order.ErrInvalidTransition
		}

		// Leaving PENDING_PAYMENT for CONFIRMED means the shop saw the money.
		// Whatever the new status, the payment deadline no longer applies.
		// A shop that acts on an order has clearly seen it.
		if _, err := tx.Exec(ctx, `
			UPDATE orders SET status = $2, updated_at = now(), pay_by = NULL,
			       paid_at = CASE WHEN status = 'PENDING_PAYMENT' AND $2 = 'CONFIRMED' THEN now() ELSE paid_at END,
			       seen_at = CASE WHEN $3 THEN COALESCE(seen_at, now()) ELSE seen_at END
			WHERE id = $1::uuid`, id, string(to), actor.Kind == order.ActorShop); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `
			INSERT INTO order_events (order_id, from_status, to_status, actor)
			VALUES ($1::uuid, $2, $3, $4)`, id, from, string(to), string(actor.Kind)); err != nil {
			return err
		}
		if to.ReleasesStock() {
			// Lock the stock rows in id order first, exactly like CreateOrder.
			// A single UPDATE over several rows locks them in whatever order
			// the query planner happens to pick, which Postgres does not
			// promise. Making the order explicit means a future plan change
			// cannot turn two concurrent cancels into a deadlock. (Defensive:
			// I could not make the old form deadlock in a test.)
			if _, err := tx.Exec(ctx, `
				SELECT 1 FROM menu_daily_sales
				WHERE sale_date = $2::date
				  AND menu_item_id IN (SELECT menu_item_id FROM order_items WHERE order_id = $1::uuid)
				ORDER BY menu_item_id FOR UPDATE`, id, saleDate); err != nil {
				return err
			}
			if _, err := tx.Exec(ctx, `
				UPDATE menu_daily_sales m SET sold = GREATEST(m.sold - x.qty, 0)
				FROM (SELECT menu_item_id, SUM(qty) AS qty FROM order_items
				      WHERE order_id = $1::uuid GROUP BY menu_item_id) x
				WHERE m.menu_item_id = x.menu_item_id AND m.sale_date = $2::date`,
				id, saleDate); err != nil {
				return err
			}
			if slotLoad > 0 {
				if _, err := tx.Exec(ctx, `
					UPDATE slot_loads SET load = GREATEST(load - $2, 0) WHERE slot_start = $1`,
					pickupAt, slotLoad); err != nil {
					return err
				}
			}
		}
		if msg := order.NotificationFor(to, orderNo, actor); msg != "" {
			if _, err := tx.Exec(ctx, `
				INSERT INTO notifications (order_id, line_user_id, message) VALUES ($1::uuid, $2, $3)`,
				id, owner, msg); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return order.Order{}, err
	}
	return s.GetOrder(ctx, id)
}

// MarkSeen records that the shop acknowledged an order. Repeating it keeps the
// first time, so two tablets tapping at once is harmless.
func (s *Store) MarkSeen(ctx context.Context, id string) (order.Order, error) {
	if _, err := s.pool.Exec(ctx, `
		UPDATE orders SET seen_at = now() WHERE id = $1::uuid AND seen_at IS NULL`, id); err != nil {
		return order.Order{}, err
	}
	return s.GetOrder(ctx, id)
}

const orderColumns = `o.id::text, o.order_no, o.line_user_id, o.status, o.total_satang, o.note, o.pickup_at, o.payment_method, o.pay_by, o.paid_at, o.seen_at, o.created_at, o.updated_at`

func (s *Store) GetOrder(ctx context.Context, id string) (order.Order, error) {
	return s.oneOrder(ctx, `WHERE o.id = $1::uuid`, id)
}

func (s *Store) orderByIdempotencyKey(ctx context.Context, userID, key string) (order.Order, error) {
	return s.oneOrder(ctx, `WHERE o.line_user_id = $1 AND o.idempotency_key = $2`, userID, key)
}

func (s *Store) ListOrdersForUser(ctx context.Context, userID string, limit int) ([]order.Order, error) {
	return s.queryOrders(ctx, s.pool, `WHERE o.line_user_id = $1 ORDER BY o.created_at DESC LIMIT $2`, userID, limit)
}

// ListActiveOrders is what the kitchen board shows, oldest first.
func (s *Store) ListActiveOrders(ctx context.Context) ([]order.Order, error) {
	statuses := make([]string, len(order.ActiveStatuses))
	for i, st := range order.ActiveStatuses {
		statuses[i] = string(st)
	}
	return s.queryOrders(ctx, s.pool, `WHERE o.status = ANY($1) ORDER BY o.pickup_at, o.created_at`, statuses)
}

// StalePendingOrderIDs lists PromptPay orders still unpaid after their
// deadline, for the expirer. The deadline is stored on the order when it is
// placed, so changing PENDING_PAYMENT_TTL never shortens an order already
// waiting.
func (s *Store) StalePendingOrderIDs(ctx context.Context) ([]string, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT id::text FROM orders
		WHERE status = $1 AND pay_by < now()
		ORDER BY pay_by LIMIT 100`, string(order.StatusPendingPayment))
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowTo[string])
}

func (s *Store) oneOrder(ctx context.Context, where string, args ...any) (order.Order, error) {
	list, err := s.queryOrders(ctx, s.pool, where, args...)
	if err != nil {
		return order.Order{}, err
	}
	if len(list) == 0 {
		return order.Order{}, order.ErrNotFound
	}
	return list[0], nil
}

// queryOrders loads orders and then all their items in a second query
// (two queries total, not 1 + N), and stitches them together in Go.
func (s *Store) queryOrders(ctx context.Context, q querier, where string, args ...any) ([]order.Order, error) {
	rows, err := q.Query(ctx, `SELECT `+orderColumns+` FROM orders o `+where, args...)
	if err != nil {
		return nil, err
	}
	orders, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (order.Order, error) {
		var o order.Order
		var status, payment string
		err := row.Scan(&o.ID, &o.OrderNo, &o.LineUserID, &status, &o.TotalSatang, &o.Note, &o.PickupAt,
			&payment, &o.PayBy, &o.PaidAt, &o.SeenAt, &o.CreatedAt, &o.UpdatedAt)
		o.Status = order.Status(status)
		o.Payment = order.PaymentMethod(payment)
		o.Items = []order.Item{}
		return o, err
	})
	if err != nil || len(orders) == 0 {
		return orders, err
	}

	ids := make([]string, len(orders))
	byID := make(map[string]*order.Order, len(orders))
	for i := range orders {
		ids[i] = orders[i].ID
		byID[orders[i].ID] = &orders[i]
	}
	itemRows, err := q.Query(ctx, `
		SELECT order_id::text, menu_item_id, name_snapshot, price_snapshot, qty, options
		FROM order_items WHERE order_id = ANY($1::uuid[]) ORDER BY order_id, line_no`, ids)
	if err != nil {
		return nil, err
	}
	defer itemRows.Close()
	for itemRows.Next() {
		var orderID string
		var it order.Item
		if err := itemRows.Scan(&orderID, &it.MenuItemID, &it.Name, &it.PriceSatang, &it.Qty, &it.Options); err != nil {
			return nil, err
		}
		if o := byID[orderID]; o != nil {
			o.Items = append(o.Items, it)
		}
	}
	return orders, itemRows.Err()
}
