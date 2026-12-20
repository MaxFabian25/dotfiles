.PHONY: setup check lint format test validate eval-test

# The TypeScript tools run on the repository's Bun workspace; the Markdown linter and the
# validator's Markdown parser come from this folder's npm lockfile.
setup:
	cd ../.. && bun install --frozen-lockfile
	npm ci

check: lint test validate

# npm ci writes this file, so a fresh checkout or worktree installs the npm tools before first use.
node_modules/.package-lock.json: package-lock.json
	npm ci

# Type-checks, lints and format-checks the TypeScript here with the rest of the repository.
lint: node_modules/.package-lock.json
	cd ../.. && bun run check && bun run format:check
	npm run lint:markdown

format:
	cd ../.. && bun fmt

vitest = TEST_BUN_OPTIONS="$$BUN_OPTIONS" BUN_OPTIONS="$$BUN_OPTIONS --no-env-file" bun --no-env-file ../../node_modules/vite-plus/bin/vp test run

# Runs the shipped skill scripts on Bun and, when it is on PATH, on Node.
test: node_modules/.package-lock.json
	$(vitest) --dir ./tests

validate: node_modules/.package-lock.json
	bun scripts/validate-release.ts --source plugin --json

eval-test:
	$(vitest) --dir ./eval/tests
