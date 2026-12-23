#!/bin/sh
# Browser tests in the official Playwright image (repo mounted read-only at /app).
#   test/e2e/run.sh             UI: two pages, sync, offline outbox, export, clear, theme, pasted images,
#                               documents, tabs, outline, heading links, version history,
#                               the editor (formatting, lists, undo, paste, long documents).
#                               No LLM, no login.
#   test/e2e/run.sh translate   Translation against the real LLM (the llm container must be up).
#                               PART=1 or PART=2: only half of it.
#                               Uses the host network to reach llama-server on 127.0.0.1:8080;
#                               the test app and its LLM proxy listen on 127.0.0.1:8795 / 8796.
set -e
cd "$(dirname "$0")/../.."
case "${1:-ui}" in
  ui)        script="${E2E:-editor.mjs long.mjs browser.mjs images.mjs docs.mjs}"; net="" ;;
  translate) script=translate.mjs; net="--network host" ;;
  *) echo "usage: $0 [ui|translate]" >&2; exit 2 ;;
esac
# the UI tests use separate ports and data, so they run side by side
docker run --rm --init $net -e LLM_PROFILE -e LLM_UPSTREAM -e PART -v "$PWD":/app:ro ${SHOTS:+-v "$SHOTS":/shots} -w /tmp mcr.microsoft.com/playwright:v1.56.1-noble \
  sh -c "mkdir -p /tmp/e2e && cd /tmp/e2e && npm init -y >/dev/null && PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm i -s playwright@1.56.1 >/dev/null && cp /app/test/e2e/*.mjs . \
    && for s in $script; do (node \$s > \$s.log 2>&1; echo \$? > \$s.code) & done; wait; \
    for s in $script; do echo \"  == \$s\"; cat \$s.log; [ \$(cat \$s.code) = 0 ] || echo \"FAIL \$s exited with \$(cat \$s.code)\"; done" \
  | grep -E '^(PASS|FAIL|  )|Error'
