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
rc_delayed_event_mgmt: {per_second: 100, burst_count: 1000}
# 通話 (Elythia-Network/elythia#4488): LiveKit の transport を広告し、トークンの要求を
# lk-jwt-service へ回す。delayed events (MSC4140) は通話の退出の予約に使う
app_service_config_files: [/lk-jwt-as.yaml, /lk-jwt2-as.yaml]
experimental_features: {msc4502_enabled: true, msc4512_enabled: true}
matrix_rtc:
  transports:
    - {type: m.livekit, url: "wss://livekit.test"}
  advertise_msc4195_stable: true
max_event_delay_duration: 24h
# 旧来の SSO のログイン (elythia-plugin-matrix#8) を試すために、ログイン済みのセッションから
# loginToken を作れるようにする (SSO の画面の代わり)
login_via_existing_session: {enabled: true, require_ui_auth: false, token_timeout: 5m}
YAML
