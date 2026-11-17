#!/bin/sh
# Browser test (two pages, sync, offline outbox, export, clear) in the official Playwright image.
# Usage: test/e2e/run.sh        Needs Docker. Uses the dev listener (no login) inside the container only.
set -e
cd "$(dirname "$0")/../.."
docker run --rm --init -v "$PWD":/app:ro -w /tmp mcr.microsoft.com/playwright:v1.56.1-noble \
  sh -c 'mkdir -p /tmp/e2e && cd /tmp/e2e && npm init -y >/dev/null && PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm i -s playwright@1.56.1 >/dev/null && cp /app/test/e2e/browser.mjs . && node browser.mjs' \
  | grep -E '^(PASS|FAIL|  )'
