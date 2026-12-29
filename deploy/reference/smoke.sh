#!/usr/bin/env bash
# Starts the reference deployment with throwaway secrets and checks what it
# promises. Local only; removes everything afterwards.
#
#   ./deploy/reference/smoke.sh
#
# The identity provider is a small local program (smoke-idp.ts). It shows that the
# wiring works, not that your provider does.
set -euo pipefail
cd "$(dirname "$0")"
root="$(cd ../.. && pwd)"
project="tenentis-ref-$(od -An -N3 -tx1 /dev/urandom | tr -d ' \n')"
work="$(mktemp -d)"
export COMPOSE_PROJECT_NAME="$project" TENENTIS_IMAGE="$project:smoke" TENENTIS_HTTPS_BIND=127.0.0.1:0 TENENTIS_HOSTNAME=api.smoke.test
export TENENTIS_OIDC_ISSUER=https://idp.smoke.test:9443 TENENTIS_OIDC_AUDIENCE=https://api.smoke.test TENENTIS_OPERATOR=smoke TENENTIS_IDP_CA=/run/idp/ca.pem
cp compose.yml Caddyfile pg_hba.conf "$work/"
cat > "$work/smoke.yml" <<YAML
services:
  api: { volumes: ["$work/ca.pem:/run/idp/ca.pem:ro"] }
  idp:
    image: $TENENTIS_IMAGE
    networks: { outbound: { aliases: [idp.smoke.test] } }
    command: ["node", "/app/smoke-idp.ts"]
    volumes: ["$PWD/smoke-idp.ts:/app/smoke-idp.ts:ro", "$work/idp:/tls:ro"]
    environment: { ISSUER: "$TENENTIS_OIDC_ISSUER", AUDIENCE: "$TENENTIS_OIDC_AUDIENCE" }
YAML
dc() { docker compose -f "$work/compose.yml" -f "$work/smoke.yml" "$@"; }
cleanup() { code=$?; [ $code -eq 0 ] || dc logs --tail 25 || true; dc --profile ops down -v --remove-orphans >/dev/null 2>&1 || true; docker image rm "$TENENTIS_IMAGE" >/dev/null 2>&1 || true; rm -rf "$work"; exit $code; }
trap cleanup EXIT
failed=0
check() { if [ "$2" = "$3" ]; then echo "ok    $1"; else echo "FAIL  $1: expected \"$2\", got \"$3\""; failed=1; fi; }

