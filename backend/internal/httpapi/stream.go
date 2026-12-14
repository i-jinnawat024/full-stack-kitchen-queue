package httpapi

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strings"
	"time"

	"lineorder/internal/line"
)

// shopStream is a Server-Sent Events stream of order events for the kitchen
// screen. Each open screen is one goroutine (this handler) plus one hub
// subscription. The screen reloads the full list on every (re)connect, so
// the stream is a "something changed" signal, never the source of truth.
func (a *api) shopStream(w http.ResponseWriter, r *http.Request) {
	rc := http.NewResponseController(w)
	// The server has a WriteTimeout for normal requests; this stream is meant
	// to stay open for hours, so lift the deadline for this response only.
	if err := rc.SetWriteDeadline(time.Time{}); err != nil {
		a.Log.Warn("sse: cannot clear write deadline", "err", err)
	}

	h := w.Header()
	h.Set("Content-Type", "text/event-stream")
	h.Set("Cache-Control", "no-cache")
	h.Set("X-Accel-Buffering", "no") // stop nginx-style proxies from buffering
	w.WriteHeader(http.StatusOK)

	events, unsubscribe := a.Hub.Subscribe()
	defer unsubscribe()

	fmt.Fprint(w, "retry: 3000\n\n") // browser reconnects after 3s if dropped
	if err := rc.Flush(); err != nil {
		return
	}

	// Proxies and phones cut idle connections; a comment line every 25s
	// keeps it alive and lets us notice a dead client.
	heartbeat := time.NewTicker(25 * time.Second)
	defer heartbeat.Stop()

	for {
		select {
		case <-r.Context().Done(): // client went away
			return
		case <-a.AppCtx.Done(): // server shutting down
			return
		case ev, ok := <-events:
			if !ok {
				return
			}
			b, _ := json.Marshal(ev)
			fmt.Fprintf(w, "event: order\ndata: %s\n\n", b)
		case <-heartbeat.C:
			fmt.Fprint(w, ": ping\n\n")
		}
		if err := rc.Flush(); err != nil {
			return
		}
	}
}

// lineWebhook verifies and enqueues LINE events, then answers 200 at once.
// The work happens in worker goroutines (see worker.WebhookWorker).
func (a *api) lineWebhook(w http.ResponseWriter, r *http.Request) {
	if a.LineChannelSecret == "" {
		writeError(w, http.StatusServiceUnavailable, "not_configured", "LINE_CHANNEL_SECRET is not set")
		return
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 1<<20))
	if err != nil {
		writeError(w, http.StatusBadRequest, "bad_body", "cannot read body")
		return
	}
	if !line.VerifySignature(a.LineChannelSecret, body, r.Header.Get("X-Line-Signature")) {
		writeError(w, http.StatusUnauthorized, "bad_signature", "invalid signature")
		return
	}
	var wb line.WebhookBody
	if err := json.Unmarshal(body, &wb); err != nil {
		writeError(w, http.StatusBadRequest, "bad_json", "invalid JSON")
		return
	}
	for _, ev := range wb.Events {
		select {
		case a.WebhookEvents <- ev:
		default:
			// Queue full = backpressure. Saying 503 lets LINE redeliver
			// later (if redelivery is on); events already queued are
			// de-duplicated by webhookEventId, so redelivery is safe.
			a.Log.Warn("webhook queue full, asking LINE to retry")
			writeError(w, http.StatusServiceUnavailable, "busy", "try again later")
			return
		}
	}
	w.WriteHeader(http.StatusOK)
}

// spaHandler serves the built frontend, sending index.html for client-side
// routes like /shop.
func spaHandler(dir string) http.Handler {
	files := http.FileServer(http.Dir(dir))
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		p := path.Clean(r.URL.Path)
		if strings.HasPrefix(p, "/api/") || strings.HasPrefix(p, "/webhook/") {
			writeError(w, http.StatusNotFound, "not_found", "no such endpoint")
			return
		}
		if st, err := os.Stat(filepath.Join(dir, filepath.FromSlash(p))); err == nil && !st.IsDir() {
			files.ServeHTTP(w, r)
			return
		}
		http.ServeFile(w, r, filepath.Join(dir, "index.html"))
	})
}
