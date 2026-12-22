// Package config reads settings from environment variables.
package config

import (
	"crypto/rand"
	"errors"
	"fmt"
	"os"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"lineorder/internal/promptpay"
	"time"
	_ "time/tzdata" // so Asia/Bangkok works in minimal containers too
)

type Config struct {
	HTTPAddr    string
	DatabaseURL string
	WebDir      string

	DevAuth       bool // accept X-Dev-User instead of a LINE login; local only
	ShopPIN       string
	OwnerPIN      string // for changing the menu; staff only get ShopPIN
	SessionSecret []byte

	LineChannelSecret      string // Messaging API: verifies webhooks
	LineChannelAccessToken string // Messaging API: reply / push
	LineLoginChannelID     string // LINE Login channel of the LIFF app
	LiffID                 string

	// PromptPayID is where customers' transfers go: a mobile number, national
	// or tax ID, or e-wallet ID. Empty turns PromptPay off (pay at pickup only).
	PromptPayID string

	// ShopAlertUserIDs get a LINE message when nobody in the shop acknowledged
	// an order within ShopAlertAfter. Empty turns the alert off.
	ShopAlertUserIDs []string
	ShopAlertAfter   time.Duration

	// MetricsAddr is where /metrics is served, on its own port so the public
	// reverse proxy never exposes it. Empty turns metrics off.
	MetricsAddr string

	// BackupStatusFile is touched by the backup container after each good
	// backup; the app exports its age. Empty = no backup metric.
	BackupStatusFile string

	Location          *time.Location
	PendingPaymentTTL time.Duration // how long a PromptPay order may wait for the transfer
	NotifyWorkers     int
	WebhookWorkers    int
}

var lineUserID = regexp.MustCompile(`^U[0-9a-f]{32}$`)

func Load() (Config, error) {
	c := Config{
		HTTPAddr:               env("HTTP_ADDR", ":8080"),
		DatabaseURL:            env("DATABASE_URL", "postgres://food:food@localhost:5433/food?sslmode=disable"),
		WebDir:                 env("WEB_DIR", ""),
		DevAuth:                envBool("DEV_AUTH", false),
		ShopPIN:                env("SHOP_PIN", ""),
		OwnerPIN:               env("OWNER_PIN", ""),
		SessionSecret:          []byte(env("SESSION_SECRET", "")),
		LineChannelSecret:      env("LINE_CHANNEL_SECRET", ""),
		LineChannelAccessToken: env("LINE_CHANNEL_ACCESS_TOKEN", ""),
		LineLoginChannelID:     env("LINE_LOGIN_CHANNEL_ID", ""),
		LiffID:                 env("LIFF_ID", ""),
		PromptPayID:            env("PROMPTPAY_ID", ""),
		MetricsAddr:            env("METRICS_ADDR", "127.0.0.1:9090"),
		BackupStatusFile:       env("BACKUP_STATUS_FILE", ""),
		ShopAlertAfter:         envDuration("SHOP_ALERT_AFTER", 3*time.Minute),
		PendingPaymentTTL:      envDuration("PENDING_PAYMENT_TTL", 15*time.Minute),
		NotifyWorkers:          envInt("NOTIFY_WORKERS", 2),
		WebhookWorkers:         envInt("WEBHOOK_WORKERS", 4),
	}
	loc, err := time.LoadLocation(env("SHOP_TIMEZONE", "Asia/Bangkok"))
	if err != nil {
		return c, fmt.Errorf("SHOP_TIMEZONE: %w", err)
	}
	c.Location = loc
	for id := range strings.SplitSeq(env("SHOP_ALERT_LINE_USER_IDS", ""), ",") {
		id = strings.TrimSpace(id)
		if id == "" || slices.Contains(c.ShopAlertUserIDs, id) {
			continue
		}
		if !lineUserID.MatchString(id) {
			return c, errors.New("SHOP_ALERT_LINE_USER_IDS: each must be a LINE user ID (U followed by 32 characters), not a LINE ID such as @name")
		}
		c.ShopAlertUserIDs = append(c.ShopAlertUserIDs, id)
	}
	if c.PromptPayID != "" {
		// Fail at startup, not when the first customer tries to pay.
		if _, err := promptpay.Payload(c.PromptPayID, 100); err != nil {
			return c, fmt.Errorf("PROMPTPAY_ID: %w", err)
		}
	}

	if c.DevAuth {
		if env("APP_ENV", "development") == "production" {
			return c, errors.New("DEV_AUTH must not be enabled when APP_ENV=production")
		}
		if c.ShopPIN == "" {
			c.ShopPIN = "1234"
		}
		if c.OwnerPIN == "" {
			c.OwnerPIN = "123456"
		}
		if len(c.SessionSecret) == 0 {
			c.SessionSecret = make([]byte, 32)
			_, _ = rand.Read(c.SessionSecret) // shop must log in again after restart; fine in dev
		}
		return c, nil
	}

	var missing []string
	if c.LineLoginChannelID == "" {
		missing = append(missing, "LINE_LOGIN_CHANNEL_ID")
	}
	if len(c.ShopPIN) < MinShopPINLength {
		missing = append(missing, fmt.Sprintf("SHOP_PIN (at least %d characters: it can confirm payments, so it must not be guessable)", MinShopPINLength))
	}
	if len(c.OwnerPIN) < 6 || c.OwnerPIN == c.ShopPIN {
		missing = append(missing, "OWNER_PIN (at least 6 characters, different from SHOP_PIN)")
	}
	if len(c.SessionSecret) < 32 {
		missing = append(missing, "SESSION_SECRET (at least 32 characters)")
	}
	if len(missing) > 0 {
		return c, fmt.Errorf("missing config: %v (or set DEV_AUTH=true for local development)", missing)
	}
	return c, nil
}

// MinShopPINLength is the shortest SHOP_PIN accepted outside dev mode. Four
// digits are only 10,000 guesses; eight mixed letters and digits are not.
const MinShopPINLength = 8

func env(key, def string) string {
	if v, ok := os.LookupEnv(key); ok && v != "" {
		return v
	}
	return def
}

func envBool(key string, def bool) bool {
	b, err := strconv.ParseBool(env(key, strconv.FormatBool(def)))
	if err != nil {
		return def
	}
	return b
}

func envInt(key string, def int) int {
	n, err := strconv.Atoi(env(key, strconv.Itoa(def)))
	if err != nil || n < 1 {
		return def
	}
	return n
}

func envDuration(key string, def time.Duration) time.Duration {
	d, err := time.ParseDuration(env(key, def.String()))
	if err != nil {
		return def
	}
	return d
}
