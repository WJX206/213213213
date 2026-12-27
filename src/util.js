import crypto from 'node:crypto';

export const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const CODE_LENGTH = 8;

export function nowSec() {
  return Math.floor(Date.now() / 1000);
}

export function genCode(length = CODE_LENGTH) {
  let out = '';
  for (let i = 0; i < length; i += 1) {
    out += CODE_ALPHABET[crypto.randomInt(0, CODE_ALPHABET.length)];
  }
  return out;
}

export function hmacHex(secret, message) {
  return crypto.createHmac('sha256', secret).update(message).digest('hex');
}

export function codeHash(secret, email, code) {
  return hmacHex(secret, `${email}|${code}`);
}

export function safeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'hex');
  const bufB = Buffer.from(b, 'hex');
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function safeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function genToken(prefix = '') {
  return `${prefix}${crypto.randomBytes(12).toString('hex')}`;
}

export function normalizeEmail(raw) {
  if (typeof raw !== 'string') return '';
  return raw.trim().toLowerCase();
}

const EMAIL_RE = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;

export function isValidEmail(email) {
  if (!email || email.length > 254) return false;
  if (/[\r\n]/.test(email)) return false;
  return EMAIL_RE.test(email);
}

export function normalizeCode(raw) {
  if (typeof raw !== 'string') return '';
  return raw.trim().toUpperCase();
}

export function isValidCodeShape(code) {
  return /^[A-Z0-9]{8}$/.test(code);
}

export function domainOf(email) {
  const idx = email.lastIndexOf('@');
  return idx === -1 ? '' : email.slice(idx + 1).toLowerCase();
}

/** 白名单匹配：精确域名，或 *.example.com 匹配其任意子域 */
export function isWhitelisted(email, whitelist = []) {
  const domain = domainOf(email);
  if (!domain) return false;
  for (const entry of whitelist) {
    const item = String(entry).trim().toLowerCase();
    if (!item) continue;
    if (item.startsWith('*.')) {
      const base = item.slice(2);
      if (base && domain.endsWith(`.${base}`)) return true;
    } else if (domain === item) {
      return true;
    }
  }
  return false;
}

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function extractEmailAddress(raw) {
  if (typeof raw !== 'string') return '';
  const m = raw.match(/<([^<>]+)>/);
  const candidate = m ? m[1] : raw;
  return normalizeEmail(candidate.replace(/^mailto:/i, '').split(/\s+/)[0] || '');
}

/** 去掉回复中的引用原文，只保留用户新写的内容 */
export function stripQuotedText(text) {
  if (typeof text !== 'string') return '';
  const normalized = text.replace(/\r\n/g, '\n');
  const markers = [
    /^\s*>/m,
    /^\s*-{2,}\s*(?:原始邮件|Original Message|Forwarded message)/im,
    /^\s*在.{0,200}写道[:：]?\s*$/im,
    /^\s*On .{0,300}wrote:\s*$/im,
    /^\s*发件人[:：]/im,
  ];
  let cut = normalized.length;
  for (const re of markers) {
    const m = re.exec(normalized);
    if (m && m.index >= 0 && m.index < cut) cut = m.index;
  }
  return normalized.slice(0, cut);
}

export function extractCodeCandidates(text) {
  const top = stripQuotedText(String(text || ''));
  const found = top.match(/[A-Za-z0-9]{8}/g) || [];
  return [...new Set(found.map((s) => s.toUpperCase()))];
}

export function isAutoReply(headers) {
  if (!headers || typeof headers !== 'object') return false;
  const lower = {};
  for (const [k, v] of Object.entries(headers)) {
    lower[String(k).toLowerCase()] = String(v ?? '').trim().toLowerCase();
  }
  if (lower['x-autoreply'] !== undefined || lower['x-autorespond'] !== undefined || lower['x-autoresponder'] !== undefined) {
    return true;
  }
  const autoSubmitted = lower['auto-submitted'];
  if (autoSubmitted && autoSubmitted !== 'no' && autoSubmitted.startsWith('auto')) {
    return true;
  }
  const precedence = lower.precedence;
  if (precedence && ['bulk', 'auto_reply', 'junk', 'list'].includes(precedence)) {
    return true;
  }
  return false;
}
