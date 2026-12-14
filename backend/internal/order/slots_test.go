package order

import (
	"testing"
	"time"
)

var ict = time.FixedZone("ICT", 7*3600)

func at(h, m int) time.Time { return time.Date(2026, 12, 14, h, m, 0, 0, ict) }

func settings() Settings {
	return Settings{AcceptingOrders: true, SlotCapacity: 10, OpenMinute: 10 * 60, CloseMinute: 20 * 60, MinLeadMinutes: 10}
}

func TestSlotsCoverOpeningHours(t *testing.T) {
	all := settings().Slots(at(9, 0), ict, nil, true)
	if len(all) != 40 { // 10:00-20:00 in 15 minute steps
		t.Fatalf("want 40 slots, got %d", len(all))
	}
	if !all[0].Start.Equal(at(10, 0)) || !all[39].Start.Equal(at(19, 45)) {
		t.Fatalf("first/last = %v / %v", all[0].Start, all[39].Start)
	}
}

func TestLeadTimeHidesSlotsTooSoon(t *testing.T) {
	tests := []struct {
		name  string
		now   time.Time
		first time.Time // zero = no slots left
	}{
		{"before opening", at(8, 0), at(10, 0)},
		{"slot starts 12 min away: ok", at(12, 3), at(12, 15)},
		{"slot starts exactly lead away: ok", at(12, 5), at(12, 15)},
		{"slot starts 5 min away: too soon", at(12, 10), at(12, 30)},
		{"last slot still reachable", at(19, 30), at(19, 45)},
		{"after the last slot", at(19, 40), time.Time{}},
		{"after closing", at(21, 0), time.Time{}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got := settings().Slots(tt.now, ict, nil, false)
			if tt.first.IsZero() {
				if len(got) != 0 {
					t.Fatalf("want no slots, got %d starting %v", len(got), got[0].Start)
				}
				return
			}
			if len(got) == 0 || !got[0].Start.Equal(tt.first) {
				t.Fatalf("first slot = %v, want %v", got, tt.first)
			}
		})
	}
}

func TestSlotRemainingAndAvailability(t *testing.T) {
	loads := map[int64]int{at(12, 15).Unix(): 7, at(12, 30).Unix(): 10, at(12, 45).Unix(): 14} // 14 > cap after a cut
	slots := settings().Slots(at(12, 0), ict, loads, false)
	want := map[time.Time]struct {
		remaining int
		available bool
	}{
		at(12, 15): {3, true},
		at(12, 30): {0, false}, // exactly full
		at(12, 45): {0, false}, // capacity was lowered below what is booked
		at(13, 0):  {10, true},
	}
	for _, sl := range slots {
		if w, ok := want[sl.Start]; ok && (sl.Remaining != w.remaining || sl.Available != w.available) {
			t.Errorf("%v: remaining %d available %v, want %d %v", sl.Start, sl.Remaining, sl.Available, w.remaining, w.available)
		}
	}
}

func TestPausedShopOffersNoAvailableSlot(t *testing.T) {
	s := settings()
	s.AcceptingOrders = false
	for _, sl := range s.Slots(at(12, 0), ict, nil, false) {
		if sl.Available {
			t.Fatalf("slot %v available while paused", sl.Start)
		}
	}
}

func TestShopViewKeepsPastSlots(t *testing.T) {
	slots := settings().Slots(at(12, 3), ict, nil, true)
	if len(slots) != 40 {
		t.Fatalf("shop sees the whole day, got %d", len(slots))
	}
	if slots[0].Available {
		t.Error("a slot in the past must not be available")
	}
}

func TestFindSlot(t *testing.T) {
	s := settings()
	now := at(12, 3)
	if got, ok := s.FindSlot(now, ict, at(12, 15)); !ok || !got.Equal(at(12, 15)) {
		t.Fatalf("12:15 should be valid, got %v %v", got, ok)
	}
	// The same instant written in UTC must match too.
	if _, ok := s.FindSlot(now, ict, at(12, 15).UTC()); !ok {
		t.Error("a UTC timestamp of the same instant should match")
	}
	for name, bad := range map[string]time.Time{
		"not on a slot boundary": at(12, 20),
		"in the past":            at(11, 0),
		"too soon":               at(12, 0),
		"before opening":         at(9, 45),
		"after closing":          at(20, 0),
		"tomorrow":               at(12, 15).Add(24 * time.Hour),
	} {
		if _, ok := s.FindSlot(now, ict, bad); ok {
			t.Errorf("%s (%v) must be rejected", name, bad)
		}
	}
}
