// Package obs is the shop's observability: Prometheus metrics for what an
// operator needs during a rush ("is it slow, is it failing, is something
// backing up?") and the HTTP listener that serves them.
//
// Every metric answers a question someone would otherwise ask by reading logs:
//
//	http_request_duration_seconds   how slow is each endpoint (p95/p99)?
//	http_errors_total               which rejections or failures, by API code?
//	orders_created_total            how many orders, cash vs PromptPay?
//	db_pool_*                       are requests waiting for a database connection?
//	webhook_queue_*                 is LINE traffic backing up (503s are next)?
//	kitchen_stream_*                how many kitchen screens, and did one miss events?
//	notifications_*                 are "your food is ready" messages stuck?
//	orders_last_24h                 how many orders are in each state (stuck PENDING_PAYMENT?)
//	chat_order_*                    how chat ordering ends, and what it costs in tokens
//
// All methods are safe on a nil *Metrics, so tests and code paths without
// metrics need no checks.
package obs

import (
	"context"
	"errors"
	"net/http"
	"os"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/collectors"
	"github.com/prometheus/client_golang/prometheus/promhttp"
)

type Metrics struct {
	reg *prometheus.Registry

	httpDuration *prometheus.HistogramVec
	httpErrors   *prometheus.CounterVec
	ordersMade   *prometheus.CounterVec
	chatOutcome  *prometheus.CounterVec
	chatTokens   *prometheus.CounterVec
}

// New builds the registry with Go runtime and process metrics included.
func New() *Metrics {
	m := &Metrics{
		reg: prometheus.NewRegistry(),
		httpDuration: prometheus.NewHistogramVec(prometheus.HistogramOpts{
			Name: "http_request_duration_seconds",
			Help: "Time to answer an HTTP request, by route pattern.",
			// The interesting range is 5 ms to a few seconds; a rush shows up as the upper buckets filling.
			Buckets: []float64{.005, .01, .025, .05, .1, .25, .5, 1, 2.5, 5},
		}, []string{"route", "method", "status"}),
		httpErrors: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "http_errors_total",
			Help: "API error responses by route and error code (sold_out, slot_full, internal...).",
		}, []string{"route", "code"}),
		ordersMade: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "orders_created_total",
			Help: "Orders created (not idempotent replays), by payment method.",
		}, []string{"payment"}),
		chatOutcome: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "chat_order_messages_total",
			Help: "Chat messages handled by chat ordering, by outcome (draft, no_order, model_error, rate_limited, too_long, error).",
		}, []string{"outcome"}),
		chatTokens: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "chat_order_tokens_total",
			Help: "Model tokens spent on chat ordering, by direction (input/output): multiply by the model's price for the bill.",
		}, []string{"direction"}),
	}
	m.reg.MustRegister(
		collectors.NewGoCollector(),
		collectors.NewProcessCollector(collectors.ProcessCollectorOpts{}),
		m.httpDuration, m.httpErrors, m.ordersMade, m.chatOutcome, m.chatTokens,
	)
	return m
}

// Handler serves the metrics in Prometheus text format.
func (m *Metrics) Handler() http.Handler {
	return promhttp.HandlerFor(m.reg, promhttp.HandlerOpts{})
}

// Register adds more collectors (gauges that read live state at scrape time).
func (m *Metrics) Register(c ...prometheus.Collector) {
	if m != nil {
		m.reg.MustRegister(c...)
	}
}

// ObserveHTTP records one finished request. Route must be the mux pattern, not
// the raw path, or every order id would become its own time series.
func (m *Metrics) ObserveHTTP(route, method string, status int, d time.Duration) {
	if m == nil {
		return
	}
	if route == "" {
		route = "unmatched"
	}
	m.httpDuration.WithLabelValues(route, method, strconv.Itoa(status)).Observe(d.Seconds())
}

func (m *Metrics) HTTPError(route, code string) {
	if m == nil {
		return
	}
	if route == "" {
		route = "unmatched"
	}
	m.httpErrors.WithLabelValues(route, code).Inc()
}

func (m *Metrics) OrderCreated(payment string) {
	if m != nil {
		m.ordersMade.WithLabelValues(payment).Inc()
	}
}

func (m *Metrics) ChatOutcome(outcome string) {
	if m != nil {
		m.chatOutcome.WithLabelValues(outcome).Inc()
	}
}

func (m *Metrics) ChatTokens(in, out int64) {
	if m != nil {
		m.chatTokens.WithLabelValues("input").Add(float64(in))
		m.chatTokens.WithLabelValues("output").Add(float64(out))
	}
}

// Serve runs the metrics listener until ctx ends. It is a separate port from
// the public API so the reverse proxy never exposes it to customers.
func (m *Metrics) Serve(ctx context.Context, addr string) error {
	mux := http.NewServeMux()
	mux.Handle("GET /metrics", m.Handler())
	srv := &http.Server{Addr: addr, Handler: mux, ReadHeaderTimeout: 5 * time.Second}
	go func() {
		<-ctx.Done()
		sctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		_ = srv.Shutdown(sctx)
	}()
	if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	return nil
}

// ---- gauges that read live state at scrape time ----

