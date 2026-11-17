#!/bin/sh
# Checks that nothing is reachable without an Access login.
# Usage: scripts/check-public.sh            (reads PUBLIC_HOSTNAME and APP_PORT from .env)
# Run it on the deskmini after the tunnel route is added. It needs curl only.
set -u
cd "$(dirname "$0")/.."
[ -f .env ] && . ./.env
HOST="${PUBLIC_HOSTNAME:?set PUBLIC_HOSTNAME in .env}"
PORT="${APP_PORT:-8790}"
fail=0
check() { # name expected-pattern actual
  if echo "$3" | grep -Eq "^($2)$"; then echo "PASS $1 ($3)"; else echo "FAIL $1 (got $3, want $2)"; fail=1; fi
}

# 1. public URL, no login: Access answers itself (redirect to the login page), the app is never reached
code=$(curl -s -o /dev/null -w '%{http_code}' "https://$HOST/")
loc=$(curl -s -o /dev/null -w '%{redirect_url}' "https://$HOST/")
check "public / without login is redirected by Access" "302|303" "$code"
case "$loc" in *cloudflareaccess.com*) echo "PASS   -> login page on cloudflareaccess.com";; *) echo "FAIL   -> unexpected redirect: ${loc:-none}"; fail=1;; esac
code=$(curl -s -o /dev/null -w '%{http_code}' "https://$HOST/api/me")
check "public /api/me without login" "302|303|401|403" "$code"

# 2. public WebSocket, no login
code=$(curl -s -o /dev/null -w '%{http_code}' --http1.1 -H "Connection: Upgrade" -H "Upgrade: websocket" \
  -H "Sec-WebSocket-Version: 13" -H "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==" -H "Origin: https://$HOST" "https://$HOST/ws")
check "public WebSocket without login is not upgraded" "302|303|401|403" "$code"

# 3. forged header through Cloudflare: Access replaces/ignores it and still asks for login
code=$(curl -s -o /dev/null -w '%{http_code}' -H "Cf-Access-Jwt-Assertion: eyJhbGciOiJSUzI1NiJ9.e30.x" "https://$HOST/api/me")
check "public with a forged JWT header" "302|303|401|403" "$code"

# 4. origin directly (on this machine), no JWT / forged JWT
code=$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/")
check "origin without JWT" "401" "$code"
code=$(curl -s -o /dev/null -w '%{http_code}' -H "Cf-Access-Jwt-Assertion: eyJhbGciOiJSUzI1NiJ9.e30.x" "http://127.0.0.1:$PORT/api/me")
check "origin with a forged JWT" "401" "$code"
code=$(curl -s -o /dev/null -w '%{http_code}' --http1.1 -H "Connection: Upgrade" -H "Upgrade: websocket" \
  -H "Sec-WebSocket-Version: 13" -H "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==" -H "Origin: https://$HOST" "http://127.0.0.1:$PORT/ws")
check "origin WebSocket without JWT" "401" "$code"

# 5. the app is not reachable from the LAN
lan=$(hostname -I 2>/dev/null | awk '{print $1}')
if [ -n "$lan" ]; then
  code=$(curl -s -o /dev/null -m 3 -w '%{http_code}' "http://$lan:$PORT/")
  check "app not listening on the LAN address $lan" "000" "$code"
  code=$(curl -s -o /dev/null -m 3 -w '%{http_code}' "http://$lan:${LLM_PORT:-8080}/health")
  check "LLM not listening on the LAN address $lan" "000" "$code"
fi

[ $fail = 0 ] && echo "all checks passed" || { echo "SOME CHECKS FAILED"; exit 1; }
