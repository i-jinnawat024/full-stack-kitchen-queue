package order

import (
	"slices"
	"strings"
	"testing"
)

func TestMenuInputNormalize(t *testing.T) {
	got, err := MenuInput{Name: "  ข้าว  ผัด ", PriceSatang: 5000, Options: []string{" ไม่เผ็ด", "", "ไม่เผ็ด", "ไข่ดาว"}}.Normalize()
	if err != nil || got.Name != "ข้าว ผัด" || !slices.Equal(got.Options, []string{"ไม่เผ็ด", "ไข่ดาว"}) {
		t.Fatalf("got %+v, %v", got, err)
	}
	if got, _ := (MenuInput{Name: "ชา", PriceSatang: 1}).Normalize(); got.Options == nil {
		t.Error("options must never be nil")
	}

	zero := 0
	many := strings.Split(strings.Repeat("x,", MaxOptions)+"x", ",")
	for i := range many {
		many[i] = strings.Repeat("x", i+1)
	}
	for name, in := range map[string]MenuInput{
		"blank name":     {Name: "  ", PriceSatang: 100},
		"long name":      {Name: strings.Repeat("ก", MaxDishNameRunes+1), PriceSatang: 100},
		"free":           {Name: "a"},
		"negative price": {Name: "a", PriceSatang: -1},
		"huge price":     {Name: "a", PriceSatang: MaxDishPrice + 1},
		"zero limit":     {Name: "a", PriceSatang: 100, DailyLimit: &zero},
		"bad load":       {Name: "a", PriceSatang: 100, PrepLoad: -1},
		"many options":   {Name: "a", PriceSatang: 100, Options: many},
		"long option":    {Name: "a", PriceSatang: 100, Options: []string{strings.Repeat("ก", MaxOptionRunes+1)}},
	} {
		if _, err := in.Normalize(); err == nil {
			t.Errorf("%s must be refused", name)
		}
	}
}
