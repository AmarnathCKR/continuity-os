.DEFAULT_GOAL := help
PNPM := corepack pnpm
COMPOSE_ANY := docker compose --env-file .env -f infrastructure/compose/compose.yaml
COMPOSE := $(COMPOSE_ANY) --profile core
COMPOSE_EVENTS := $(COMPOSE_ANY) --profile events
# For commands that concern every container, whichever profile started it.
COMPOSE_ALL := $(COMPOSE_ANY) --profile core --profile events
# Every Go module in the repository, as a relative directory. Go refuses one that go.work does not list.
GO_MODULES = $(or $(patsubst %/go.mod,./%,$(shell git ls-files '*go.mod')),$(error git lists no go.mod))
GO_PACKAGES = $(addsuffix /...,$(GO_MODULES))

.PHONY: help doctor setup infra-up infra-down infra-status infra-logs infra-reset \
	db-bootstrap keycloak-bootstrap migrate migrate-down test-integration test-keycloak api openapi \
	console test-console test-browser test-e2e seed gateway simulate relay worker dlq-replay events-up events-down test-events \
	openapi-check lint format typecheck test go-check policy hygiene security check

help: ## List commands
	@grep -hE '^[a-z-]+:.*## ' $(MAKEFILE_LIST) | awk -F ':.*## ' '{printf "  %-19s %s\n", $$1, $$2}'

doctor: ## Check required local tools
	@node scripts/doctor.ts

setup: ## Install dependencies, create .env, enable git hooks
	$(PNPM) install --frozen-lockfile
	@node scripts/create-env.ts
	@git config --local core.hooksPath .githooks

infra-up: ## Start PostgreSQL, Redis and Keycloak, and wait until healthy
	$(COMPOSE) up -d --wait

infra-down: ## Stop every container, Kafka too; keep data
	$(COMPOSE_ALL) down

infra-status: ## Show container status
	$(COMPOSE_ALL) ps

infra-logs: ## Follow container logs
	$(COMPOSE_ALL) logs -f --tail=100

infra-reset: ## DESTRUCTIVE: stop containers and delete local data
	@printf 'This deletes all local ContinuityOS database data. Type "reset" to continue: '; \
	read answer; [ "$$answer" = "reset" ] || { echo "Cancelled."; exit 1; }
	$(COMPOSE_ALL) down --volumes

events-up: ## Start Kafka and create its topics; safe to repeat
	$(COMPOSE_EVENTS) up -d --wait kafka
	$(COMPOSE_EVENTS) run --rm kafka-topics

events-down: ## Stop Kafka, keep its data
	$(COMPOSE_EVENTS) rm --stop --force kafka kafka-topics

db-bootstrap: ## Create or update database roles; keeps data
	$(COMPOSE) up -d --wait postgres
	$(COMPOSE) exec -T postgres sh /docker-entrypoint-initdb.d/01-roles.sh
	$(COMPOSE) exec -T postgres sh -c 'psql -v ON_ERROR_STOP=1 -q -U "$$POSTGRES_USER" -d "$$POSTGRES_DB" -f /docker-entrypoint-initdb.d/02-database.sql'

keycloak-bootstrap: ## Create or update the local realm and test users; keeps data
	$(COMPOSE) up -d --wait keycloak
	@node scripts/keycloak-bootstrap.ts

migrate: ## Apply database migrations
	$(PNPM) --filter @continuityos/control-api migrate

migrate-down: ## Undo the latest database migration
	$(PNPM) --filter @continuityos/control-api migrate down

test-integration: ## Run database tests; needs PostgreSQL running
	$(PNPM) --filter @continuityos/control-api test:integration
	@# The Go tests get their own migrated database, made and dropped by the control API's harness.
	cd services/control-api && node scripts/with-test-database.ts sh -c 'cd ../ingestion-gateway && \
		go test -race -count=1 -timeout 2m -tags integration ./internal/app/ ./internal/database/ ./internal/ingest/'
	@# A database of its own: the relay drains the queue of every organization, also of the tests above.
	cd services/control-api && node scripts/with-test-database.ts sh -c 'cd ../ingestion-gateway && \
		go test -race -count=1 -timeout 2m -tags integration ./internal/relay/'
	cd services/control-api && node scripts/with-test-database.ts sh -c 'cd ../event-worker && \
		go test -race -count=1 -timeout 2m -tags integration ./internal/worker/'

test-events: ## Check the relay and the worker against the real Kafka (needs make infra-up and make events-up)
	cd services/control-api && node scripts/with-test-database.ts sh -c 'cd ../ingestion-gateway && \
		go test -race -count=1 -timeout 3m -tags "integration events" -run TestKafka ./internal/relay/'
	cd services/control-api && node scripts/with-test-database.ts sh -c 'cd ../event-worker && \
		go test -race -count=1 -timeout 5m -tags "integration events" -run TestKafka ./internal/worker/'