// RegisterPool exports pgx pool statistics. A rising db_pool_empty_acquires or
// acquire wait means requests queue for a connection: the pool is the bottleneck.
func (m *Metrics) RegisterPool(stat func() *pgxpool.Stat) {
	if m == nil {
		return
	}
	g := func(name, help string, f func(*pgxpool.Stat) float64) prometheus.Collector {
		return prometheus.NewGaugeFunc(prometheus.GaugeOpts{Name: name, Help: help}, func() float64 { return f(stat()) })
	}
	c := func(name, help string, f func(*pgxpool.Stat) float64) prometheus.Collector {
		return prometheus.NewCounterFunc(prometheus.CounterOpts{Name: name, Help: help}, func() float64 { return f(stat()) })
	}
	m.reg.MustRegister(
		g("db_pool_connections_max", "Pool size limit.", func(s *pgxpool.Stat) float64 { return float64(s.MaxConns()) }),
		g("db_pool_connections_acquired", "Connections in use right now.", func(s *pgxpool.Stat) float64 { return float64(s.AcquiredConns()) }),
		g("db_pool_connections_idle", "Idle connections.", func(s *pgxpool.Stat) float64 { return float64(s.IdleConns()) }),
		c("db_pool_empty_acquires_total", "Acquires that had to wait because every connection was busy.", func(s *pgxpool.Stat) float64 { return float64(s.EmptyAcquireCount()) }),
		c("db_pool_acquire_wait_seconds_total", "Total time spent waiting for a connection.", func(s *pgxpool.Stat) float64 { return s.AcquireDuration().Seconds() }),
	)
}

// RegisterBackup exports when the last backup finished. The backup container
// touches statusFile only after a backup was written, read back and (if
// configured) copied off the machine, so this timestamp stops moving when any
// of that breaks. A missing file reads as 0 (never backed up).
func (m *Metrics) RegisterBackup(statusFile string) {
	if m == nil || statusFile == "" {
		return
	}
	m.reg.MustRegister(prometheus.NewGaugeFunc(prometheus.GaugeOpts{
		Name: "backup_last_success_timestamp_seconds",
		Help: "Unix time of the last fully successful database backup (0 = none yet). Alert when time() minus this exceeds a day.",
	}, func() float64 {
		fi, err := os.Stat(statusFile)
		if err != nil {
			return 0
		}
		return float64(fi.ModTime().Unix())
	}))
}

// RegisterQueues exports in-process queue depths and the kitchen stream state.
func (m *Metrics) RegisterQueues(webhookLen, webhookCap func() int, hubDropped, hubSubscribers func() int64) {
	if m == nil {
		return
	}
	m.reg.MustRegister(
		prometheus.NewGaugeFunc(prometheus.GaugeOpts{Name: "webhook_queue_length", Help: "LINE webhook events waiting for a worker."},
			func() float64 { return float64(webhookLen()) }),
		prometheus.NewGaugeFunc(prometheus.GaugeOpts{Name: "webhook_queue_capacity", Help: "Size of that queue: at capacity the webhook answers 503."},
			func() float64 { return float64(webhookCap()) }),
		prometheus.NewCounterFunc(prometheus.CounterOpts{Name: "kitchen_stream_dropped_events_total", Help: "Events skipped because a kitchen screen was too slow (it reloads on reconnect)."},
			func() float64 { return float64(hubDropped()) }),
		prometheus.NewGaugeFunc(prometheus.GaugeOpts{Name: "kitchen_stream_subscribers", Help: "Kitchen screens connected right now."},
			func() float64 { return float64(hubSubscribers()) }),
	)
}

// OpsSnapshot is what the database can tell about work waiting to be done.
type OpsSnapshot struct {
	NotificationsByStatus map[string]int64 // PENDING, SENDING, SENT, FAILED (last 24 h for SENT)
	OldestPendingSeconds  float64          // age of the oldest due, unsent notification
	OrdersByStatus        map[string]int64 // orders created in the last 24 h
}

type OpsSource interface {
	OpsSnapshot(ctx context.Context) (OpsSnapshot, error)
}

// RegisterOps exports database-derived gauges. The query runs at scrape time
// (every ~15 s) with a short timeout, so a slow database cannot hang the scrape.
func (m *Metrics) RegisterOps(src OpsSource) {
	if m != nil {
		m.reg.MustRegister(&opsCollector{src: src})
	}
}

type opsCollector struct{ src OpsSource }

var (
	notifDesc   = prometheus.NewDesc("notifications", "Notifications by status (SENT counts the last 24 h).", []string{"status"}, nil)
	notifAge    = prometheus.NewDesc("notifications_oldest_pending_seconds", "Age of the oldest notification that is due and not sent. Growing = the LINE sender is stuck.", nil, nil)
	ordersDesc  = prometheus.NewDesc("orders_last_24h", "Orders created in the last 24 h by status. Many PENDING_PAYMENT = customers not paying.", []string{"status"}, nil)
	scrapeOKDsc = prometheus.NewDesc("ops_snapshot_up", "1 if the database snapshot behind these gauges worked.", nil, nil)
)

func (c *opsCollector) Describe(ch chan<- *prometheus.Desc) {
	ch <- notifDesc
	ch <- notifAge
	ch <- ordersDesc
	ch <- scrapeOKDsc
}

func (c *opsCollector) Collect(ch chan<- prometheus.Metric) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	snap, err := c.src.OpsSnapshot(ctx)
	if err != nil {
		ch <- prometheus.MustNewConstMetric(scrapeOKDsc, prometheus.GaugeValue, 0)
		return
	}
	ch <- prometheus.MustNewConstMetric(scrapeOKDsc, prometheus.GaugeValue, 1)
	for s, n := range snap.NotificationsByStatus {
		ch <- prometheus.MustNewConstMetric(notifDesc, prometheus.GaugeValue, float64(n), s)
	}
	ch <- prometheus.MustNewConstMetric(notifAge, prometheus.GaugeValue, snap.OldestPendingSeconds)
	for s, n := range snap.OrdersByStatus {
		ch <- prometheus.MustNewConstMetric(ordersDesc, prometheus.GaugeValue, float64(n), s)
	}
}
