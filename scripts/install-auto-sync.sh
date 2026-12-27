#!/usr/bin/env bash
# 安装仓库自动同步任务：优先 systemd 用户定时器，其次 cron，最后仅提示手动启动 watcher
# 环境变量：SYNC_INTERVAL（秒，默认 60）
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
INTERVAL="${SYNC_INTERVAL:-60}"
SERVICE_NAME="lane-repo-sync"

mkdir -p "${REPO_DIR}/logs"

if command -v systemctl >/dev/null 2>&1 && systemctl --user status >/dev/null 2>&1; then
  UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
  mkdir -p "$UNIT_DIR"
  cat > "${UNIT_DIR}/${SERVICE_NAME}.service" <<EOF
[Unit]
Description=Lane OJ repo auto sync to GitHub

[Service]
Type=oneshot
WorkingDirectory=${REPO_DIR}
Environment=SYNC_LOG_FILE=${REPO_DIR}/logs/auto-sync.log
ExecStart=/usr/bin/env bash ${REPO_DIR}/scripts/auto-sync.sh
EOF
  cat > "${UNIT_DIR}/${SERVICE_NAME}.timer" <<EOF
[Unit]
Description=Run Lane OJ repo auto sync every ${INTERVAL}s

[Timer]
OnBootSec=30
OnUnitActiveSec=${INTERVAL}
Persistent=true

[Install]
WantedBy=timers.target
EOF
  systemctl --user daemon-reload
  systemctl --user enable --now "${SERVICE_NAME}.timer"
  echo "已安装 systemd 用户定时器 ${SERVICE_NAME}.timer（每 ${INTERVAL}s 同步一次）"
  echo "查看状态：systemctl --user status ${SERVICE_NAME}.timer"
  exit 0
fi

if command -v crontab >/dev/null 2>&1; then
  CRON_LINE="* * * * * cd ${REPO_DIR} && SYNC_LOG_FILE=${REPO_DIR}/logs/auto-sync.log bash ${REPO_DIR}/scripts/auto-sync.sh >/dev/null 2>&1"
  CURRENT="$(crontab -l 2>/dev/null || true)"
  if printf '%s\n' "$CURRENT" | grep -Fq "${REPO_DIR}/scripts/auto-sync.sh"; then
    echo "cron 中已存在自动同步任务"
  else
    printf '%s\n%s\n' "$CURRENT" "$CRON_LINE" | crontab -
    echo "已添加 cron 自动同步任务（每分钟检查一次）"
  fi
  exit 0
fi

echo "未检测到可用的 systemd 用户实例或 cron，可直接后台启动 watcher："
echo "  cd ${REPO_DIR} && nohup bash scripts/auto-sync-watch.sh >/dev/null 2>&1 &"
