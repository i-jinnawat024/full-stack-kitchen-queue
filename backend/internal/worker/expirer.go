package worker

import (
	"context"
	"log/slog"
	"time"
)

type expirer interface {
	ExpireStale(ctx context.Context, ttl time.Duration) (int, error)
}

// RunExpirer wakes up every `every` and expires unpaid orders older than ttl.
// In Phase 0 nothing is ever unpaid, so it finds nothing; it starts mattering
// when prepayment is switched on in Phase 2.
func RunExpirer(ctx context.Context, svc expirer, every, ttl time.Duration, log *slog.Logger) error {
	t := time.NewTicker(every)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return nil
		case <-t.C:
			n, err := svc.ExpireStale(ctx, ttl)
			if err != nil && ctx.Err() == nil {
				log.Error("expire stale orders", "err", err)
			}
			if n > 0 {
				log.Info("expired unpaid orders", "count", n)
			}
		}
	}
}
