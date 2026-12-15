// Command server runs the whole backend in one process: the HTTP API, the
// kitchen event hub and the background workers.
//
// Every long-running piece is a goroutine started from an errgroup. They all
// share one context: Ctrl-C or SIGTERM cancels it, each goroutine winds down,
// and main returns only when all of them have stopped (graceful shutdown).
package main

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/anthropics/anthropic-sdk-go/v2/option"
	"golang.org/x/sync/errgroup"
	"golang.org/x/time/rate"

	"lineorder/internal/config"
	"lineorder/internal/httpapi"
	"lineorder/internal/line"
	"lineorder/internal/nlorder"
	"lineorder/internal/obs"
	"lineorder/internal/realtime"
	"lineorder/internal/service"
	"lineorder/internal/store"
	"lineorder/internal/worker"
)

// httpChat turns a possibly-nil *Service into an interface value that is truly
// nil when chat ordering is off (a nil pointer inside an interface is not nil).
func httpChat(c *nlorder.Service) httpapi.ChatReplier {
	if c == nil {
		return nil
	}
	return c
}

func main() {
	// `server healthcheck` is for the container's HEALTHCHECK: the final image
	// has no curl or shell, so the binary checks itself.
	if len(os.Args) > 1 && os.Args[1] == "healthcheck" {
		os.Exit(healthcheck())
	}

	// LOG_LEVEL=warn drops the per-request access log: useful under load tests.
	var level slog.Level
	if err := level.UnmarshalText([]byte(os.Getenv("LOG_LEVEL"))); err != nil && os.Getenv("LOG_LEVEL") != "" {
		level = slog.LevelInfo
	}
	log := slog.New(slog.NewTextHandler(os.Stdout, &slog.HandlerOptions{Level: level}))
	if err := run(log); err != nil {
		log.Error("server stopped with error", "err", err)
		os.Exit(1)
	}
}