test-keycloak: ## Check sign-in and tokens against the local Keycloak
	$(PNPM) --filter @continuityos/control-api test:keycloak

api: ## Run the control API and restart it on changes
	$(PNPM) --filter @continuityos/control-api dev

console: ## Run the web console on http://localhost:3000 and reload on changes
	$(PNPM) --filter @continuityos/console dev

test-console: ## Check console sessions against the local Redis and Keycloak
	$(PNPM) --filter @continuityos/console test:integration

gateway: ## Run the ingestion gateway on 127.0.0.1:8090 (needs make migrate)
	@node scripts/go-service.ts gateway

relay: ## Publish stored events to Kafka (needs make events-up)
	@node scripts/go-service.ts relay

worker: ## Build correlation summaries from the stream (needs make events-up)
	@node scripts/go-service.ts worker

dlq-replay: ## Send dead letters back to the stream. FROM=0 TO=9, or SINCE= UNTIL=; optional REASON= DRY_RUN=1
	@node scripts/go-service.ts dlq-replay $(if $(FROM),'--from=$(FROM)') $(if $(TO),'--to=$(TO)') \
		$(if $(SINCE),'--since=$(SINCE)') $(if $(UNTIL),'--until=$(UNTIL)') $(if $(REASON),'--reason=$(REASON)') \
		$(if $(DRY_RUN),'--dry-run=$(DRY_RUN)')

seed: ## Create demo data through the API (needs make api): Acme Retail with alice, bob and sample-commerce
	$(PNPM) --filter @continuityos/control-api seed

simulate: ## Send sample checkouts through a proxy that loses answers (needs make gateway and make seed). CHECKOUTS=20
	@node apps/sample-commerce/src/main.ts $(CHECKOUTS)

test-e2e: ## Build the console and run the journeys across the whole local stack (needs make events-up)
	$(PNPM) --filter @continuityos/console build
	$(PNPM) --filter @continuityos/e2e test:e2e

test-browser: ## Build the console and check sign-in in Chromium, Firefox and WebKit
	$(PNPM) --filter @continuityos/console build
	$(PNPM) --filter @continuityos/console test:browser

openapi: ## Regenerate docs/api/openapi.json and the console's API client from the control API
	$(PNPM) --filter @continuityos/control-api openapi
	$(PNPM) --filter @continuityos/api-client generate

openapi-check: ## Fail if docs/api/openapi.json or the API client is out of date
	$(PNPM) --filter @continuityos/control-api openapi:check
	$(PNPM) --filter @continuityos/api-client generate:check

lint: ## Lint and check formatting
	$(PNPM) lint

format: ## Fix formatting and safe lint issues
	$(PNPM) format

typecheck: ## Type-check TypeScript
	$(PNPM) typecheck

test: ## Run unit tests
	$(PNPM) test

go-check: ## Check formatting, vet and run unit tests with the race detector in every Go module
	@unformatted="$$(gofmt -l $(GO_MODULES))" && \
		{ [ -z "$$unformatted" ] || { echo "Not gofmt-formatted: $$unformatted"; exit 1; }; }
	@# With every tag, vet checks every file, tagged or not, in one pass.
	go vet -tags "integration events" $(GO_PACKAGES)
	@# These packages read files outside their Go module: settings reads .env.example, the others read the
	@# shared fixtures, and envelope runs the TypeScript validator. Go cannot tell when their cached results are
	@# stale, so they always run.
	go test -race -timeout 2m $$(go list $(GO_PACKAGES) | grep -vE '/(platform/settings|internal/(envelope|relay|worker|engine))$$')
	go test -race -count=1 -timeout 2m ./services/internal/platform/settings/ ./services/event-worker/internal/worker/ \
		./services/event-worker/internal/engine/ $(addprefix ./services/ingestion-gateway/internal/,envelope/ relay/)

policy: ## Check the zero-cost and safety guardrails
	@node scripts/check-policy.ts

hygiene: ## Check tracked files for secrets, invalid JSON and whitespace errors
	@python3 scripts/ci/validate_repo.py
	@git diff --check HEAD

security: ## Scan git history for secrets and audit dependencies
	@command -v gitleaks >/dev/null || { echo "gitleaks is missing: brew install gitleaks"; exit 1; }
	gitleaks git --redact --no-banner .
	$(PNPM) audit

check: hygiene policy lint typecheck test go-check openapi-check ## Run everything that should pass before a push
