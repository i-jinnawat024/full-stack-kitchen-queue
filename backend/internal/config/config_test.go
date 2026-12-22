package config

import (
	"slices"
	"strings"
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

// setProd sets the smallest valid production environment.
func setProd(t *testing.T, pin string) {
	t.Helper()
	t.Setenv("DEV_AUTH", "false")
	t.Setenv("LINE_LOGIN_CHANNEL_ID", "2013203501")
	t.Setenv("SESSION_SECRET", strings.Repeat("s", 32))
	t.Setenv("SHOP_PIN", pin)
	t.Setenv("OWNER_PIN", "0wnerPin")
}

func TestProductionRejectsShortShopPIN(t *testing.T) {
	for _, pin := range []string{"", "1234", "123456", "1234567"} {
		setProd(t, pin)
		_, err := Load()
		if err == nil || !strings.Contains(err.Error(), "SHOP_PIN") {
			t.Fatalf("PIN %q: want a SHOP_PIN error, got %v", pin, err)
		}
	}
}

func TestProductionAcceptsLongShopPIN(t *testing.T) {
	setProd(t, "Kitch3nPin")
	if _, err := Load(); err != nil {
		t.Fatalf("a 10 character PIN was rejected: %v", err)
	}
}

func TestDevModeKeepsEasyPIN(t *testing.T) {
	t.Setenv("DEV_AUTH", "true")
	t.Setenv("SHOP_PIN", "")
	c, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	if c.ShopPIN != "1234" {
		t.Fatalf("dev PIN = %q, want 1234", c.ShopPIN)
	}
}
