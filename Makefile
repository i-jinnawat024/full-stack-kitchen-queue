# Run `make help` to see the targets.
-include .env
export

COMPOSE ?= docker-compose
NODE    := . ~/.nvm/nvm.sh >/dev/null && nvm use >/dev/null &&

.PHONY: help setup db-up db-down db-reset migrate seed backend web test test-integration eval loadtest build run-prod psql

help:
	@grep -hE '^[a-z-]+:.*## ' $(MAKEFILE_LIST) | awk -F':.*## ' '{printf "  %-18s %s\n", $$1, $$2}'

setup: ## First-time setup: env files, Postgres, menu, npm packages
	@test -f .env || cp .env.example .env
	@test -f web/.env.local || cp web/.env.example web/.env.local
	$(MAKE) db-up migrate seed
	cd web && $(NODE) npm install

db-up: ## Start Postgres (port 5433)
	$(COMPOSE) up -d db
	@until $(COMPOSE) exec -T db pg_isready -U food -d food >/dev/null 2>&1; do sleep 1; done

db-down: ## Stop Postgres (data is kept)
	$(COMPOSE) down

db-reset: ## Delete ALL local data and start an empty Postgres
	$(COMPOSE) down -v
	$(MAKE) db-up

migrate: ## Apply database migrations (the server also does this on start)
	cd backend && go run ./cmd/server migrate

seed: ## Insert the sample menu (only if the menu is empty)
	$(COMPOSE) exec -T db psql -U food -d food < backend/seed.sql

psql: ## Open a SQL shell on the dev database
	$(COMPOSE) exec db psql -U food -d food

backend: ## Run the Go server on :8080
	cd backend && go run ./cmd/server

web: ## Run the Vite dev server on :5173 (proxies /api to :8080)
	cd web && $(NODE) npm run dev

test: ## Unit tests with the race detector
	cd backend && go test -race ./...

test-integration: ## Unit + Postgres integration tests (concurrency, idempotency)
	cd backend && TEST_DATABASE_URL="$(TEST_DATABASE_URL)" go test -race -count=1 ./...

eval: ## Score the chat-order model on backend/internal/nlorder/testdata/eval.jsonl (calls the API, costs money)
	cd backend && EVAL=1 go test -run 'TestEval$$' -v -count=1 -timeout 10m ./internal/nlorder

loadtest: ## Simulate a lunch rush with k6 on a throwaway DB + server (CUSTOMERS=200 DURATION=5m)
	./loadtest/run.sh

build: ## Build the frontend and a single server binary that serves it
	cd web && $(NODE) npm run build
	cd backend && go build -o bin/server ./cmd/server

run-prod: build ## Run the built binary serving web/dist (still uses your .env)
	cd backend && WEB_DIR=../web/dist ./bin/server
