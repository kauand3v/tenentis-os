#!/usr/bin/env bash
# Smoke test for the Docker quickstart (docker compose --profile app up).
# Exercises the reference API with the dev tokens from .env and fails on any
# unexpected status. Synthetic data only. Usage:
#   set -a; . ./.env; set +a; ./scripts/smoke-api.sh
set -euo pipefail

BASE="${TENENTIS_API_URL:-http://127.0.0.1:${TENENTIS_API_PORT:-3000}}"
: "${TENENTIS_DEV_TOKENS:?load .env first (set -a; . ./.env; set +a)}"

TOKEN_ALICE="$(echo "$TENENTIS_DEV_TOKENS" | cut -d, -f1 | cut -d: -f1)"
TOKEN_BOB="$(echo "$TENENTIS_DEV_TOKENS" | cut -d, -f2 | cut -d: -f1)"

# dev:seed is idempotent and prints the tenant ids.
SEED="$(docker compose --profile app run --rm --no-deps -T setup node src/cli/seed-dev.ts)"
ACME="$(node -e 'const s=require("fs").readFileSync(0,"utf8");console.log(JSON.parse(s.slice(s.indexOf("{"))).acme)' <<<"$SEED")"
GLOBEX="$(node -e 'const s=require("fs").readFileSync(0,"utf8");console.log(JSON.parse(s.slice(s.indexOf("{"))).globex)' <<<"$SEED")"

fail=0
expect() { # expect <description> <expected-status> <curl args...>
  local desc="$1" want="$2"; shift 2
  local got
  got="$(curl -s -o /tmp/tenentis-smoke-body -w '%{http_code}' "$@")"
  if [[ "$got" == "$want" ]]; then echo "ok   $got $desc"; else echo "FAIL $got (want $want) $desc"; cat /tmp/tenentis-smoke-body; echo; fail=1; fi
}

# The image without configuration is a production server: it must refuse to start.
if refusal="$(timeout 30 docker run --rm "$(docker compose --profile app images -q api)" 2>&1)" || ! grep -q "refused to start" <<<"$refusal"; then
  echo "FAIL the image started without configuration"; echo "$refusal"; fail=1
else
  echo "ok   the image refuses to start without configuration"
fi

NAME="smoke-$(date +%s)"
expect "health check" 200 "$BASE/healthz"
expect "anonymous request is rejected" 401 "$BASE/v1/tenants/$ACME/contacts"
expect "alice creates a contact in acme" 201 -H "authorization: Bearer $TOKEN_ALICE" -H 'content-type: application/json' \
  -d "{\"displayName\":\"$NAME\"}" "$BASE/v1/tenants/$ACME/contacts"
ID="$(node -e 'console.log(JSON.parse(require("fs").readFileSync("/tmp/tenentis-smoke-body","utf8")).data.id)')"
expect "alice lists acme" 200 -H "authorization: Bearer $TOKEN_ALICE" "$BASE/v1/tenants/$ACME/contacts"
grep -q "$NAME" /tmp/tenentis-smoke-body || { echo "FAIL created contact missing from acme list"; fail=1; }
expect "alice cannot open globex" 403 -H "authorization: Bearer $TOKEN_ALICE" "$BASE/v1/tenants/$GLOBEX/contacts"
expect "bob cannot open acme" 403 -H "authorization: Bearer $TOKEN_BOB" "$BASE/v1/tenants/$ACME/contacts"
expect "bob + spoofed X-Tenant-Id: acme on globex route" 200 -H "authorization: Bearer $TOKEN_BOB" -H "x-tenant-id: $ACME" \
  "$BASE/v1/tenants/$GLOBEX/contacts"
if grep -q "$NAME" /tmp/tenentis-smoke-body; then echo "FAIL acme data visible through spoofed header"; fail=1; fi
expect "acme record id through globex route is not found" 404 -H "authorization: Bearer $TOKEN_BOB" "$BASE/v1/tenants/$GLOBEX/contacts/$ID"
expect "bob cannot delete acme record" 404 -X DELETE -H "authorization: Bearer $TOKEN_BOB" "$BASE/v1/tenants/$GLOBEX/contacts/$ID"
expect "acme record still exists" 200 -H "authorization: Bearer $TOKEN_ALICE" "$BASE/v1/tenants/$ACME/contacts/$ID"

# The worker container executes what the API queued.
expect "a background job is accepted" 202 -H "authorization: Bearer $TOKEN_ALICE" -H 'content-type: application/json' \
  -d "{\"contacts\":[{\"displayName\":\"$NAME-job\"}]}" "$BASE/v1/tenants/$ACME/contact-imports"
for _ in $(seq 20); do
  curl -s -H "authorization: Bearer $TOKEN_ALICE" "$BASE/v1/tenants/$ACME/contacts?sort=-created" | grep -q "$NAME-job" && done_=1 && break
  sleep 0.5
done
if [[ "${done_:-0}" == 1 ]]; then echo "ok   the worker executed it"; else echo "FAIL the worker did not execute the job"; fail=1; fi

rm -f /tmp/tenentis-smoke-body
if [[ $fail -ne 0 ]]; then echo "smoke test FAILED"; exit 1; fi
echo "smoke test passed"
