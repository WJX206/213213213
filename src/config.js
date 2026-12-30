import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(__dirname, '..');

export function loadEnvFile(file = path.join(ROOT_DIR, '.env')) {
  if (!fs.existsSync(file)) return;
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
    if (process.env[key] === undefined) process.env[key] = val;
  }
}

function toInt(value, fallback, min = 0) {
  const n = Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(n) || n < min) return fallback;
  return n;
}

function toStringValue(value, fallback = '') {
  return value === undefined || value === null ? fallback : String(value).trim();
}

function toBool(value, fallback = false) {
  if (value === undefined || value === null || value === '') return fallback;
  const s = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(s)) return true;
  if (['0', 'false', 'no', 'off'].includes(s)) return false;
  return fallback;
}

export function loadConfig(env = process.env) {
  const smtpSecure = toBool(env.SMTP_SECURE, true);
  return {
    nodeEnv: toStringValue(env.NODE_ENV, 'development'),
    port: toInt(env.PORT, 3000, 0),
    dbPath: path.resolve(ROOT_DIR, toStringValue(env.DB_PATH, './data/verify.db')),
    siteUrl: toStringValue(env.SITE_URL, 'https://laneoj.xyz').replace(/\/+$/, ''),
    logoUrl: toStringValue(env.LOGO_URL, 'https://laneoj.xyz/assets/img/email-logo.png'),
    brandName: toStringValue(env.BRAND_NAME, '阡陌 OJ'),
    brandUrl: toStringValue(env.BRAND_URL, 'https://laneoj.xyz').replace(/\/+$/, ''),
    templatesDir: path.join(ROOT_DIR, 'docs', 'email-templates'),

    codeSecret: toStringValue(env.CODE_SECRET, ''),
    apiKey: toStringValue(env.API_KEY, ''),
    whitelistRaw: toStringValue(env.EMAIL_DOMAIN_WHITELIST, 'laneoj.xyz'),
    codeTtlSeconds: toInt(env.CODE_TTL_SECONDS, 600, 1),
    challengeTtlSeconds: toInt(env.CHALLENGE_TTL_SECONDS, 1800, 1),
    confirmWindowSeconds: toInt(env.CONFIRM_WINDOW_SECONDS, 1800, 1),
    resendCooldownSeconds: toInt(env.RESEND_COOLDOWN_SECONDS, 60, 0),
    maxVerifyAttempts: toInt(env.MAX_VERIFY_ATTEMPTS, 5, 1),
    rateEmailPerDay: toInt(env.RATE_LIMIT_EMAIL_PER_DAY, 10, 1),
    rateIpPerHour: toInt(env.RATE_LIMIT_IP_PER_HOUR, 30, 1),
    rateIpPerDay: toInt(env.RATE_LIMIT_IP_PER_DAY, 100, 1),
    rateVerifyFailsPer10Min: toInt(env.RATE_LIMIT_VERIFY_FAILS_PER_10MIN, 5, 1),

    mail: {
      driver: toStringValue(env.MAIL_DRIVER, 'smtp').toLowerCase(),
      apiUrl: toStringValue(env.MAIL_API_URL, ''),
      apiToken: toStringValue(env.MAIL_API_TOKEN, ''),
      timeoutMs: toInt(env.MAIL_API_TIMEOUT_MS, 5000, 100),
      from: toStringValue(env.MAIL_FROM, '阡陌 OJ <noreply@laneoj.xyz>'),
      replyTo: toStringValue(env.MAIL_REPLY_TO, 'verify@laneoj.xyz'),
      smtp: {
        host: toStringValue(env.SMTP_HOST, ''),
        port: toInt(env.SMTP_PORT, smtpSecure ? 465 : 587, 1),
        secure: smtpSecure,
        user: toStringValue(env.SMTP_USER, ''),
        pass: toStringValue(env.SMTP_PASS, ''),
        rejectUnauthorized: toBool(env.SMTP_TLS_REJECT_UNAUTHORIZED, true),
      },
    },

    reply: {
      mode: toStringValue(env.MAIL_REPLY_MODE, 'both').toLowerCase(),
      hookToken: toStringValue(env.REPLY_HOOK_TOKEN, ''),
      allowIps: toStringValue(env.REPLY_HOOK_ALLOW_IPS, '127.0.0.1')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
      pollUrl: toStringValue(env.MAIL_REPLY_POLL_URL, ''),
      pollToken: toStringValue(env.MAIL_REPLY_POLL_TOKEN, ''),
      pollIntervalMs: toInt(env.MAIL_REPLY_POLL_INTERVAL_MS, 10000, 500),
    },
  };
}

export function parseWhitelist(raw) {
  const entries = [];
  for (const item of String(raw || '').split(',')) {
    const domain = item.trim().toLowerCase();
    if (domain) entries.push(domain);
  }
  return entries;
}
