package config

import (
	"slices"
	"testing"
)

func TestShopAlertUserIDs(t *testing.T) {
	a, b := "U0123456789abcdef0123456789abcdef", "Uffffffffffffffffffffffffffffffff"
	t.Setenv("DEV_AUTH", "true")

	t.Setenv("SHOP_ALERT_LINE_USER_IDS", " "+a+", "+b+","+a)
	c, err := Load()
	if err != nil || !slices.Equal(c.ShopAlertUserIDs, []string{a, b}) {
		t.Fatalf("got %v, %v", c.ShopAlertUserIDs, err)
	}

	t.Setenv("SHOP_ALERT_LINE_USER_IDS", "")
	if c, err := Load(); err != nil || len(c.ShopAlertUserIDs) != 0 {
		t.Fatalf("empty must mean off: %v, %v", c.ShopAlertUserIDs, err)
	}

	// A LINE display id like @owner cannot receive a push. Say so at startup,
	// not when the first order is missed.
	t.Setenv("SHOP_ALERT_LINE_USER_IDS", "@owner")
	if _, err := Load(); err == nil {
		t.Fatal("a malformed id must stop startup")
	}
}