echo "== image, certificates and secrets"
docker build -q -f Dockerfile --secret "id=extra_ca,src=${TENENTIS_EXTRA_CA_FILE:-$root/docker/no-extra-ca.pem}" -t "$TENENTIS_IMAGE" "$root" >/dev/null
umask 077
mkdir "$work/secrets" "$work/idp"
openssl req -x509 -newkey rsa:2048 -nodes -keyout "$work/ca.key" -out "$work/ca.pem" -days 2 -subj "/CN=smoke CA" 2>/dev/null
issue() { # issue <host> <certificate> <key>
  openssl req -newkey rsa:2048 -nodes -keyout "$3" -out "$work/csr" -subj "/CN=$1" 2>/dev/null
  openssl x509 -req -in "$work/csr" -CA "$work/ca.pem" -CAkey "$work/ca.key" -CAcreateserial -days 2 -extfile <(echo "subjectAltName=DNS:$1") -out "$2" 2>/dev/null
}
issue postgres "$work/secrets/db_cert.pem" "$work/secrets/db_key.pem"
issue api.smoke.test "$work/secrets/proxy_cert.pem" "$work/secrets/proxy_key.pem"
issue idp.smoke.test "$work/idp/cert.pem" "$work/idp/key.pem"
cp "$work/ca.pem" "$work/secrets/db_ca.pem"
secret() { openssl rand -hex 32; }
url() { echo "postgres://$1:$2@postgres:5432/tenentis?sslmode=verify-full&sslrootcert=/run/secrets/db_ca"; }
superuser="$(secret)"; echo "$superuser" > "$work/secrets/superuser_password"; url postgres "$superuser" > "$work/secrets/bootstrap_url"
for role in migrator app authz admin members worker eraser; do p="$(secret)"; echo "$p" > "$work/secrets/${role}_password"; url "tenentis_$role" "$p" > "$work/secrets/${role}_url"; done
secret > "$work/secrets/job_keys"
# Compose mounts these files with their permissions, and the containers run as other
# users. The directory above them stays closed to everyone else on this machine.
chmod 755 "$work/secrets" "$work/idp"; chmod 644 "$work"/secrets/* "$work"/idp/* "$work"/ca.pem "$work"/Caddyfile "$work"/pg_hba.conf
ops() { dc --profile ops run --rm -T --no-deps ops node "src/cli/$@" 2>/dev/null; }

echo "== start"
dc up -d --wait postgres idp >/dev/null 2>&1
ops bootstrap.ts >/dev/null
dc up -d --wait proxy worker >/dev/null 2>&1
port="$(dc port proxy 8443 | sed 's/.*://')"
base="https://api.smoke.test:$port"
http() { curl -s --noproxy '*' --cacert "$work/ca.pem" --resolve "api.smoke.test:$port:127.0.0.1" -o "$work/body" -w '%{http_code}' "$@"; }
json() { node -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8"));console.log(process.argv[1].split(".").reduce((o,k)=>o?.[k],d))' "$1"; }
created="$(ops tenant.ts create --slug smoke --name Smoke --owner-issuer "$TENENTIS_OIDC_ISSUER" --owner-subject ann)"
tenant="$(json tenant.id <<<"$created")"
token() { dc exec -T idp node -e "fetch('http://127.0.0.1:9080/token?sub=$1').then(r=>r.text()).then(t=>process.stdout.write(t))"; }
ann="authorization: Bearer $(token ann)"; eve="authorization: Bearer $(token eve)"

echo "== behaviour"
check "the API answers through TLS" 200 "$(http -H "$ann" "$base/v1/tenants/$tenant/contacts")"
check "no token is refused" 401 "$(http "$base/v1/tenants/$tenant/contacts")"
check "a stranger is refused" 403 "$(http -H "$eve" "$base/v1/tenants/$tenant/contacts")"
check "plain HTTP is refused" 400 "$(http "http://api.smoke.test:$port/livez")"
check "metrics are not public" 404 "$(http "$base/metrics")"
check "a background job is accepted" 202 "$(http -H "$ann" -H 'content-type: application/json' -d '{"contacts":[{"displayName":"from the worker"}]}' "$base/v1/tenants/$tenant/contact-imports")"
for _ in $(seq 20); do http -H "$ann" "$base/v1/tenants/$tenant/contacts" >/dev/null; grep -q "from the worker" "$work/body" && break; sleep 0.5; done
check "the worker executed it" 1 "$(grep -c "from the worker" "$work/body" || true)"
check "invitations work" 201 "$(http -H "$ann" -H 'content-type: application/json' -d '{"role":"viewer"}' "$base/v1/tenants/$tenant/invitations")"
check "db:check finds nothing" 0 "$(ops check.ts >"$work/check" && echo 0 || { cat "$work/check"; echo 1; })"

echo "== hardening"
for service in api worker; do
  c="$(dc ps -q $service)"
  check "$service: not root" 1000 "$(docker exec "$c" id -u)"
  check "$service: no capabilities" 0000000000000000 "$(docker exec "$c" sh -c 'grep CapEff /proc/1/status | cut -f2')"
  check "$service: cannot change its code" 1 "$(docker exec "$c" sh -c 'echo x >> /app/src/index.ts' 2>/dev/null; echo $?)"
  check "$service: no secret in its settings" 0 "$(docker inspect "$c" | grep -cFf <(cat "$work"/secrets/*_password "$work/secrets/job_keys") || true)"
done
check "only the proxy has a published port" proxy "$(dc ps --format '{{.Service}} {{.Ports}}' | grep -- '->' | cut -d' ' -f1 | sort -u | paste -sd' ' -)"
check "worker and database have no way out" "true true" "$(docker network inspect -f '{{.Internal}}' "${project}_data" "${project}_edge" | paste -sd' ' -)"
check "the database refuses connections without TLS" refused "$(dc exec -T worker node -e "const u=require('fs').readFileSync('/run/secrets/app_url','utf8').trim().split('?')[0];const {Client}=require('pg');new Client(u).connect().then(()=>console.log('accepted'),e=>console.log(e.code==='28000'?'refused':e.code)).finally(()=>process.exit())")"
check "no package manager in the image" "" "$(dc exec -T api sh -c 'command -v npm; command -v apk; command -v corepack; true')"
grep -hFf <(cat "$work"/secrets/*_password "$work/secrets/job_keys") <(dc logs 2>&1) >/dev/null && leaked=yes || leaked=no
check "no secret in the logs" no "$leaked"

echo "== stop"
api="$(dc ps -q api)"; worker="$(dc ps -q worker)"
dc stop api worker >/dev/null 2>&1
check "the API stops in order" 0 "$(docker inspect -f '{{.State.ExitCode}}' "$api")"
check "the worker stops in order" 0 "$(docker inspect -f '{{.State.ExitCode}}' "$worker")"
[ $failed -eq 0 ] && echo "smoke test passed" || { echo "smoke test FAILED"; exit 1; }
