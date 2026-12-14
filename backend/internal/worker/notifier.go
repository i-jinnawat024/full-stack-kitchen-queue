// Package worker holds the background goroutines: the notification sender,
// the LINE webhook processor and the unpaid-order expirer.
package worker

import (
	"context"
	"errors"
	"log/slog"
	"math/rand/v2"
	"sync"
	"time"

	"golang.org/x/time/rate"

	"lineorder/internal/line"
	"lineorder/internal/store"
)

type notificationStore interface {
	ClaimNotification(ctx context.Context, lease time.Duration) (store.Notification, error)
	MarkNotificationSent(ctx context.Context, id string) error
	MarkNotificationFailed(ctx context.Context, id, lastErr string, retryAt *time.Time) error
}

// Notifier delivers rows from the notifications outbox to LINE.
//
// Goroutine pattern: a fixed pool of workers, each looping claim -> send ->
// record. They share one rate limiter, so together they never exceed what
// LINE allows, however many workers you start.
type Notifier struct {
	store       notificationStore
	pusher      line.Pusher
	limiter     *rate.Limiter
	workers     int
	poll        time.Duration
	lease       time.Duration
	maxAttempts int
	wake        chan struct{}
	log         *slog.Logger
}

func NewNotifier(st notificationStore, pusher line.Pusher, workers int, log *slog.Logger) *Notifier {
	return &Notifier{
		store:       st,
		pusher:      pusher,
		limiter:     rate.NewLimiter(rate.Limit(20), 20), // 20 pushes/second, bursts of 20
		workers:     workers,
		poll:        5 * time.Second,
		lease:       time.Minute,
		maxAttempts: 5,
		wake:        make(chan struct{}, 1),
		log:         log,
	}
}

// Wake tells an idle worker to check for work now instead of at the next
// poll. It never blocks: if a wake-up is already pending, this one is dropped.
func (n *Notifier) Wake() {
	select {
	case n.wake <- struct{}{}:
	default:
	}
}

// Run starts the workers and returns when ctx is cancelled and all of them
// have stopped.
func (n *Notifier) Run(ctx context.Context) error {
	var wg sync.WaitGroup
	for range n.workers {
		wg.Go(func() { n.loop(ctx) })
	}
	wg.Wait()
	return nil
}

func (n *Notifier) loop(ctx context.Context) {
	for ctx.Err() == nil {
		job, err := n.store.ClaimNotification(ctx, n.lease)
		switch {
		case errors.Is(err, store.ErrNoJob):
			n.idle(ctx)
		case err != nil:
			if ctx.Err() == nil {
				n.log.Error("claim notification", "err", err)
			}
			n.idle(ctx)
		default:
			n.deliver(ctx, job)
		}
	}
}

func (n *Notifier) idle(ctx context.Context) {
	t := time.NewTimer(n.poll)
	defer t.Stop()
	select {
	case <-ctx.Done():
	case <-n.wake:
	case <-t.C:
	}
}

func (n *Notifier) deliver(ctx context.Context, job store.Notification) {
	if err := n.limiter.Wait(ctx); err != nil {
		return // shutting down; the lease expires and another run retries it
	}
	sendErr := n.pusher.Push(ctx, job.LineUserID, job.ID, line.Text(job.Message))

	// Record the result even if shutdown started meanwhile, otherwise a sent
	// message would be sent again after the lease expires.
	recCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()

	if sendErr == nil {
		if err := n.store.MarkNotificationSent(recCtx, job.ID); err != nil {
			n.log.Error("mark notification sent", "id", job.ID, "err", err)
		}
		return
	}

	var retryAt *time.Time
	if line.IsRetryable(sendErr) && job.Attempts < n.maxAttempts {
		t := time.Now().Add(backoff(job.Attempts))
		retryAt = &t
	}
	n.log.Warn("push failed", "id", job.ID, "attempt", job.Attempts, "will_retry", retryAt != nil, "err", sendErr)
	if err := n.store.MarkNotificationFailed(recCtx, job.ID, sendErr.Error(), retryAt); err != nil {
		n.log.Error("mark notification failed", "id", job.ID, "err", err)
	}
}

// backoff doubles the wait each attempt (2s, 4s, 8s ... up to 5 min) with
// random jitter, so many failed jobs do not all retry at the same instant.
func backoff(attempt int) time.Duration {
	d := min(time.Second<<min(attempt, 10), 5*time.Minute)
	return d/2 + rand.N(d/2)
}
