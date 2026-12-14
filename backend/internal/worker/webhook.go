package worker

import (
	"context"
	"log/slog"
	"sync"

	"lineorder/internal/line"
)

// ChatReplier turns a customer's text message into an order suggestion.
type ChatReplier interface {
	Reply(ctx context.Context, userID, text string) string
}

type webhookStore interface {
	MarkWebhookEventSeen(ctx context.Context, eventID string) (bool, error)
}

// WebhookWorker processes LINE webhook events off the HTTP path. The handler
// only verifies and enqueues, so LINE gets its 200 quickly even when the
// database or the LINE API is slow.
type WebhookWorker struct {
	Store   webhookStore
	Replier line.Replier
	LiffURL string
	// Chat reads free-text messages and suggests a cart. Nil keeps the plain
	// behaviour of answering every chat with the ordering link.
	Chat    ChatReplier
	Workers int
	Log     *slog.Logger
}

// Run starts Workers goroutines reading from events. Events still in the
// channel at shutdown are dropped; LINE redelivers events it did not get a
// 200 for, and anything acknowledged but unprocessed is only a missed reply.
func (w *WebhookWorker) Run(ctx context.Context, events <-chan line.Event) error {
	var wg sync.WaitGroup
	for range w.Workers {
		wg.Go(func() {
			for {
				select {
				case <-ctx.Done():
					return
				case ev := <-events:
					w.handle(ctx, ev)
				}
			}
		})
	}
	wg.Wait()
	return nil
}

func (w *WebhookWorker) handle(ctx context.Context, ev line.Event) {
	if ev.WebhookEventID != "" {
		// Remember the event before acting on it (at-most-once). For a chat
		// reply that is the right trade: a missed reply is better than a
		// duplicate one, and a reply token works only once anyway.
		first, err := w.Store.MarkWebhookEventSeen(ctx, ev.WebhookEventID)
		if err != nil {
			w.Log.Error("dedupe webhook event", "err", err)
			return
		}
		if !first {
			w.Log.Info("skip redelivered webhook event", "id", ev.WebhookEventID)
			return
		}
	}

	switch ev.Type {
	case "follow", "message":
		text := "สั่งอาหารได้ที่นี่เลยครับ 👉 " + w.LiffURL
		if ev.Type == "follow" {
			text = "ขอบคุณที่เพิ่มเพื่อนครับ 🙏\n" + text
		}
		// A typed message may be an order. Stickers, images and the like keep
		// the plain link. Chat.Reply always returns something sendable, even
		// when the model is down, so the customer is never left unanswered.
		if ev.Type == "message" && w.Chat != nil && ev.Message != nil && ev.Message.Type == "text" && ev.Source.UserID != "" {
			text = w.Chat.Reply(ctx, ev.Source.UserID, ev.Message.Text)
		}
		// The reply token expires about a minute after the event, so a long
		// queue here means failed replies. Watch the queue length.
		if err := w.Replier.Reply(ctx, ev.ReplyToken, line.Text(text)); err != nil {
			w.Log.Warn("LINE reply failed", "err", err)
		}
	}
}
