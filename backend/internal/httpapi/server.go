// Package httpapi is the HTTP layer: routing, auth, JSON and SSE.
package httpapi

import (
	"context"
	"log/slog"
	"net/http"
	"time"

	"golang.org/x/time/rate"

	"lineorder/internal/line"
	"lineorder/internal/obs"
	"lineorder/internal/realtime"
	"lineorder/internal/service"
	"lineorder/internal/store"
)

type Deps struct {
	Orders            *service.Orders
	Store             *store.Store
	Hub               *realtime.Hub
	Verifier          line.IDTokenVerifier // nil in dev auth mode without LINE
	DevAuth           bool
	ShopPIN           string
	SessionSecret     []byte
	LineChannelSecret string
	WebhookEvents     chan<- line.Event
	AppCtx            context.Context // cancelled on shutdown; ends SSE streams
	Log               *slog.Logger
	WebDir            string // built frontend to serve; empty in dev (Vite serves it)

	Chat    ChatReplier  // nil: ordering by chat message is off
	Metrics *obs.Metrics // nil: no metrics

	PromptPayID string        // empty: PromptPay is off
	PayWithin   time.Duration // deadline for a PromptPay transfer
}

// ChatReplier turns a customer's chat message into the text to send back.
type ChatReplier interface {
	Reply(ctx context.Context, userID, text string) string
}

type api struct {
	Deps
	loginLimiter *rate.Limiter
}

func NewHandler(d Deps) http.Handler {
	a := &api{
		Deps: d,
		// At most 1 PIN guess per second (bursts of 5) for the whole shop,
		// which makes guessing a 4-6 digit PIN take days, not minutes.
		loginLimiter: rate.NewLimiter(rate.Every(time.Second), 5),
	}

	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", a.healthz)

	// Customer (LIFF)
	mux.HandleFunc("GET /api/menu", a.listMenu)
	mux.HandleFunc("GET /api/slots", a.listSlots)
	mux.Handle("GET /api/drafts/{id}", a.customer(a.getDraft))
	if a.DevAuth && a.Chat != nil {
		// Try chat ordering without a LINE account. Never exposed outside dev auth.
		mux.Handle("POST /api/dev/chat", a.customer(a.devChat))
	}
	mux.Handle("POST /api/orders", a.customer(a.createOrder))
	mux.Handle("GET /api/orders/mine", a.customer(a.myOrders))
	mux.Handle("GET /api/orders/{id}", a.customer(a.getOrder))
	mux.Handle("POST /api/orders/{id}/cancel", a.customer(a.cancelOrder))

	// Shop / kitchen
	mux.HandleFunc("POST /api/shop/login", a.shopLogin)
	mux.Handle("GET /api/shop/orders", a.shop(a.shopOrders))
	mux.Handle("PATCH /api/shop/orders/{id}", a.shop(a.shopUpdateOrder))
	mux.Handle("GET /api/shop/settings", a.shop(a.shopSettings))
	mux.Handle("PATCH /api/shop/settings", a.shop(a.shopUpdateSettings))
	mux.Handle("GET /api/shop/menu", a.shop(a.shopMenu))
	mux.Handle("PATCH /api/shop/menu/{id}", a.shop(a.shopUpdateMenu))
	mux.Handle("GET /api/shop/stream", a.shop(a.shopStream))

	// LINE platform
	mux.HandleFunc("POST /webhook/line", a.lineWebhook)

	if d.WebDir != "" {
		mux.Handle("GET /", spaHandler(d.WebDir))
	}
	return a.recoverer(a.logRequests(mux))
}

func (a *api) healthz(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
	defer cancel()
	if err := a.Store.Ping(ctx); err != nil {
		writeError(w, http.StatusServiceUnavailable, "db_down", "database unreachable")
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

// statusRecorder captures the status code for the access log. Unwrap lets
// http.ResponseController reach the real writer, which SSE needs for Flush.
type statusRecorder struct {
	http.ResponseWriter
	status int
	code   string // API error code, set by writeError, for http_errors_total
}

// setErrCode lets writeError tell the middleware which API error this was.
func (s *statusRecorder) setErrCode(code string) { s.code = code }

func (s *statusRecorder) WriteHeader(code int) {
	s.status = code
	s.ResponseWriter.WriteHeader(code)
}

func (s *statusRecorder) Write(b []byte) (int, error) {
	if s.status == 0 {
		s.status = http.StatusOK
	}
	return s.ResponseWriter.Write(b)
}

func (s *statusRecorder) Unwrap() http.ResponseWriter { return s.ResponseWriter }

func (a *api) logRequests(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		start := time.Now()
		rec := &statusRecorder{ResponseWriter: w}
		finished := false
		// Deferred so a panicking handler is still counted (as the 500 the
		// recoverer above is about to send).
		defer func() {
			status := rec.status
			if !finished {
				status = http.StatusInternalServerError
			} else if status == 0 {
				status = http.StatusOK
			}
			elapsed := time.Since(start)
			// r.Pattern was filled in by the mux while routing: "GET /api/orders/{id}",
			// not the raw path, so the label set stays small.
			route := r.Pattern
			if route != "GET /api/shop/stream" { // a stream lasts for hours; its duration says nothing
				a.Metrics.ObserveHTTP(route, r.Method, status, elapsed)
			}
			if rec.code != "" {
				a.Metrics.HTTPError(route, rec.code)
			} else if status >= 500 {
				a.Metrics.HTTPError(route, "internal")
			}
			a.Log.Info("http", "method", r.Method, "path", r.URL.Path, "status", status,
				"ms", elapsed.Milliseconds())
		}()
		next.ServeHTTP(rec, r)
		finished = true
	})
}

func (a *api) recoverer(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer func() {
			if v := recover(); v != nil {
				if v == http.ErrAbortHandler {
					panic(v)
				}
				a.Log.Error("panic in handler", "panic", v, "path", r.URL.Path)
				writeError(w, http.StatusInternalServerError, "internal", "เกิดข้อผิดพลาด")
			}
		}()
		next.ServeHTTP(w, r)
	})
}
