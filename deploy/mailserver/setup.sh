#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

MAIL_DOMAIN="${MAIL_DOMAIN:-laneoj.xyz}"
MAIL_HOST="${MAIL_HOST:-mail.${MAIL_DOMAIN}}"
MAIL_ACCOUNT="${MAIL_ACCOUNT:-verify@${MAIL_DOMAIN}}"

log() { printf '[mailserver] %s\n' "$*"; }
warn() { printf '[mailserver] 警告：%s\n' "$*" >&2; }

if ! command -v docker >/dev/null 2>&1; then
  echo "未找到 docker，请先安装 Docker Engine 与 Compose 插件。" >&2
  exit 1
fi

if docker compose version >/dev/null 2>&1; then
  COMPOSE=(docker compose)
elif command -v docker-compose >/dev/null 2>&1; then
  COMPOSE=(docker-compose)
else
  echo "未找到 docker compose / docker-compose。" >&2
  exit 1
fi

if command -v ss >/dev/null 2>&1 && ss -lnt 2>/dev/null | grep -qE '[:.]25[[:space:]]'; then
  warn "本机 25 端口已被占用，容器可能无法启动；请先停掉占用 25 端口的服务。"
fi

if [ ! -f mailserver.env ]; then
  cp mailserver.env.example mailserver.env
  log "已生成 mailserver.env"
fi

mkdir -p certs data/config data/mail-data data/mail-state data/mail-logs

if [ ! -f certs/fullchain.pem ] || [ ! -f certs/privkey.pem ]; then
  if ! command -v openssl >/dev/null 2>&1; then
    echo "未找到 openssl，无法生成证书。" >&2
    exit 1
  fi
  openssl req -x509 -nodes -newkey rsa:2048 -days 3650 \
    -keyout certs/privkey.pem -out certs/fullchain.pem \
    -subj "/CN=${MAIL_HOST}" \
    -addext "subjectAltName=DNS:${MAIL_HOST}" >/dev/null 2>&1
  chmod 600 certs/privkey.pem
  log "已生成自签证书 certs/fullchain.pem（建议上线后替换为 Let's Encrypt 证书）"
fi

if [ -z "${MAIL_ACCOUNT_PASSWORD:-}" ] && [ -f .mail-account.env ]; then
  # shellcheck disable=SC1091
  . ./.mail-account.env
fi
if [ -z "${MAIL_ACCOUNT_PASSWORD:-}" ]; then
  MAIL_ACCOUNT_PASSWORD="$(openssl rand -base64 24 | tr -d '\n/+=' | cut -c1-20)"
fi

umask 077
cat > .mail-account.env <<EOF
MAIL_ACCOUNT=${MAIL_ACCOUNT}
MAIL_ACCOUNT_PASSWORD=${MAIL_ACCOUNT_PASSWORD}
EOF

log "启动 docker-mailserver..."
"${COMPOSE[@]}" up -d

log "等待邮件服务初始化..."
ready=0
for _ in $(seq 1 90); do
  if docker exec mailserver setup help >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 2
done
if [ "$ready" -ne 1 ]; then
  echo "邮件服务在预期时间内未就绪，请查看：${COMPOSE[*]} logs mailserver" >&2
  exit 1
fi

if docker exec mailserver setup email list 2>/dev/null | tr -d '\r' | grep -qi "^${MAIL_ACCOUNT}$"; then
  docker exec mailserver setup email update "$MAIL_ACCOUNT" "$MAIL_ACCOUNT_PASSWORD" >/dev/null
  log "已更新邮箱账号 ${MAIL_ACCOUNT}"
else
  docker exec mailserver setup email add "$MAIL_ACCOUNT" "$MAIL_ACCOUNT_PASSWORD" >/dev/null
  log "已创建邮箱账号 ${MAIL_ACCOUNT}"
fi

log "生成 DKIM 密钥..."
if ! docker exec mailserver setup config dkim domain "$MAIL_DOMAIN" >/dev/null 2>&1; then
  warn "自动生成 DKIM 失败，请稍后手动执行：docker exec mailserver setup config dkim domain ${MAIL_DOMAIN}"
fi
"${COMPOSE[@]}" restart mailserver >/dev/null

DKIM_FILE="$(find data/config -type f -name 'mail.txt' 2>/dev/null | head -n 1 || true)"
PUBLIC_IP="$(curl -4 -fsS --max-time 3 https://ifconfig.me 2>/dev/null || true)"

echo
echo "================ 邮箱账号 ================"
echo "账号：${MAIL_ACCOUNT}"
echo "密码：${MAIL_ACCOUNT_PASSWORD}"
echo "（已保存到 ${SCRIPT_DIR}/.mail-account.env，权限 600）"
echo
echo "================ DNS 记录 ================"
echo "A    ${MAIL_HOST}            -> ${PUBLIC_IP:-<服务器公网IP>}"
echo "MX   ${MAIL_DOMAIN}          -> ${MAIL_HOST} (优先级 10)"
echo "TXT  ${MAIL_DOMAIN}          -> \"v=spf1 mx -all\""
echo "TXT  _dmarc.${MAIL_DOMAIN}   -> \"v=DMARC1; p=quarantine; rua=mailto:${MAIL_ACCOUNT}; adkim=s; aspf=s\""
if [ -n "$DKIM_FILE" ] && [ -f "$DKIM_FILE" ]; then
  echo "DKIM 公钥文件：${SCRIPT_DIR}/${DKIM_FILE}"
  echo "把该文件内容作为 TXT 记录发布到 DNS（记录名通常为 mail._domainkey.${MAIL_DOMAIN}）："
  sed 's/^/    /' "$DKIM_FILE"
else
  echo "DKIM 公钥文件尚未生成，稍后执行 docker exec mailserver setup config dkim domain ${MAIL_DOMAIN} 后查看 data/config 下的 mail.txt"
fi
echo "PTR  在服务器商控制台把 ${PUBLIC_IP:-<公网IP>} 的反向解析设置为 ${MAIL_HOST}"
echo
echo "================ 端口检查 ================"
echo "需确保云厂商安全组放行入站 25（收信必须），并确认 25 出站未被封禁。"
echo
echo "================ Gateway 配置 ================"
cat <<EOF
在 /opt/lane-email-verify/.env.gateway 中填写：

SMTP_HOST=127.0.0.1
SMTP_PORT=587
SMTP_SECURE=false
SMTP_USER=${MAIL_ACCOUNT}
SMTP_PASS=${MAIL_ACCOUNT_PASSWORD}
SMTP_TLS_REJECT_UNAUTHORIZED=false
IMAP_HOST=127.0.0.1
IMAP_PORT=993
IMAP_SECURE=true
IMAP_USER=${MAIL_ACCOUNT}
IMAP_PASS=${MAIL_ACCOUNT_PASSWORD}
IMAP_TLS_REJECT_UNAUTHORIZED=false

说明：127.0.0.1 使用自签证书时 rejectUnauthorized 保持 false；
换成 Let's Encrypt 证书后如验证通过可改为 true。
EOF
