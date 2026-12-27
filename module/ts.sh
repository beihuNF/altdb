#!/system/bin/sh
# Optional Tailscale (Go tsnet) companion manager for altdb.
# Binary lives outside the module directory so module updates preserve it.
umask 077

STATE=/data/adb/altdb/tailscale
BIN_DIR=/data/adb/altdb/bin
BIN="$BIN_DIR/altdb-ts"
PID_FILE="$STATE/altdb-ts.pid"
CONF_FILE="$STATE/config.env"
AUTH_FILE="$STATE/auth_key"
STATUS_FILE="$STATE/status.json"
LOG_FILE="$STATE/service.log"

DEFAULT_PORT=5555
DEFAULT_SOCKET=/data/adb/altdb/transport.sock
DEFAULT_POWER_POLICY=always
DEFAULT_DOWNLOAD_URL="https://github.com/beihuNF/altdb/releases/latest/download/altdb-ts-arm64-linux"

ensure_dirs() {
  mkdir -p "$STATE" "$BIN_DIR" || exit 1
  chmod 0700 "$STATE" "$BIN_DIR" || exit 1
}

load_conf() {
  ENABLED=0
  PORT="$DEFAULT_PORT"
  SOCKET="$DEFAULT_SOCKET"
  DOWNLOAD_URL="$DEFAULT_DOWNLOAD_URL"
  POWER_POLICY="$DEFAULT_POWER_POLICY"
  if [ -f "$CONF_FILE" ]; then
    # shellcheck disable=SC1090
    . "$CONF_FILE"
  fi
  case "$POWER_POLICY" in
    always|charging|wifi|wifi_or_charging) ;;
    *) POWER_POLICY="$DEFAULT_POWER_POLICY" ;;
  esac
}

sh_quote() {
  printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
}

json_escape() {
  printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g; s/\t/\\t/g' | tr -d '\r\n'
}

valid_https_url() {
  case "$1" in
    https://*)
      case "$1" in
        *\'*|*\"*|*' '*|*'	'*) return 1 ;;
        *) return 0 ;;
      esac
      ;;
    *) return 1 ;;
  esac
}

running_pid() {
  if [ -f "$PID_FILE" ]; then
    p=$(cat "$PID_FILE" 2>/dev/null)
    if [ -n "$p" ] && kill -0 "$p" 2>/dev/null; then
      printf '%s' "$p"
      return 0
    fi
  fi
  return 1
}

bin_version() {
  if [ -f "$STATUS_FILE" ]; then
    v=$(sed -n 's/.*"version":"\([^"]*\)".*/\1/p' "$STATUS_FILE" 2>/dev/null | head -n 1)
    if [ -n "$v" ]; then
      printf '%s' "$v"
      return 0
    fi
  fi
  if [ -x "$BIN" ]; then
    "$BIN" --version 2>/dev/null | awk '{print $2}' | head -n 1
  fi
}

write_conf() {
  pol="${5:-$DEFAULT_POWER_POLICY}"
  cat >"$CONF_FILE.tmp" <<EOF
ENABLED=$1
PORT=$2
SOCKET=$(sh_quote "$3")
DOWNLOAD_URL=$(sh_quote "$4")
POWER_POLICY=$(sh_quote "$pol")
EOF
  chmod 0600 "$CONF_FILE.tmp"
  mv "$CONF_FILE.tmp" "$CONF_FILE"
}

is_charging() {
  st=$(cat /sys/class/power_supply/battery/status 2>/dev/null || true)
  case "$st" in
    Charging|Full) return 0 ;;
    *) return 1 ;;
  esac
}

