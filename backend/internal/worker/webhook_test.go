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

type fakeChat struct{ got []string }

func (f *fakeChat) Reply(_ context.Context, userID, text string) string {
	f.got = append(f.got, userID+":"+text)
	return "DRAFT REPLY"
}

func newWebhookWorker(chat ChatReplier) (*WebhookWorker, *captureReplier) {
	r := &captureReplier{}
	return &WebhookWorker{
		Store: fakeWebhookStore{}, Replier: r, LiffURL: "https://liff.line.me/X", Chat: chat, Workers: 1,
		Log: slog.New(slog.NewTextHandler(io.Discard, nil)),
	}, r
}

func textEvent(typ, userID, text string) line.Event {
	ev := line.Event{Type: "message", ReplyToken: "tok", Source: line.EventSource{UserID: userID}}
	ev.Message = &line.EventMessage{Type: typ, Text: text}
	return ev
}

func TestWebhookTextMessageGoesToChatOrdering(t *testing.T) {
	chat := &fakeChat{}
	w, r := newWebhookWorker(chat)
	w.handle(context.Background(), textEvent("text", "U1", "กะเพรา 2"))
	if len(chat.got) != 1 || chat.got[0] != "U1:กะเพรา 2" {
		t.Fatalf("chat should receive the user and the text, got %v", chat.got)
	}
	if len(r.sent) != 1 || r.sent[0] != "DRAFT REPLY" {
		t.Fatalf("the chat reply should be sent, got %v", r.sent)
	}
}

func TestWebhookOtherMessagesKeepThePlainLink(t *testing.T) {
	chat := &fakeChat{}
	w, r := newWebhookWorker(chat)

	w.handle(context.Background(), textEvent("sticker", "U1", ""))
	w.handle(context.Background(), textEvent("text", "", "กะเพรา")) // no user id: cannot own a draft
	follow := line.Event{Type: "follow", ReplyToken: "tok", Source: line.EventSource{UserID: "U1"}}
	w.handle(context.Background(), follow)

	if len(chat.got) != 0 {
		t.Fatalf("only a text message from a known user may reach chat ordering, got %v", chat.got)
	}
	if len(r.sent) != 3 {
		t.Fatalf("each of the three events needs a reply, got %v", r.sent)
	}
	for _, s := range r.sent {
		if !strings.Contains(s, "https://liff.line.me/X") {
			t.Errorf("reply should carry the ordering link: %q", s)
		}
	}
	if !strings.Contains(r.sent[2], "ขอบคุณที่เพิ่มเพื่อน") {
		t.Errorf("follow should still be greeted: %q", r.sent[2])
	}
}

func TestWebhookWithoutChatOrderingAnswersWithTheLink(t *testing.T) {
	w, r := newWebhookWorker(nil)
	w.handle(context.Background(), textEvent("text", "U1", "กะเพรา 2"))
	if len(r.sent) != 1 || !strings.Contains(r.sent[0], "https://liff.line.me/X") {
		t.Fatalf("with chat ordering off the plain link is sent, got %v", r.sent)
	}
}
