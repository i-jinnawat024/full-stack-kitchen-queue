package store

import (
	"context"
	"time"

	"lineorder/internal/order"
)

func (s *Store) GetSettings(ctx context.Context) (order.Settings, error) {
	return readSettings(ctx, s.pool)
}

func readSettings(ctx context.Context, q querier) (order.Settings, error) {
	var st order.Settings
	err := q.QueryRow(ctx, `
		SELECT accepting_orders, slot_capacity, open_minute, close_minute, min_lead_minutes
		FROM shop_settings WHERE id = 1`).
		Scan(&st.AcceptingOrders, &st.SlotCapacity, &st.OpenMinute, &st.CloseMinute, &st.MinLeadMinutes)
	return st, err
}

// SettingsPatch holds only the fields the shop may change from the kitchen
// screen. A nil field means "leave as is".
type SettingsPatch struct {
	AcceptingOrders *bool
	SlotCapacity    *int
}

const maxSlotCapacity = 100

func (s *Store) UpdateSettings(ctx context.Context, p SettingsPatch) (order.Settings, error) {
	if p.SlotCapacity != nil && (*p.SlotCapacity < 1 || *p.SlotCapacity > maxSlotCapacity) {
		return order.Settings{}, &order.ValidationError{Msg: "ความจุต่อช่วงต้องอยู่ระหว่าง 1-100"}
	}
	var st order.Settings
	err := s.pool.QueryRow(ctx, `
		UPDATE shop_settings SET
			accepting_orders = COALESCE($1::bool, accepting_orders),
			slot_capacity    = COALESCE($2::int, slot_capacity),
			updated_at       = now()
		WHERE id = 1
		RETURNING accepting_orders, slot_capacity, open_minute, close_minute, min_lead_minutes`,
		p.AcceptingOrders, p.SlotCapacity).
		Scan(&st.AcceptingOrders, &st.SlotCapacity, &st.OpenMinute, &st.CloseMinute, &st.MinLeadMinutes)
	return st, err
}

// ListSlots returns today's slots with how full each is. With forShop it
// includes slots already in the past (the kitchen sees the whole day).
func (s *Store) ListSlots(ctx context.Context, forShop bool) (order.Settings, []order.Slot, error) {
	settings, err := s.GetSettings(ctx)
	if err != nil {
		return settings, nil, err
	}
	now := s.now()
	local := now.In(s.loc)
	dayStart := time.Date(local.Year(), local.Month(), local.Day(), 0, 0, 0, 0, s.loc)

	rows, err := s.pool.Query(ctx,
		`SELECT slot_start, load FROM slot_loads WHERE slot_start >= $1 AND slot_start < $2`,
		dayStart, dayStart.AddDate(0, 0, 1))
	if err != nil {
		return settings, nil, err
	}
	defer rows.Close()
	loads := map[int64]int{}
	for rows.Next() {
		var start time.Time
		var load int
		if err := rows.Scan(&start, &load); err != nil {
			return settings, nil, err
		}
		loads[start.Unix()] = load
	}
	if err := rows.Err(); err != nil {
		return settings, nil, err
	}
	return settings, settings.Slots(now, s.loc, loads, forShop), nil
}
