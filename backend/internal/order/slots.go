package order

import "time"

// SlotMinutes is the length of one pickup slot. Slots start on :00 :15 :30 :45.
const SlotMinutes = 15

// Settings are the shop's ordering rules. Times of day are minutes after
// midnight in the shop's time zone (600 = 10:00), so there is no clock-parsing
// code to get wrong. Opening past midnight is not supported.
type Settings struct {
	AcceptingOrders bool `json:"accepting_orders"` // the "pause orders" switch
	SlotCapacity    int  `json:"slot_capacity"`    // kitchen load units per slot
	OpenMinute      int  `json:"open_minute"`
	CloseMinute     int  `json:"close_minute"` // the last slot ends here
	MinLeadMinutes  int  `json:"min_lead_minutes"`
}

// Slot is one pickup window and how full it is.
type Slot struct {
	Start     time.Time `json:"start"`
	Load      int       `json:"load"`
	Capacity  int       `json:"capacity"`
	Remaining int       `json:"remaining"`
	Available bool      `json:"available"` // can a new order be placed in it right now
}

// Slots lists today's slots (today in loc), given how much of each is already
// booked (loads, keyed by slot start as Unix seconds).
//
// Customers get only slots they can still reach: a slot must start at least
// MinLeadMinutes from now, giving the kitchen time to react. includePast is
// for the shop screen, which shows the whole day.
func (s Settings) Slots(now time.Time, loc *time.Location, loads map[int64]int, includePast bool) []Slot {
	local := now.In(loc)
	cutoff := now.Add(time.Duration(s.MinLeadMinutes) * time.Minute)
	var out []Slot
	for m := s.OpenMinute; m+SlotMinutes <= s.CloseMinute; m += SlotMinutes {
		// time.Date normalizes minutes >= 60 into hours, so this is exact.
		start := time.Date(local.Year(), local.Month(), local.Day(), 0, m, 0, 0, loc)
		reachable := !start.Before(cutoff)
		if !reachable && !includePast {
			continue
		}
		load := loads[start.Unix()]
		remaining := max(s.SlotCapacity-load, 0)
		out = append(out, Slot{
			Start:     start,
			Load:      load,
			Capacity:  s.SlotCapacity,
			Remaining: remaining,
			Available: s.AcceptingOrders && reachable && remaining > 0,
		})
	}
	return out
}

// FindSlot checks a client-supplied pickup time is exactly the start of a
// slot the customer may still choose, and returns it. The client cannot ask
// for 12:07, for a time in the past, or for after closing.
func (s Settings) FindSlot(now time.Time, loc *time.Location, pickup time.Time) (time.Time, bool) {
	for _, sl := range s.Slots(now, loc, nil, false) {
		if sl.Start.Equal(pickup) {
			return sl.Start, true
		}
	}
	return time.Time{}, false
}
