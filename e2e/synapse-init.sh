#!/bin/sh
# Generates the Synapse config once, then loosens the rate limits for the e2e.
set -eu
[ -f /data/homeserver.yaml ] && exit 0
python /start.py generate
# 生成した設定は末尾に改行が無いことがあるので、先に改行を入れる
cat >> /data/homeserver.yaml <<'YAML'

public_baseurl: https://matrix.test/
rc_message: {per_second: 100, burst_count: 1000}
rc_login:
  address: {per_second: 100, burst_count: 1000}
  account: {per_second: 100, burst_count: 1000}
  failed_attempts: {per_second: 100, burst_count: 1000}
rc_registration: {per_second: 100, burst_count: 1000}
YAML
