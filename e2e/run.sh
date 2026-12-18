#!/usr/bin/env bash
# Runs the browser e2e against Synapse (Elythia-Network/elythia#4478): builds
# Elythia with this plugin, starts Synapse, runs the Playwright spec, and checks
# the logs. Elythia のリポジトリの plugins/matrix に置いた状態で流す。
#
#   plugins/matrix/e2e/run.sh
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
  for s in app migrate synapse nginx; do
    compose logs --no-color "$s" > "$LOGS/$s.log" 2>&1 || true
  done
  compose down -v --remove-orphans >/dev/null 2>&1 || true
  rm -r -- "$E2E_CERTS"
}
trap cleanup EXIT

# 前の回が残したコンテナと DB を使わない
compose down -v --remove-orphans >/dev/null 2>&1 || true

openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=elythia.test \
  -addext "subjectAltName=DNS:elythia.test,DNS:matrix.test" \
  -keyout "$E2E_CERTS/tls.key" -out "$E2E_CERTS/tls.crt" 2>/dev/null
chmod 644 "$E2E_CERTS"/*

echo "==> build"
compose build app
echo "==> start"
compose up -d --wait --wait-timeout 300 nginx
for u in alice bob carol dave; do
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
