package main

import (
	"context"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"syscall"
	"time"

	"auto-novel/internal/handler"
	"auto-novel/internal/httpx"
	"auto-novel/internal/infra"
	"auto-novel/internal/repository"
	"auto-novel/internal/usecase"

	"github.com/go-chi/chi/v5"
	"github.com/go-chi/chi/v5/middleware"
	"github.com/go-chi/httplog/v3"
)

func env(key, fallback string) string {
	if value, ok := os.LookupEnv(key); ok {
		return value
	}
	return fallback
}

func main() {
	logger := slog.New(slog.NewTextHandler(os.Stdout, nil))
	slog.SetDefault(logger)

	httpx.AccessTokenSecret = os.Getenv("ACCESS_TOKEN_SECRET")
	if httpx.AccessTokenSecret == "" {
		slog.Error("ACCESS_TOKEN_SECRET is required")
		os.Exit(1)
	}

	port, err := strconv.Atoi(env("DB_PORT", "5432"))
	if err != nil {
		port = 5432
	}
	db, err := infra.NewSQLDB(
		env("DB_HOST", "localhost"), port, env("DB_USER", "auto-novel"),
		os.Getenv("DB_PASSWORD"), env("DB_NAME", "auto-novel"),
	)
	if err != nil {
		slog.Error("Configure database failed", "error", err)
		os.Exit(1)
	}
	defer db.Close()
	client, err := infra.NewR2Client(infra.R2Config{
		AccountID:       os.Getenv("R2_ACCOUNT_ID"),
		AccessKeyID:     os.Getenv("R2_ACCESS_KEY_ID"),
		SecretAccessKey: os.Getenv("R2_SECRET_ACCESS_KEY"),
	})
	if err != nil {
		slog.Error("Configure R2 failed", "error", err)
		os.Exit(1)
	}
	objects, err := repository.NewObjectRepository(client, os.Getenv("R2_BUCKET"), os.Getenv("R2_PUBLIC_BASE_URL"))
	if err != nil {
		slog.Error("Configure object repository failed", "error", err)
		os.Exit(1)
	}

	bannerUsecase := usecase.NewBannerUsecase(repository.NewBannerRepository(db), objects)
	bannerHandler := handler.NewBannerHandler(bannerUsecase)
	var volumeUsecase *usecase.VolumeUsecase
	if root := os.Getenv("VOLUME_STORAGE_PATH"); root != "" {
		files, err := repository.NewSourceStore(root)
		if err != nil {
			slog.Error("Configure volume storage failed", "error", err)
			os.Exit(1)
		}
		volumeUsecase = usecase.NewVolumeUsecase(repository.NewTransactionRunner(db), repository.NewVolumeRepository(db), files, objects)
	}

	router := chi.NewRouter()
	router.Use(middleware.Recoverer)

	router.Get("/health", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("OK\n"))
	})
	router.Route("/v1", func(router chi.Router) {
		router.Use(httplog.RequestLogger(slog.Default(), &httplog.Options{
			Level:         slog.LevelInfo,
			Schema:        httplog.SchemaECS,
			RecoverPanics: true,
		}))
		router.Use(httpx.OptionalAccessToken)
		router.Route("/banner", bannerHandler.RegisterRoutes)
		if volumeUsecase != nil {
			// Temporary rollout restriction; keep the reader's resource URLs stable.
			router.With(httpx.RequireAdmin).Route("/wenku", handler.NewVolumeHandler(volumeUsecase).RegisterRoutes)
		}
		router.Route("/admin", func(router chi.Router) {
			router.Use(httpx.RequireAdmin)
			router.Route("/banner", bannerHandler.RegisterAdminRoutes)
			if volumeUsecase != nil {
				router.Route("/wenku", handler.NewVolumeHandler(volumeUsecase).RegisterAdminRoutes)
			}
		})
	})

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	server := &http.Server{Addr: ":8101", Handler: router, ReadHeaderTimeout: 10 * time.Second}
	listener, err := net.Listen("tcp", server.Addr)
	if err != nil {
		slog.Error("Listen failed", "error", err)
		os.Exit(1)
	}
	slog.Info("Listening on localhost:8101...")
	errCh := make(chan error, 1)
	go func() { errCh <- server.Serve(listener) }()
	select {
	case <-ctx.Done():
		shutdown, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		err = server.Shutdown(shutdown)
	case err = <-errCh:
		stop()
	}
	if err != nil && !errors.Is(err, http.ErrServerClosed) {
		slog.Error("HTTP server failed", "error", err)
		os.Exit(1)
	}
}
