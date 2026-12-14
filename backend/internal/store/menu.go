package store

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"

	"lineorder/internal/order"
)

const menuSelect = `
SELECT m.id, m.name, m.price_satang, m.is_available, m.prep_load, m.daily_limit, m.options,
       m.sort_order, COALESCE(d.sold, 0)
FROM menu_items m
LEFT JOIN menu_daily_sales d ON d.menu_item_id = m.id AND d.sale_date = $1::date`

func scanMenuItem(row pgx.CollectableRow) (order.MenuItem, error) {
	var m order.MenuItem
	err := row.Scan(&m.ID, &m.Name, &m.PriceSatang, &m.IsAvailable, &m.PrepLoad, &m.DailyLimit,
		&m.Options, &m.SortOrder, &m.SoldToday)
	if m.DailyLimit != nil {
		r := max(*m.DailyLimit-m.SoldToday, 0)
		m.Remaining = &r
	}
	return m, err
}

// ListMenu returns the menu with today's sales. With onlyAvailable it hides
// dishes the shop switched off.
func (s *Store) ListMenu(ctx context.Context, onlyAvailable bool) ([]order.MenuItem, error) {
	rows, err := s.pool.Query(ctx,
		menuSelect+` WHERE ($2::bool = false OR m.is_available) ORDER BY m.sort_order, m.id`,
		s.today(), onlyAvailable)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, scanMenuItem)
}

func (s *Store) SetMenuAvailability(ctx context.Context, id int64, available bool) (order.MenuItem, error) {
	tag, err := s.pool.Exec(ctx, `UPDATE menu_items SET is_available = $2 WHERE id = $1`, id, available)
	if err != nil {
		return order.MenuItem{}, err
	}
	if tag.RowsAffected() == 0 {
		return order.MenuItem{}, order.ErrNotFound
	}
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