func run(log *slog.Logger) error {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	cfg, err := config.Load()
	if err != nil {
		return err
	}
	if cfg.DevAuth {
		log.Warn("DEV_AUTH is on: anyone can act as any customer. Local development only.",
			"shop_pin", cfg.ShopPIN)
	}

	st, err := store.New(ctx, cfg.DatabaseURL, cfg.Location)
	if err != nil {
		return err
	}
	defer st.Close()
	if err := st.Migrate(ctx); err != nil {
		return err
	}
	if len(os.Args) > 1 && os.Args[1] == "migrate" {
		log.Info("migrations applied")
		return nil
	}

	// LINE: the real client when a token is configured, otherwise one that
	// only logs, so everything runs locally without a LINE account.
	var (
		pusher   line.Pusher
		replier  line.Replier
		verifier line.IDTokenVerifier
	)
	if cfg.LineChannelAccessToken != "" {
		c := line.NewClient(cfg.LineChannelAccessToken, cfg.LineLoginChannelID)
		pusher, replier = c, c
	} else {
		fake := line.LogClient{Log: log}
		pusher, replier = fake, fake
		log.Warn("LINE_CHANNEL_ACCESS_TOKEN not set: LINE messages are logged, not sent")
	}
	if cfg.LineLoginChannelID != "" {
		verifier = line.NewCachingVerifier(line.NewClient("", cfg.LineLoginChannelID), 5*time.Minute)
	}

	hub := realtime.NewHub()
	notifier := worker.NewNotifier(st, pusher, cfg.NotifyWorkers, log)
	orders := service.NewOrders(st, hub, notifier.Wake)

	// Bounded queue between the webhook handler and its workers. Its size is
	// a deliberate limit: when it is full the handler says 503 (backpressure)
	// instead of letting memory grow without bound.
	webhookEvents := make(chan line.Event, 256)

	g, gctx := errgroup.WithContext(ctx)

	liffURL := "https://liff.line.me/" + cfg.LiffID
	if cfg.LiffID == "" {
		liffURL = "(ยังไม่ได้ตั้งค่า LIFF_ID)"
	}

	var metrics *obs.Metrics
	if cfg.MetricsAddr != "" {
		metrics = obs.New()
		metrics.RegisterPool(st.PoolStat)
		metrics.RegisterOps(st)
		metrics.RegisterBackup(cfg.BackupStatusFile)
	}

	// Ordering by chat message. Without a key the shop works exactly as in
	// Phase 2: any chat is answered with the ordering link.
	var chat *nlorder.Service
	if cfg.AnthropicAPIKey != "" {
		claude := nlorder.NewClaude(cfg.AnthropicModel, option.WithAPIKey(cfg.AnthropicAPIKey))
		// Token counts only, never the customer's text: this is how the bill is watched.
		claude.OnUsage = func(in, out int64) {
			log.Info("chat order model call", "input_tokens", in, "output_tokens", out)
			metrics.ChatTokens(in, out)
		}
		chat = &nlorder.Service{
			Extractor: claude,
			Menu:      st,
			Drafts:    st,
			LiffURL:   liffURL,
			Loc:       cfg.Location,
			Log:       log,
			// One customer: 3 messages at once, then one every 10 s.
			PerUser: nlorder.NewUserLimiter(10*time.Second, 3),
			// The whole shop: at most 2 model calls a second (burst 10), which caps the bill.
			Global:    rate.NewLimiter(2, 10),
			OnOutcome: metrics.ChatOutcome,
		}
		log.Info("chat ordering on", "model", cfg.AnthropicModel)
	} else {
		log.Info("ANTHROPIC_API_KEY not set: chat ordering is off, chats get the ordering link")
	}

	srv := &http.Server{
		Addr: cfg.HTTPAddr,
		Handler: httpapi.NewHandler(httpapi.Deps{
			Orders:            orders,
			Store:             st,
			Hub:               hub,
			Verifier:          verifier,
			DevAuth:           cfg.DevAuth,
			ShopPIN:           cfg.ShopPIN,
			SessionSecret:     cfg.SessionSecret,
			LineChannelSecret: cfg.LineChannelSecret,
			WebhookEvents:     webhookEvents,
			AppCtx:            gctx,
			Log:               log,
			WebDir:            cfg.WebDir,
			PromptPayID:       cfg.PromptPayID,
			PayWithin:         cfg.PendingPaymentTTL,
			Chat:              httpChat(chat),
			Metrics:           metrics,
		}),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       15 * time.Second,
		WriteTimeout:      30 * time.Second, // the SSE handler lifts this for its own stream
		IdleTimeout:       120 * time.Second,
	}

	metrics.RegisterQueues(
		func() int { return len(webhookEvents) }, func() int { return cap(webhookEvents) },
		hub.Dropped, hub.Subscribers)
	if metrics != nil {
		g.Go(func() error {
			log.Info("metrics listening", "addr", cfg.MetricsAddr)
			return metrics.Serve(gctx, cfg.MetricsAddr)
		})
	}

	g.Go(func() error { hub.Run(gctx); return nil })
	g.Go(func() error { return notifier.Run(gctx) })
	g.Go(func() error {
		w := &worker.WebhookWorker{Store: st, Replier: replier, LiffURL: liffURL, Workers: cfg.WebhookWorkers, Log: log}
		w.Chat = httpChat(chat)
		return w.Run(gctx, webhookEvents)
	})
	g.Go(func() error { return worker.RunExpirer(gctx, orders, time.Minute, log) })
	g.Go(func() error {
		log.Info("listening", "addr", cfg.HTTPAddr)
		if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			return err
		}
		return nil
	})
	g.Go(func() error {
		<-gctx.Done()
		log.Info("shutting down")
		// Stop accepting connections and give in-flight requests 10s to
		// finish. Use a fresh context: gctx is already cancelled.
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		return srv.Shutdown(shutdownCtx)
	})

	err = g.Wait()
	log.Info("all goroutines stopped")
	return err
}

// healthcheck asks the local server's /healthz (which pings the database) and
// returns the process exit code for Docker: 0 healthy, 1 not.
func healthcheck() int {
	addr := os.Getenv("HTTP_ADDR")
	if addr == "" {
		addr = ":8080"
	}
	if strings.HasPrefix(addr, ":") {
		addr = "127.0.0.1" + addr
	}
	c := http.Client{Timeout: 3 * time.Second}
	resp, err := c.Get("http://" + addr + "/healthz")
	if err != nil {
		return 1
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return 1
	}
	return 0
}