is_wifi_connected() {
  for stf in /sys/class/net/wlan*/operstate; do
    [ -r "$stf" ] || continue
    if [ "$(cat "$stf" 2>/dev/null)" = "up" ]; then
      iface=${stf#/sys/class/net/}
      iface=${iface%/operstate}
      if ip -4 addr show dev "$iface" 2>/dev/null | grep -q "inet "; then
        return 0
      fi
    fi
  done
  return 1
}

policy_allows_run() {
  case "$POWER_POLICY" in
    always) return 0 ;;
    charging) is_charging ;;
    wifi) is_wifi_connected ;;
    wifi_or_charging) is_wifi_connected || is_charging ;;
    *) return 0 ;;
  esac
}

active_conns_count() {
  if [ -f "$STATUS_FILE" ]; then
    c=$(sed -n 's/.*"active_conns":\([0-9][0-9]*\).*/\1/p' "$STATUS_FILE" 2>/dev/null | head -n 1)
    [ -n "$c" ] && { printf '%s' "$c"; return 0; }
  fi
  printf '0'
}

cmd_status() {
  ensure_dirs
  load_conf
  installed=false
  ver=""
  if [ -x "$BIN" ]; then
    installed=true
    ver=$(bin_version)
  fi
  pid=$(running_pid || true)
  running=false
  [ -n "$pid" ] && running=true
  has_key=false
  [ -s "$AUTH_FILE" ] && has_key=true
  en=false
  [ "$ENABLED" = "1" ] && en=true

  detail="null"
  if [ -f "$STATUS_FILE" ]; then
    detail=$(cat "$STATUS_FILE" 2>/dev/null || printf 'null')
  fi

  printf '{"installed":%s,"version":"%s","running":%s,"pid":%s,"enabled":%s,"port":%s,"socket":"%s","has_auth_key":%s,"download_url":"%s","power_policy":"%s","detail":%s}\n' \
    "$installed" \
    "$(json_escape "$ver")" \
    "$running" \
    "${pid:-0}" \
    "$en" \
    "$PORT" \
    "$(json_escape "$SOCKET")" \
    "$has_key" \
    "$(json_escape "$DOWNLOAD_URL")" \
    "$(json_escape "$POWER_POLICY")" \
    "$detail"
}

cmd_stop() {
  if p=$(running_pid); then
    kill -TERM "$p" 2>/dev/null || true
    i=0
    while kill -0 "$p" 2>/dev/null && [ "$i" -lt 10 ]; do
      sleep 1
      i=$((i + 1))
    done
    kill -0 "$p" 2>/dev/null && kill -KILL "$p" 2>/dev/null || true
  fi
  rm -f "$PID_FILE"
}

cmd_start() {
  ensure_dirs
  load_conf
  if [ ! -x "$BIN" ]; then
    echo '{"ok":false,"error":"altdb-ts binary not installed"}'
    exit 1
  fi
  if running_pid >/dev/null; then
    cmd_status
    return 0
  fi
  model=$(getprop ro.product.model 2>/dev/null | tr '[:upper:]' '[:lower:]' | tr -cd 'a-z0-9-')
  host="altdb-${model:-android}"
  tz=$(getprop persist.sys.timezone 2>/dev/null | tr -cd 'A-Za-z0-9_/+:-')
  # 日志轮转由 altdb-ts 内置按 512 KiB 执行，避免重启覆盖历史或双写冲突。
  if [ -s "$AUTH_FILE" ]; then
    TZ="$tz" GOMEMLIMIT=80MiB nohup "$BIN" serve --state-dir "$STATE" --socket "$SOCKET" --port "$PORT" --hostname "$host" --auth-key-file "$AUTH_FILE" --log-file "$LOG_FILE" </dev/null >/dev/null 2>&1 &
  else
    TZ="$tz" GOMEMLIMIT=80MiB nohup "$BIN" serve --state-dir "$STATE" --socket "$SOCKET" --port "$PORT" --hostname "$host" --log-file "$LOG_FILE" </dev/null >/dev/null 2>&1 &
  fi
  ts_pid=$!
  echo "$ts_pid" >"$PID_FILE"
  # 脱离管理器 App 的 cgroup（避免退到后台后被 ColorOS/墓碑机制冻结），并降低 OOM 优先级。
  for cg in /sys/fs/cgroup/cgroup.procs /dev/cpuset/cgroup.procs /dev/cpuctl/cgroup.procs; do
    [ -w "$cg" ] && echo "$ts_pid" >"$cg" 2>/dev/null || true
  done
  [ -w "/proc/$ts_pid/oom_score_adj" ] && echo -900 >"/proc/$ts_pid/oom_score_adj" 2>/dev/null || true
  sleep 1
  cmd_status
}

