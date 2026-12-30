import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(__dirname, '../..');

function readEnvFile(file) {
  const out = {};
  if (!file || !fs.existsSync(file)) return out;
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const idx = line.indexOf('=');
    if (idx === -1) continue;
    const key = line.slice(0, idx).trim();
    let val = line.slice(idx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

function toInt(value, fallback, min = 0) {
  const n = Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(n) || n < min) return fallback;
  return n;
}

function toBool(value, fallback = false) {
  if (value === undefined || value === null || value === '') return fallback;
  const s = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(s)) return true;
  if (['0', 'false', 'no', 'off'].includes(s)) return false;
  return fallback;
}

/**
 * 加载发信程序配置。
 * 优先级：process.env > MAIL_GATEWAY_ENV > .env.gateway > .env > /opt/lane-email-verify/.env
 * 后两个文件用于复用验证码服务的 MAIL_API_TOKEN / MAIL_REPLY_POLL_TOKEN / REPLY_HOOK_TOKEN 及 SMTP 配置。
 */
export function loadGatewayConfig(processEnv = process.env) {
  const files = [];
  if (processEnv.MAIL_GATEWAY_ENV) files.push(path.resolve(processEnv.MAIL_GATEWAY_ENV));
  files.push(path.join(ROOT_DIR, '.env.gateway'));
  files.push(path.join(ROOT_DIR, '.env'));
  files.push('/opt/lane-email-verify/.env');

  const fileEnv = {};
  for (const file of files) {
    Object.assign(fileEnv, readEnvFile(file));
  }
  const env = { ...fileEnv, ...processEnv };

  const smtpSecure = toBool(env.SMTP_SECURE, true);
  const imapSecure = toBool(env.IMAP_SECURE, true);

  return {
    host: String(env.MAIL_GATEWAY_HOST || '127.0.0.1').trim(),
    port: toInt(env.MAIL_GATEWAY_PORT, 8080, 0),
    dbPath: path.resolve(ROOT_DIR, String(env.MAIL_GATEWAY_DB_PATH || './data/mail-gateway.db').trim()),
    mailApiToken: String(env.MAIL_API_TOKEN || '').trim(),
    pollToken: String(env.MAIL_REPLY_POLL_TOKEN || '').trim(),

    smtp: {
      host: String(env.SMTP_HOST || '').trim(),
      port: toInt(env.SMTP_PORT, smtpSecure ? 465 : 587, 1),
      secure: smtpSecure,
      user: String(env.SMTP_USER || '').trim(),
      pass: String(env.SMTP_PASS || ''),
      rejectUnauthorized: toBool(env.SMTP_TLS_REJECT_UNAUTHORIZED, true),
      from: String(env.MAIL_FROM || env.SMTP_FROM || '阡陌 OJ <noreply@laneoj.xyz>').trim(),
      replyTo: String(env.MAIL_REPLY_TO || '').trim(),
      timeoutMs: toInt(env.SMTP_SEND_TIMEOUT_MS, 15000, 100),
      connectionTimeoutMs: toInt(env.SMTP_CONNECT_TIMEOUT_MS, 10000, 100),
      maxAttempts: toInt(env.MAIL_MAX_ATTEMPTS, 5, 1),
      retryBaseMs: toInt(env.MAIL_RETRY_BASE_MS, 5000, 10),
      workerIntervalMs: toInt(env.MAIL_WORKER_INTERVAL_MS, 1000, 50),
    },

    imap: {
      host: String(env.IMAP_HOST || '').trim(),
      port: toInt(env.IMAP_PORT, imapSecure ? 993 : 143, 1),
      secure: imapSecure,
      user: String(env.IMAP_USER || '').trim(),
      pass: String(env.IMAP_PASS || ''),
      mailbox: String(env.IMAP_MAILBOX || 'INBOX').trim() || 'INBOX',
      rejectUnauthorized: toBool(env.IMAP_TLS_REJECT_UNAUTHORIZED, true),
      pollIntervalMs: toInt(env.IMAP_POLL_INTERVAL_MS, 10000, 500),
      initialSync: toBool(env.IMAP_INITIAL_SYNC, false),
      socketTimeoutMs: toInt(env.IMAP_SOCKET_TIMEOUT_MS, 20000, 1000),
    },

    replyHook: {
      url: String(env.REPLY_HOOK_URL || 'http://127.0.0.1:3100/api/reply-hook').trim(),
      token: String(env.REPLY_HOOK_TOKEN || '').trim(),
      enabled: toBool(env.REPLY_HOOK_ENABLED, true),
      timeoutMs: toInt(env.REPLY_HOOK_TIMEOUT_MS, 5000, 100),
      maxAttempts: toInt(env.REPLY_HOOK_MAX_ATTEMPTS, 20, 1),
    },

    retentionDays: toInt(env.REPLY_RETENTION_DAYS, 7, 1),
  };
}
