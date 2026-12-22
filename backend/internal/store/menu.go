package store

import (
	"context"
	"errors"
	"fmt"

	"github.com/jackc/pgx/v5"

	"lineorder/internal/order"
)

const menuSelect = `
SELECT m.id, m.name, m.price_satang, m.is_available, m.prep_load, m.daily_limit, m.options,
       m.sort_order, COALESCE(d.sold, 0), m.deleted_at IS NOT NULL
FROM menu_items m
LEFT JOIN menu_daily_sales d ON d.menu_item_id = m.id AND d.sale_date = $1::date`

func scanMenuItem(row pgx.CollectableRow) (order.MenuItem, error) {
	var m order.MenuItem
	err := row.Scan(&m.ID, &m.Name, &m.PriceSatang, &m.IsAvailable, &m.PrepLoad, &m.DailyLimit,
		&m.Options, &m.SortOrder, &m.SoldToday, &m.Deleted)
	if m.DailyLimit != nil {
		r := max(*m.DailyLimit-m.SoldToday, 0)
		m.Remaining = &r
	}
	return m, err
}

// ListMenu returns the menu with today's sales. With onlyAvailable it hides
// dishes the shop switched off or removed.
func (s *Store) ListMenu(ctx context.Context, onlyAvailable bool) ([]order.MenuItem, error) {
	rows, err := s.pool.Query(ctx,
		menuSelect+` WHERE ($2::bool = false OR (m.is_available AND m.deleted_at IS NULL)) ORDER BY m.sort_order, m.id`,
		s.today(), onlyAvailable)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, scanMenuItem)
}

func (s *Store) getMenuItem(ctx context.Context, id int64) (order.MenuItem, error) {
	rows, err := s.pool.Query(ctx, menuSelect+` WHERE m.id = $2`, s.today(), id)
	if err != nil {
		return order.MenuItem{}, err
	}
	m, err := pgx.CollectExactlyOneRow(rows, scanMenuItem)
	if errors.Is(err, pgx.ErrNoRows) {
		return order.MenuItem{}, order.ErrNotFound
	}
	return m, err
}

// changeMenuItem runs an UPDATE whose $1 is the dish id and returns the dish.
func (s *Store) changeMenuItem(ctx context.Context, sql string, id int64, args ...any) (order.MenuItem, error) {
	tag, err := s.pool.Exec(ctx, sql, append([]any{id}, args...)...)
	if err != nil {
		return order.MenuItem{}, err
	}
	if tag.RowsAffected() == 0 {
		return order.MenuItem{}, order.ErrNotFound
	}
	return s.getMenuItem(ctx, id)
}

func (s *Store) SetMenuAvailability(ctx context.Context, id int64, available bool) (order.MenuItem, error) {
	return s.changeMenuItem(ctx, `UPDATE menu_items SET is_available = $2 WHERE id = $1 AND deleted_at IS NULL`, id, available)
}

// checkMenuInput also refuses a dish that needs more kitchen effort than one
// slot has: it would be on the menu but nobody could ever order it.
func (s *Store) checkMenuInput(ctx context.Context, in order.MenuInput) (order.MenuInput, error) {
	in, err := in.Normalize()
	if err != nil {
		return in, err
	}
	settings, err := readSettings(ctx, s.pool)
	if err != nil {
		return in, err
	}
	if in.PrepLoad > settings.SlotCapacity {
		return in, &order.ValidationError{Msg: fmt.Sprintf("เมนูนี้ใช้แรงครัวมากกว่าความจุต่อช่วง (%d) ลูกค้าจะสั่งไม่ได้", settings.SlotCapacity)}
	}
	return in, nil
}

// CreateMenuItem adds a dish at the end of the menu, on sale at once.
func (s *Store) CreateMenuItem(ctx context.Context, in order.MenuInput) (order.MenuItem, error) {
	in, err := s.checkMenuInput(ctx, in)
	if err != nil {
		return order.MenuItem{}, err
	}
	var id int64
	err = s.pool.QueryRow(ctx, `
		INSERT INTO menu_items (name, price_satang, options, daily_limit, prep_load, sort_order)
		VALUES ($1, $2, $3, $4, $5, (SELECT COALESCE(MAX(sort_order), 0) + 1 FROM menu_items))
		RETURNING id`, in.Name, in.PriceSatang, in.Options, in.DailyLimit, in.PrepLoad).Scan(&id)
	if err != nil {
		return order.MenuItem{}, err
	}
	return s.getMenuItem(ctx, id)
}

// UpdateMenuItem changes a dish. Orders already placed keep the name and price
// they were made with (order_items holds a copy). It leaves is_available
// alone, so saving an open form cannot undo "sold out" pressed in the kitchen.
func (s *Store) UpdateMenuItem(ctx context.Context, id int64, in order.MenuInput) (order.MenuItem, error) {
	in, err := s.checkMenuInput(ctx, in)
	if err != nil {
		return order.MenuItem{}, err
	}
	return s.changeMenuItem(ctx, `
		UPDATE menu_items SET name = $2, price_satang = $3, options = $4, daily_limit = $5, prep_load = $6
		WHERE id = $1 AND deleted_at IS NULL`,
		id, in.Name, in.PriceSatang, in.Options, in.DailyLimit, in.PrepLoad)
}

// SetMenuDeleted removes a dish from the menu, or brings it back.
func (s *Store) SetMenuDeleted(ctx context.Context, id int64, deleted bool) (order.MenuItem, error) {
	return s.changeMenuItem(ctx, `
		UPDATE menu_items SET deleted_at = CASE WHEN $2 THEN COALESCE(deleted_at, now()) END
		WHERE id = $1`, id, deleted)
}

// ReorderMenu puts the dishes in the given order.
func (s *Store) ReorderMenu(ctx context.Context, ids []int64) error {
	_, err := s.pool.Exec(ctx, `
		UPDATE menu_items m SET sort_order = x.pos
		FROM unnest($1::bigint[]) WITH ORDINALITY AS x (id, pos)
		WHERE m.id = x.id`, ids)
	return err
}