cmd_save() {
  ensure_dirs
  load_conf
  NEW_ENABLED="${1:-$ENABLED}"
  NEW_PORT="${2:-}"
  NEW_SOCKET="${3:-$SOCKET}"
  NEW_URL="${4:-$DOWNLOAD_URL}"
  NEW_KEY="${5:-__KEEP__}"
  NEW_POLICY="${6:-$POWER_POLICY}"

  case "$NEW_ENABLED" in
    0|1) ;;
    *) echo '{"ok":false,"error":"invalid enabled flag"}'; exit 1 ;;
  esac
  case "$NEW_POLICY" in
    always|charging|wifi|wifi_or_charging) ;;
    *) echo '{"ok":false,"error":"invalid power policy"}'; exit 1 ;;
  esac
  if [ -z "$NEW_PORT" ]; then
    NEW_PORT="$DEFAULT_PORT"
  fi
  case "$NEW_PORT" in
    *[!0-9]*) echo '{"ok":false,"error":"invalid port"}'; exit 1 ;;
  esac
  if [ "$NEW_PORT" -lt 1024 ] || [ "$NEW_PORT" -gt 65535 ]; then
    echo '{"ok":false,"error":"port must be 1024-65535"}'
    exit 1
  fi
  if [ -n "$NEW_URL" ] && ! valid_https_url "$NEW_URL"; then
    echo '{"ok":false,"error":"download url must use https://"}'
    exit 1
  fi

  write_conf "$NEW_ENABLED" "$NEW_PORT" "$NEW_SOCKET" "$NEW_URL" "$NEW_POLICY"

  if [ "$NEW_KEY" != "__KEEP__" ]; then
    if [ -n "$NEW_KEY" ]; then
      printf '%s\n' "$NEW_KEY" >"$AUTH_FILE.tmp"
      chmod 0600 "$AUTH_FILE.tmp"
      mv "$AUTH_FILE.tmp" "$AUTH_FILE"
    else
      rm -f "$AUTH_FILE"
    fi
  fi

  if [ "$NEW_ENABLED" = "1" ] && [ -x "$BIN" ]; then
    nohup sh "$0" restart </dev/null >/dev/null 2>&1 &
  else
    nohup sh "$0" stop </dev/null >/dev/null 2>&1 &
  fi
  cmd_status
}

cmd_check_update() {
  ensure_dirs
  load_conf
  URL="${1:-$DOWNLOAD_URL}"
  if ! valid_https_url "$URL"; then
    echo '{"ok":false,"error":"download url must use https://"}'
    exit 1
  fi
  SHA_URL="${URL}.sha256"
  if ! command -v curl >/dev/null 2>&1; then
    echo '{"ok":false,"error":"curl not found"}'
    exit 1
  fi
  LATEST=$(curl -fsSL --connect-timeout 8 --max-time 15 "$SHA_URL" 2>/dev/null | awk '{print $1}' | head -n 1)
  if [ -z "$LATEST" ]; then
    echo '{"ok":false,"error":"failed to fetch remote sha256"}'
    exit 1
  fi
  if [ ! -x "$BIN" ]; then
    printf '{"ok":true,"installed":false,"has_update":true,"current_sha":"","latest_sha":"%s"}\n' "$(json_escape "$LATEST")"
    return 0
  fi
  if ! command -v sha256sum >/dev/null 2>&1; then
    echo '{"ok":false,"error":"sha256sum not found"}'
    exit 1
  fi
  CURRENT=$(sha256sum "$BIN" | awk '{print $1}')
  has_update=true
  [ "$CURRENT" = "$LATEST" ] && has_update=false
  printf '{"ok":true,"installed":true,"has_update":%s,"current_sha":"%s","latest_sha":"%s"}\n' \
    "$has_update" "$(json_escape "$CURRENT")" "$(json_escape "$LATEST")"
}

