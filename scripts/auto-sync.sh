#!/usr/bin/env bash
# 自动把仓库本地改动同步到 GitHub：git add -A → commit → pull --rebase → push
# 可通过环境变量覆盖：SYNC_BRANCH / SYNC_REMOTE / SYNC_PULL / SYNC_PUSH / SYNC_MESSAGE / SYNC_LOG_FILE
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="${SYNC_REPO_DIR:-$(cd "${SCRIPT_DIR}/.." && pwd)}"
REMOTE="${SYNC_REMOTE:-origin}"
BRANCH="${SYNC_BRANCH:-}"
DO_PULL="${SYNC_PULL:-1}"
DO_PUSH="${SYNC_PUSH:-1}"
LOG_FILE="${SYNC_LOG_FILE:-}"

log() {
  local line
  line="$(date '+%Y-%m-%d %H:%M:%S') $*"
  printf '%s\n' "$line"
  if [ -n "$LOG_FILE" ]; then
    printf '%s\n' "$line" >> "$LOG_FILE"
  fi
}

cd "$REPO_DIR"
if ! git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  log "[auto-sync] ${REPO_DIR} 不是 git 仓库"
  exit 1
fi

if command -v flock >/dev/null 2>&1; then
  exec 9>.git/auto-sync.lock
  if ! flock -n 9; then
    log "[auto-sync] 上一次同步尚未结束，跳过本次"
    exit 0
  fi
fi

if [ -z "$BRANCH" ]; then
  BRANCH="$(git rev-parse --abbrev-ref HEAD)"
fi
if [ -z "$BRANCH" ] || [ "$BRANCH" = "HEAD" ]; then
  log "[auto-sync] 当前处于 detached HEAD，无法同步"
  exit 1
fi

# 未配置提交身份时使用默认身份（只对本次提交生效，不改全局配置）
GIT_ID=()
if ! git config user.email >/dev/null 2>&1; then
  GIT_ID=(-c "user.name=${SYNC_GIT_NAME:-wujunxi206}" -c "user.email=${SYNC_GIT_EMAIL:-luoguforum@qq.com}")
fi

git add -A

if ! git diff --cached --quiet; then
  MSG="${SYNC_MESSAGE:-chore(sync): auto sync $(date '+%Y-%m-%d %H:%M:%S')}"
  if [ "${#GIT_ID[@]}" -gt 0 ]; then
    git "${GIT_ID[@]}" commit -m "$MSG" >/dev/null
  else
    git commit -m "$MSG" >/dev/null
  fi
  log "[auto-sync] 已提交本地改动：$(git rev-parse --short HEAD)"
else
  log "[auto-sync] 没有新的本地改动"
fi

if [ "$DO_PULL" = "1" ]; then
  if git ls-remote --exit-code --heads "$REMOTE" "$BRANCH" >/dev/null 2>&1; then
    if ! git pull --rebase --no-edit "$REMOTE" "$BRANCH" >/dev/null 2>&1; then
      git rebase --abort >/dev/null 2>&1 || true
      log "[auto-sync] pull --rebase 失败（可能有冲突），已中止变基，请手动处理"
      exit 1
    fi
  fi
fi

if [ "$DO_PUSH" = "1" ]; then
  AHEAD="$(git rev-list --count "@{upstream}..HEAD" 2>/dev/null || echo 1)"
  if [ "$AHEAD" != "0" ]; then
    if ! git push "$REMOTE" "HEAD:$BRANCH" >/dev/null 2>&1; then
      log "[auto-sync] push 失败，请检查远程地址与凭据"
      exit 1
    fi
    log "[auto-sync] 已推送到 ${REMOTE}/${BRANCH}（${AHEAD} 个提交）"
  else
    log "[auto-sync] 远程已是最新，无需推送"
  fi
fi
