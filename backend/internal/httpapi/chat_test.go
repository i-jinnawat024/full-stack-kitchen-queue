package httpapi

import (
	"context"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"lineorder/internal/obs"
)

type echoChat struct{ user, text string }

func (e *echoChat) Reply(_ context.Context, userID, text string) string {
	e.user, e.text = userID, text
	return "reply to " + text
}

func chatHandler(dev bool, chat ChatReplier) http.Handler {
	return NewHandler(Deps{DevAuth: dev, Chat: chat, Log: slog.New(slog.NewTextHandler(io.Discard, nil))})
}

func do(h http.Handler, method, path, body, devUser string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, path, strings.NewReader(body))
	if devUser != "" {
		r.Header.Set("X-Dev-User", devUser)
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	return w
}

func TestDevChatEndpoint(t *testing.T) {
	chat := &echoChat{}
	h := chatHandler(true, chat)

	if w := do(h, "POST", "/api/dev/chat", `{"text":"กะเพรา 2"}`, ""); w.Code != http.StatusUnauthorized {
		t.Fatalf("without a user the endpoint must say 401, got %d", w.Code)
	}
	w := do(h, "POST", "/api/dev/chat", `{"text":"กะเพรา 2"}`, "alice")
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), "reply to กะเพรา 2") {
		t.Fatalf("got %d %s", w.Code, w.Body.String())
	}
	if chat.user != "dev:alice" {
		t.Fatalf("the chat must be attributed to the dev user, got %q", chat.user)
	}
}

// The simulator is a development tool: it must not exist when dev auth is off
// (anyone could otherwise spend the shop's model budget), nor without chat ordering.
func TestDevChatEndpointOnlyInDevMode(t *testing.T) {
	if w := do(chatHandler(false, &echoChat{}), "POST", "/api/dev/chat", `{"text":"x"}`, "alice"); w.Code != http.StatusNotFound {
		t.Fatalf("outside dev auth the route must not exist, got %d", w.Code)
	}
	if w := do(chatHandler(true, nil), "POST", "/api/dev/chat", `{"text":"x"}`, "alice"); w.Code != http.StatusNotFound {
		t.Fatalf("without chat ordering the route must not exist, got %d", w.Code)
	}
}

func TestDraftEndpointNeedsAUserAndAValidID(t *testing.T) {
	h := chatHandler(true, nil)
	if w := do(h, "GET", "/api/drafts/11111111-2222-3333-4444-555555555555", "", ""); w.Code != http.StatusUnauthorized {
		t.Fatalf("a draft is private: want 401 without a user, got %d", w.Code)
	}
	// A malformed id is answered before the database is touched (no Store in this test).
	if w := do(h, "GET", "/api/drafts/not-a-uuid", "", "alice"); w.Code != http.StatusNotFound {
		t.Fatalf("want 404 for a malformed id, got %d", w.Code)
	}
}

func scrapeMetrics(m *obs.Metrics) string {
	w := httptest.NewRecorder()
	m.Handler().ServeHTTP(w, httptest.NewRequest("GET", "/metrics", nil))
	return w.Body.String()
}

// The route label is the mux pattern, never the raw path: one series per
// endpoint, not one per order id.
func TestRequestMetricsUseRoutePatternAndErrorCode(t *testing.T) {
	m := obs.New()
	h := NewHandler(Deps{DevAuth: true, Metrics: m, Log: slog.New(slog.NewTextHandler(io.Discard, nil))})

	do(h, "GET", "/api/drafts/not-a-uuid", "", "alice") // 404 not_found from the handler
	do(h, "GET", "/api/drafts/also-bad", "", "alice")
	do(h, "GET", "/api/nope", "", "") // no route

	out := scrapeMetrics(m)
	for _, want := range []string{
		`http_request_duration_seconds_count{method="GET",route="GET /api/drafts/{id}",status="404"} 2`,
		`http_errors_total{code="not_found",route="GET /api/drafts/{id}"} 2`,
		`route="unmatched"`,
	} {
		if !strings.Contains(out, want) {
			t.Errorf("scrape is missing %q", want)
		}
	}
	if strings.Contains(out, "not-a-uuid") {
		t.Error("raw paths must never become label values")
	}
}

type panicChat struct{}

func (panicChat) Reply(context.Context, string, string) string { panic("boom") }

func TestPanickingHandlerIsCountedAs500(t *testing.T) {
	m := obs.New()
	h := NewHandler(Deps{DevAuth: true, Chat: panicChat{}, Metrics: m, Log: slog.New(slog.NewTextHandler(io.Discard, nil))})
	if w := do(h, "POST", "/api/dev/chat", `{"text":"x"}`, "alice"); w.Code != http.StatusInternalServerError {
		t.Fatalf("got %d", w.Code)
	}
	out := scrapeMetrics(m)
	if !strings.Contains(out, `http_errors_total{code="internal",route="POST /api/dev/chat"} 1`) ||
		!strings.Contains(out, `status="500"`) {
		t.Errorf("a panic should show up as a 500 and an internal error:\n%s", out)
	}
}