cmd_install() {
  ensure_dirs
  load_conf
  URL="${1:-$DOWNLOAD_URL}"
  if ! valid_https_url "$URL"; then
    echo '{"ok":false,"error":"download url must use https://"}'
    exit 1
  fi
  SHA_URL="${URL}.sha256"
  TMP_BIN="$BIN_DIR/altdb-ts.download"
  TMP_SHA="$BIN_DIR/altdb-ts.sha256"

  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --connect-timeout 10 --max-time 180 -o "$TMP_BIN" "$URL" || { rm -f "$TMP_BIN"; echo '{"ok":false,"error":"download failed"}'; exit 1; }
    curl -fsSL --connect-timeout 8 --max-time 15 -o "$TMP_SHA" "$SHA_URL" || { rm -f "$TMP_BIN" "$TMP_SHA"; echo '{"ok":false,"error":"sha256 file download failed"}'; exit 1; }
  else
    echo '{"ok":false,"error":"curl not found"}'
    exit 1
  fi

  if ! command -v sha256sum >/dev/null 2>&1; then
    rm -f "$TMP_BIN" "$TMP_SHA"
    echo '{"ok":false,"error":"sha256sum not found"}'
    exit 1
  fi
  EXPECTED=$(awk '{print $1}' "$TMP_SHA" | head -n 1)
  ACTUAL=$(sha256sum "$TMP_BIN" | awk '{print $1}')
  if [ -z "$EXPECTED" ] || [ "$EXPECTED" != "$ACTUAL" ]; then
    rm -f "$TMP_BIN" "$TMP_SHA"
    echo '{"ok":false,"error":"sha256 mismatch"}'
    exit 1
  fi

  chmod 0755 "$TMP_BIN"
  if ! "$TMP_BIN" --version >/dev/null 2>&1; then
    rm -f "$TMP_BIN" "$TMP_SHA"
    echo '{"ok":false,"error":"downloaded binary failed to execute"}'
    exit 1
  fi

  was_running=0
  running_pid >/dev/null && was_running=1
  cmd_stop
  mv "$TMP_BIN" "$BIN"
  rm -f "$TMP_SHA"
  if [ "$was_running" = "1" ] || [ "$ENABLED" = "1" ]; then
    cmd_start
  else
    cmd_status
  fi
}

cmd_boot() {
  ensure_dirs
  load_conf
  if [ "$ENABLED" != "1" ] || [ ! -x "$BIN" ]; then
    return 0
  fi
  if policy_allows_run; then
    cmd_start >/dev/null 2>&1 || true
  else
    # 存在活跃调试会话时不强断，等会话结束后再按策略休眠。
    if running_pid >/dev/null && [ "$(active_conns_count)" -eq 0 ]; then
      cmd_stop >/dev/null 2>&1 || true
    fi
  fi
}

case "${1:-status}" in
  status) cmd_status ;;
  start)
    ensure_dirs
    load_conf
    write_conf 1 "$PORT" "$SOCKET" "$DOWNLOAD_URL" "$POWER_POLICY"
    cmd_start
    ;;
  stop)
    ensure_dirs
    load_conf
    write_conf 0 "$PORT" "$SOCKET" "$DOWNLOAD_URL" "$POWER_POLICY"
    cmd_stop
    cmd_status
    ;;
  restart) cmd_stop; cmd_start ;;
  save) shift; cmd_save "$@" ;;
  check-update) shift; cmd_check_update "$@" ;;
  install) shift; cmd_install "$@" ;;
  boot) cmd_boot ;;
  *) echo '{"ok":false,"error":"unknown command"}'; exit 2 ;;
esac
