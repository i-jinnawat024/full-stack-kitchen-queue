package worker

import (
	"context"
	"log/slog"
	"time"
)

type unseenAlerter interface {
	AlertUnseenOrders(ctx context.Context, after time.Duration, recipients []string) (int, error)
}

// RunUnseenAlerter messages the owner about orders nobody acknowledged within
// `after`. It is the backstop for when the kitchen screen itself is the
// problem: closed, broken, or with nobody near it. wake makes the notifier
// send at once instead of at its next poll.
func RunUnseenAlerter(ctx context.Context, st unseenAlerter, every, after time.Duration, recipients []string, wake func(), log *slog.Logger) error {
	t := time.NewTicker(every)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return nil
		case <-t.C:
			n, err := st.AlertUnseenOrders(ctx, after, recipients)
			if err != nil && ctx.Err() == nil {
				log.Error("alert unseen orders", "err", err)
			}
			if n > 0 {
				log.Warn("orders not acknowledged by the shop, owner alerted", "count", n)
				wake()
			}
		}
	}
}
