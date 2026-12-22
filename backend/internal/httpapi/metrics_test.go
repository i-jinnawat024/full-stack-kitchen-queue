package httpapi

import (
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"lineorder/internal/obs"
)

func do(h http.Handler, method, path, body, devUser string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, path, strings.NewReader(body))
	if devUser != "" {
		r.Header.Set("X-Dev-User", devUser)
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	return w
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

	do(h, "GET", "/api/orders/not-a-uuid", "", "alice") // 404 not_found from the handler
	do(h, "GET", "/api/orders/also-bad", "", "alice")
	do(h, "GET", "/api/nope", "", "") // no route

	out := scrapeMetrics(m)
	for _, want := range []string{
		`http_request_duration_seconds_count{method="GET",route="GET /api/orders/{id}",status="404"} 2`,
		`http_errors_total{code="not_found",route="GET /api/orders/{id}"} 2`,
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

func TestPanickingHandlerIsCountedAs500(t *testing.T) {
	m := obs.New()
	// No Store: reading the menu dereferences nil, which is the panic we want.
	h := NewHandler(Deps{DevAuth: true, Metrics: m, Log: slog.New(slog.NewTextHandler(io.Discard, nil))})
	if w := do(h, "GET", "/api/menu", "", ""); w.Code != http.StatusInternalServerError {
		t.Fatalf("got %d", w.Code)
	}
	out := scrapeMetrics(m)
	if !strings.Contains(out, `http_errors_total{code="internal",route="GET /api/menu"} 1`) ||
		!strings.Contains(out, `status="500"`) {
		t.Errorf("a panic should show up as a 500 and an internal error:\n%s", out)
	}
}
