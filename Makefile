.PHONY: help test audit gates smoke scaffold status doctor verify

help: ## Show available Pocket Cloud commands
	@grep -E '^[a-zA-Z0-9_-]+:.*##' $(MAKEFILE_LIST) | awk 'BEGIN {FS = ":.*## "}; {printf "  make %-12s %s\n", $$1, $$2}'

test: ## Run all Pocket Cloud unit & integration tests (shared, controller, apps)
	node scripts/run-tests.js

audit: ## Run Pocket Cloud architecture & consistency audit
	node scripts/audit-repo.js

gates: ## Run Pocket Cloud audit + optional external strict gates (cbg, dbg, drift, sbg)
	node scripts/audit-repo.js --gates

smoke: ## Run headless Chromium Playwright UI smoke suite across all apps
	node scripts/ui-smoke.mjs

eval-g2: ## Run live E2E LLM + Knowledge Graph evals for Even G2 Polly Call & KG Co-Pilot
	node scripts/run-g2-eval.js --strict

scaffold: ## Scaffold a new pattern-compliant app (NAME=... PORT=...)
	@test -n "$(NAME)" && test -n "$(PORT)" || { echo "Usage: make scaffold NAME=my-app PORT=3900"; exit 1; }
	node scripts/scaffold-app.js $(NAME) --port $(PORT)

status: ## Show live cluster fleet status
	./scripts/clusterctl status

doctor: ## Diagnose and auto-heal cluster drift
	./scripts/clusterctl doctor --fix

verify: ## Run deterministic live cluster verification
	./scripts/verify-cluster.sh
