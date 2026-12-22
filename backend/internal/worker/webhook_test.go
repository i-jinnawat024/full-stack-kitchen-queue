package worker

import (
	"context"
	"io"
	"log/slog"
	"strings"
	"testing"

	"lineorder/internal/line"
)

type fakeWebhookStore struct{}

func (fakeWebhookStore) MarkWebhookEventSeen(context.Context, string) (bool, error) { return true, nil }

type captureReplier struct{ sent []string }

func (c *captureReplier) Reply(_ context.Context, _ string, msgs ...line.Message) error {
	for _, m := range msgs {
		c.sent = append(c.sent, m.Text)
	}
	return nil
}

func textEvent(typ, userID, text string) line.Event {
	ev := line.Event{Type: "message", ReplyToken: "tok", Source: line.EventSource{UserID: userID}}
	ev.Message = &line.EventMessage{Type: typ, Text: text}
	return ev
}

func TestWebhookAlwaysAnswersWithTheOrderingLink(t *testing.T) {
	r := &captureReplier{}
	w := &WebhookWorker{
		Store: fakeWebhookStore{}, Replier: r, LiffURL: "https://liff.line.me/X", Workers: 1,
		Log: slog.New(slog.NewTextHandler(io.Discard, nil)),
	}
	w.handle(context.Background(), textEvent("text", "U1", "กะเพรา 2"))
	w.handle(context.Background(), textEvent("sticker", "U1", ""))
	w.handle(context.Background(), line.Event{Type: "follow", ReplyToken: "tok", Source: line.EventSource{UserID: "U1"}})

	if len(r.sent) != 3 {
		t.Fatalf("each of the three events needs a reply, got %v", r.sent)
	}
	for _, s := range r.sent {
		if !strings.Contains(s, "https://liff.line.me/X") {
			t.Errorf("reply should carry the ordering link: %q", s)
		}
	}
	if !strings.Contains(r.sent[0], "ยังไม่ใช่การสั่งอาหาร") {
		t.Errorf("a typed order must be told it is not an order yet: %q", r.sent[0])
	}
	if !strings.Contains(r.sent[2], "ขอบคุณที่เพิ่มเพื่อน") {
		t.Errorf("follow should be greeted: %q", r.sent[2])
	}
}
