package worker

import (
	"context"
	"log/slog"
	"time"
)

type expirer interface {
	ExpireStale(ctx context.Context) (int, error)
}

// RunExpirer wakes up every `every` and expires PromptPay orders whose payment
// deadline has passed, so a customer who never pays cannot hold dishes and
// kitchen time for long.
func RunExpirer(ctx context.Context, svc expirer, every time.Duration, log *slog.Logger) error {
	t := time.NewTicker(every)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return nil
		case <-t.C:
			n, err := svc.ExpireStale(ctx)
			if err != nil && ctx.Err() == nil {
				log.Error("expire stale orders", "err", err)
			}
			if n > 0 {
				log.Info("expired unpaid orders", "count", n)
			}
		}
	}
}
