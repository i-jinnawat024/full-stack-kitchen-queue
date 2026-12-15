package config

import (
	"strings"
	"testing"
)

// setProd sets the smallest valid production environment.
func setProd(t *testing.T, pin string) {
	t.Helper()
	t.Setenv("DEV_AUTH", "false")
	t.Setenv("LINE_LOGIN_CHANNEL_ID", "2013203501")
	t.Setenv("SESSION_SECRET", strings.Repeat("s", 32))
	t.Setenv("SHOP_PIN", pin)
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
