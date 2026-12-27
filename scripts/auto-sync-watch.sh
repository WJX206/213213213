#!/usr/bin/env bash
# 常驻循环执行 auto-sync.sh，默认每 60 秒同步一次
# 环境变量：SYNC_INTERVAL（秒，默认 60）、SYNC_LOG_FILE、SYNC_PID_FILE
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
INTERVAL="${SYNC_INTERVAL:-60}"
LOG_FILE="${SYNC_LOG_FILE:-${REPO_DIR}/logs/auto-sync.log}"
PID_FILE="${SYNC_PID_FILE:-${REPO_DIR}/.git/auto-sync-watch.pid}"

mkdir -p "$(dirname "$LOG_FILE")" "$(dirname "$PID_FILE")"

if [ -f "$PID_FILE" ]; then
  OLD_PID="$(cat "$PID_FILE" 2>/dev/null || true)"
  if [ -n "$OLD_PID" ] && kill -0 "$OLD_PID" 2>/dev/null; then
    echo "auto-sync watcher 已在运行（PID ${OLD_PID}）"
    exit 0
  fi
fi

echo "$$" > "$PID_FILE"
log() {
  printf '%s %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*" >> "$LOG_FILE"
}

cleanup() {
  rm -f "$PID_FILE"
  log "[watcher] 已停止"
  exit 0
}
trap cleanup INT TERM

log "[watcher] 已启动，PID $$，同步间隔 ${INTERVAL}s，仓库 ${REPO_DIR}"

while true; do
  if ! bash "${SCRIPT_DIR}/auto-sync.sh" >> "$LOG_FILE" 2>&1; then
    log "[watcher] 本次同步失败，稍后重试"
  fi
  sleep "$INTERVAL" &
  wait $! || true
done
