#!/usr/bin/env bash
# Runs the browser e2e against Synapse (Elythia-Network/elythia#4478): builds
# Elythia with this plugin, starts Synapse, runs the Playwright spec, and checks
# the logs. Elythia のリポジトリの plugins/matrix に置いた状態で流す。
#
#   plugins/matrix/e2e/run.sh
#
# **Linux の Docker で流す。** 通話の e2e では、ブラウザ (ホスト) がコンテナの IP の
# LiveKit へ UDP / TCP で直接つなぐ。Docker Desktop (macOS / Windows) では届かない。
#
# 前提: docker、openssl、node と npm (Playwright の chromium は
# `npx playwright install chromium` で入れておく)。ログは E2E_LOGS
# (既定は ${TMPDIR:-/tmp}/matrix-plugin-e2e-logs) に残す。
set -euo pipefail

cd "$(dirname "$0")"
LOGS=${E2E_LOGS:-${TMPDIR:-/tmp}/matrix-plugin-e2e-logs}
E2E_CERTS=$(mktemp -d)
export E2E_CERTS
compose() { docker compose -f compose.yml "$@"; }

[ -f ../../../go.mod ] && [ -f ../../../Dockerfile.bundled ] || {
  echo "run.sh: put this plugin at plugins/matrix in an Elythia checkout" >&2; exit 1; }

cleanup() {
  mkdir -p "$LOGS"
  for s in app migrate synapse nginx livekit lk-jwt livekit2 lk-jwt2; do
    compose logs --no-color "$s" > "$LOGS/$s.log" 2>&1 || true
  done
  compose down -v --remove-orphans >/dev/null 2>&1 || true
  rm -r -- "$E2E_CERTS"
}
trap cleanup EXIT

# 前の回が残したコンテナと DB を使わない
compose down -v --remove-orphans >/dev/null 2>&1 || true

# **CA と、CA が署名した証明書を分けて作る。** lk-jwt-service (Rust) は、自己署名の
# 証明書 (CA でもある) をサーバーの証明書として受け付けない
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=matrix-plugin-e2e-ca \
  -keyout "$E2E_CERTS/ca.key" -out "$E2E_CERTS/ca.crt" 2>/dev/null
openssl req -newkey rsa:2048 -nodes -subj /CN=elythia.test \
  -keyout "$E2E_CERTS/tls.key" -out "$E2E_CERTS/tls.csr" 2>/dev/null
printf 'subjectAltName=DNS:elythia.test,DNS:matrix.test,DNS:livekit.test,DNS:lk-jwt.test,DNS:livekit2.test,DNS:lk-jwt2.test\nbasicConstraints=CA:FALSE\n' > "$E2E_CERTS/ext.cnf"
openssl x509 -req -in "$E2E_CERTS/tls.csr" -CA "$E2E_CERTS/ca.crt" -CAkey "$E2E_CERTS/ca.key" -CAcreateserial \
  -days 2 -extfile "$E2E_CERTS/ext.cnf" -out "$E2E_CERTS/tls.crt" 2>/dev/null
rm -- "$E2E_CERTS/ca.key" "$E2E_CERTS/tls.csr" "$E2E_CERTS/ext.cnf"
chmod 644 "$E2E_CERTS"/*

echo "==> build"
compose build app
echo "==> start"
compose up -d --wait --wait-timeout 300 nginx
for u in alice bob carol dave erin frank; do
  compose exec -T synapse register_new_matrix_user -c /data/homeserver.yaml \
    -u "$u" -p matrix-e2e-pass --no-admin http://localhost:8008
done

echo "==> spec"
npm ci --no-audit --no-fund
npx playwright test

echo "==> no ERROR in Elythia's logs"
logs=$(compose logs --no-color app migrate)
grep -q 'msg="plugin loaded" name=matrix' <<<"$logs" || { echo "FAIL: the plugin is not loaded" >&2; exit 1; }
grep -q 'msg="plugin relaxes the browser policy" plugin=matrix' <<<"$logs" || { echo "FAIL: the browser policy is not relaxed" >&2; exit 1; }
errors=$(grep -E 'level=ERROR|"level":"ERROR"|panic:' <<<"$logs" || true)
if [ -n "$errors" ]; then
  echo "FAIL: ERROR in the logs:" >&2
  echo "$errors" >&2
  exit 1
fi
echo "PASS: e2e (logs: $LOGS)"
