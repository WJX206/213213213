import { openDatabase } from './db.js';
import { createMailer } from './mailer.js';
import { buildMail, loadTemplates } from './templates.js';
import {
  codeHash,
  extractCodeCandidates,
  extractEmailAddress,
  genCode,
  genToken,
  hmacHex,
  isAutoReply,
  isValidCodeShape,
  isValidEmail,
  isWhitelisted,
  normalizeCode,
  normalizeEmail,
  nowSec,
  safeEqualHex,
} from './util.js';
import { parseWhitelist } from './config.js';

function makeResp(status, success, code, message, extra = {}) {
  return {
    status,
    body: {
      success,
      code,
      message,
      retry_after: 0,
      expire_minutes: 0,
      need_confirm: false,
      confirm_token: '',
      ...extra,
    },
  };
}

export function createService(config, deps = {}) {
  if (!config.codeSecret || config.codeSecret.length < 8) {
    throw new Error('CODE_SECRET 未配置或过短（至少 8 个字符，建议 64 位随机十六进制）');
  }
  const db = deps.db || openDatabase(config.dbPath);
  const mailer = deps.mailer || createMailer(config);
  const templates = deps.templates || loadTemplates(config.templatesDir);
  const logger = deps.logger || console;
  const whitelist = parseWhitelist(config.whitelistRaw);
  const expireMinutes = Math.max(1, Math.ceil(config.codeTtlSeconds / 60));

  /* ------------------------------------------------------------------ */
  /* 基础数据工具                                                        */
  /* ------------------------------------------------------------------ */

  function insertEvent(email, ip, kind, now) {
    db.prepare('INSERT INTO send_events (email, ip, kind, created_at) VALUES (?, ?, ?, ?)')
      .run(email, ip || null, kind, now);
  }

  function cooldownRemaining(email, kinds, now) {
    const placeholders = kinds.map(() => '?').join(',');
    const row = db.prepare(
      `SELECT created_at FROM send_events WHERE email = ? AND kind IN (${placeholders}) ORDER BY id DESC LIMIT 1`,
    ).get(email, ...kinds);
    if (!row) return 0;
    return Math.max(0, row.created_at + config.resendCooldownSeconds - now);
  }

  function expireStale(email, now) {
    db.prepare(
      `UPDATE email_challenges
       SET status = 'expired'
       WHERE email = ?
         AND ((status = 'pending' AND expires_at <= ?)
           OR (status = 'confirmed' AND confirm_expires_at IS NOT NULL AND confirm_expires_at <= ?))`,
    ).run(email, now, now);
  }

  function getActiveCode(email, now) {
    return db.prepare(
      `SELECT * FROM verification_codes
       WHERE email = ? AND consumed_at IS NULL AND expires_at > ?
       ORDER BY id DESC LIMIT 1`,
    ).get(email, now);
  }

  function invalidateCodes(email, now) {
    db.prepare('UPDATE verification_codes SET consumed_at = ? WHERE email = ? AND consumed_at IS NULL')
      .run(now, email);
  }

  function createFinalCode(email, mode, ip, now) {
    invalidateCodes(email, now);
    const code = genCode();
    const hash = codeHash(config.codeSecret, email, code);
    const info = db.prepare(
      `INSERT INTO verification_codes
       (email, code_hash, mode, expires_at, attempts, max_attempts, created_at, request_ip)
       VALUES (?, ?, ?, ?, 0, ?, ?, ?)`,
    ).run(email, hash, mode, now + config.codeTtlSeconds, config.maxVerifyAttempts, now, ip || null);
    return { id: Number(info.lastInsertRowid), code };
  }

  function getLatestChallenge(email, status, now) {
    if (status === 'pending') {
      return db.prepare(
        `SELECT * FROM email_challenges
         WHERE email = ? AND status = 'pending' AND expires_at > ?
         ORDER BY id DESC LIMIT 1`,
      ).get(email, now);
    }
    return db.prepare(
      `SELECT * FROM email_challenges
       WHERE email = ? AND status = 'confirmed' AND confirm_expires_at IS NOT NULL AND confirm_expires_at > ?
       ORDER BY id DESC LIMIT 1`,
    ).get(email, now);
  }

  function createChallenge(email, ip, now) {
    const code = genCode();
    const hash = codeHash(config.codeSecret, email, code);
    const token = genToken('ch_');
    const info = db.prepare(
      `INSERT INTO email_challenges
       (email, challenge_hash, confirm_token, status, expires_at, created_at, request_ip)
       VALUES (?, ?, ?, 'pending', ?, ?, ?)`,
    ).run(email, hash, token, now + config.challengeTtlSeconds, now, ip || null);
    return { id: Number(info.lastInsertRowid), code, token };
  }

  function expirePendingChallenges(email) {
    db.prepare("UPDATE email_challenges SET status = 'expired' WHERE email = ? AND status = 'pending'")
      .run(email);
  }

  async function deliverMail(template, email, mail, idempotencyKey) {
    const result = await mailer.send({
      to: email,
      subject: mail.subject,
      text: mail.text,
      html: mail.html,
      idempotencyKey,
      metadata: { template },
    });
    db.prepare(
      `INSERT INTO mail_logs (email, template, status, provider_message_id, error, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      email,
      template,
      result.ok ? 'sent' : 'failed',
      result.ok ? (result.messageId || null) : null,
      result.ok ? null : (result.error || 'unknown'),
      nowSec(),
    );
    if (!result.ok && logger && typeof logger.error === 'function') {
      logger.error(`[mail] ${template} 发送失败: ${result.error}`);
    }
    return result;
  }

  function checkSendRateLimits(email, ip, now) {
    const emailDay = db.prepare(
      `SELECT COUNT(*) AS c, MIN(created_at) AS m FROM send_events
       WHERE email = ? AND kind IN ('code', 'challenge') AND created_at > ?`,
    ).get(email, now - 86400);
    if (emailDay.c >= config.rateEmailPerDay) {
      const retry = emailDay.m ? Math.max(1, emailDay.m + 86400 - now) : 3600;
      return makeResp(429, false, 429, '该邮箱今日发送次数已达上限，请明天再试。', { retry_after: retry });
    }

    if (ip) {
      const ipHour = db.prepare(
        `SELECT COUNT(*) AS c, MIN(created_at) AS m FROM send_events
         WHERE ip = ? AND kind IN ('code', 'challenge') AND created_at > ?`,
      ).get(ip, now - 3600);
      if (ipHour.c >= config.rateIpPerHour) {
        const retry = ipHour.m ? Math.max(1, ipHour.m + 3600 - now) : 300;
        return makeResp(429, false, 429, '操作过于频繁，请稍后再试。', { retry_after: retry });
      }

      const ipDay = db.prepare(
        `SELECT COUNT(*) AS c, MIN(created_at) AS m FROM send_events
         WHERE ip = ? AND kind IN ('code', 'challenge') AND created_at > ?`,
      ).get(ip, now - 86400);
      if (ipDay.c >= config.rateIpPerDay) {
        const retry = ipDay.m ? Math.max(1, ipDay.m + 86400 - now) : 3600;
        return makeResp(429, false, 429, '当前 IP 今日发送次数已达上限，请明天再试。', { retry_after: retry });
      }
    }
    return null;
  }

  /* ------------------------------------------------------------------ */
  /* 发码                                                                */
  /* ------------------------------------------------------------------ */

  async function issueFinalForConfirmed(email, ip, now) {
    const { id, code } = createFinalCode(email, 'confirmed', ip, now);
    const mail = buildMail('code-confirmed', { email, code }, config, templates);
    const result = await deliverMail('code-confirmed', email, mail, `code-${id}-${now}`);
    if (!result.ok) {
      db.prepare('DELETE FROM verification_codes WHERE id = ?').run(id);
      return { ok: false, error: result.error };
    }
    db.prepare('UPDATE verification_codes SET mail_message_id = ? WHERE id = ?')
      .run(result.messageId || null, id);
    insertEvent(email, ip, 'code', now);
    return { ok: true, id };
  }

  async function sendDirect(email, ip, now) {
    const active = getActiveCode(email, now);
    const remaining = cooldownRemaining(email, ['code'], now);

    if (active && remaining > 0) {
      return makeResp(200, true, 0, '验证码已发送，请查收邮箱。', {
        retry_after: remaining,
        expire_minutes: expireMinutes,
      });
    }
    if (remaining > 0) {
      return makeResp(429, false, 429, `验证码发送过于频繁，请 ${remaining} 秒后再试。`, {
        retry_after: remaining,
      });
    }

    const { id, code } = createFinalCode(email, 'direct', ip, now);
    const mail = buildMail('code-direct', { email, code }, config, templates);
    const result = await deliverMail('code-direct', email, mail, `code-${id}-${now}`);
    if (!result.ok) {
      db.prepare('DELETE FROM verification_codes WHERE id = ?').run(id);
      return makeResp(502, false, 502, '邮件发送失败，请稍后重试。');
    }
    db.prepare('UPDATE verification_codes SET mail_message_id = ? WHERE id = ?')
      .run(result.messageId || null, id);
    insertEvent(email, ip, 'code', now);
    return makeResp(200, true, 0, '验证码已发送，请查收邮箱。', {
      retry_after: config.resendCooldownSeconds,
      expire_minutes: expireMinutes,
    });
  }

  async function sendChallengeMail(email, ip, now) {
    expirePendingChallenges(email);
    const challenge = createChallenge(email, ip, now);
    const mail = buildMail('confirm-reply', { email, challengeCode: challenge.code }, config, templates);
    const result = await deliverMail('confirm-reply', email, mail, `challenge-${challenge.id}-${now}`);
    if (!result.ok) {
      db.prepare('DELETE FROM email_challenges WHERE id = ?').run(challenge.id);
      return { ok: false, error: result.error };
    }
    insertEvent(email, ip, 'challenge', now);
    return { ok: true, token: challenge.token };
  }

  function needConfirm(message, retryAfter, token) {
    return makeResp(403, false, 403, message, {
      retry_after: retryAfter,
      need_confirm: true,
      confirm_token: token || '',
    });
  }

  async function sendCode({ email: rawEmail, ip } = {}) {
    const email = normalizeEmail(rawEmail);
    if (!isValidEmail(email)) {
      return makeResp(400, false, 400, '请填写正确的邮箱地址。');
    }
    const now = nowSec();
    expireStale(email, now);

    const limited = checkSendRateLimits(email, ip, now);
    if (limited) return limited;

    if (isWhitelisted(email, whitelist)) {
      return sendDirect(email, ip, now);
    }

    const pending = getLatestChallenge(email, 'pending', now);
    if (pending) {
      const remaining = cooldownRemaining(email, ['challenge'], now);
      if (remaining > 0) {
        return needConfirm('确认邮件已发送，请查收并回复邮件中的确认码。', remaining, pending.confirm_token);
      }
      const sent = await sendChallengeMail(email, ip, now);
      if (!sent.ok) return makeResp(502, false, 502, '邮件发送失败，请稍后重试。');
      return needConfirm(
        '该邮箱不在直接放行名单内，已发送安全确认邮件，请查收并直接回复邮件中的确认码。',
        config.resendCooldownSeconds,
        sent.token,
      );
    }

    const confirmed = getLatestChallenge(email, 'confirmed', now);
    if (confirmed) {
      const active = getActiveCode(email, now);
      const remaining = cooldownRemaining(email, ['code'], now);
      if (active && remaining > 0) {
        return makeResp(200, true, 0, '验证码已发送，请查收邮箱。', {
          retry_after: remaining,
          expire_minutes: expireMinutes,
        });
      }
      if (remaining > 0) {
        return makeResp(429, false, 429, `验证码发送过于频繁，请 ${remaining} 秒后再试。`, {
          retry_after: remaining,
        });
      }
      const issued = await issueFinalForConfirmed(email, ip, now);
      if (!issued.ok) return makeResp(502, false, 502, '邮件发送失败，请稍后重试。');
      return makeResp(200, true, 0, '验证码已发送，请查收邮箱。', {
        retry_after: config.resendCooldownSeconds,
        expire_minutes: expireMinutes,
      });
    }

    const sent = await sendChallengeMail(email, ip, now);
    if (!sent.ok) return makeResp(502, false, 502, '邮件发送失败，请稍后重试。');
    return needConfirm(
      '该邮箱不在直接放行名单内，已发送安全确认邮件，请查收并直接回复邮件中的确认码。',
      config.resendCooldownSeconds,
      sent.token,
    );
  }

  /* ------------------------------------------------------------------ */
  /* 校验                                                                */
  /* ------------------------------------------------------------------ */

  function recordVerifyFail(email, ip, now) {
    insertEvent(email, ip, 'verify_fail', now);
  }

  function verifyFailResponse() {
    return makeResp(400, false, 400, '验证码错误或已过期，请重新获取。');
  }

  async function verifyCode({ email: rawEmail, code: rawCode, ip } = {}) {
    const email = normalizeEmail(rawEmail);
    const code = normalizeCode(rawCode);
    if (!isValidEmail(email)) {
      return makeResp(400, false, 400, '请填写正确的邮箱地址。');
    }
    const now = nowSec();

    const fails = db.prepare(
      `SELECT COUNT(*) AS c, MIN(created_at) AS m FROM send_events
       WHERE email = ? AND kind = 'verify_fail' AND created_at > ?`,
    ).get(email, now - 600);
    if (fails.c >= config.rateVerifyFailsPer10Min) {
      const retry = fails.m ? Math.max(1, fails.m + 600 - now) : 60;
      return makeResp(429, false, 429, '验证失败次数过多，请稍后再试。', { retry_after: retry });
    }

    if (!isValidCodeShape(code)) {
      recordVerifyFail(email, ip, now);
      return verifyFailResponse();
    }

    const active = getActiveCode(email, now);
    if (!active) {
      recordVerifyFail(email, ip, now);
      return verifyFailResponse();
    }
    if (active.attempts >= active.max_attempts) {
      db.prepare('UPDATE verification_codes SET consumed_at = ? WHERE id = ?').run(now, active.id);
      recordVerifyFail(email, ip, now);
      return verifyFailResponse();
    }

    const expected = codeHash(config.codeSecret, email, code);
    if (!safeEqualHex(expected, active.code_hash)) {
      const attempts = active.attempts + 1;
      if (attempts >= active.max_attempts) {
        db.prepare('UPDATE verification_codes SET attempts = ?, consumed_at = ? WHERE id = ?')
          .run(attempts, now, active.id);
      } else {
        db.prepare('UPDATE verification_codes SET attempts = ? WHERE id = ?').run(attempts, active.id);
      }
      recordVerifyFail(email, ip, now);
      return verifyFailResponse();
    }

    db.prepare('UPDATE verification_codes SET consumed_at = ? WHERE id = ?').run(now, active.id);
    db.prepare("UPDATE email_challenges SET status = 'consumed' WHERE email = ? AND status = 'confirmed'")
      .run(email);
    db.prepare('INSERT INTO verified_audit (email, verified_at, request_ip) VALUES (?, ?, ?)')
      .run(email, now, ip || null);
    return makeResp(200, true, 0, '邮箱验证成功。');
  }

  /* ------------------------------------------------------------------ */
  /* 回复处理（Webhook + 轮询共用）                                       */
  /* ------------------------------------------------------------------ */

  async function handleReply(payload, meta = {}) {
    if (!payload || typeof payload !== 'object') {
      return { ok: false, matched: false, error: 'invalid payload' };
    }
    const now = nowSec();
    const fromEmail = extractEmailAddress(payload.from || payload.from_email || '');
    const text = typeof payload.text === 'string' ? payload.text : '';
    const subject = typeof payload.subject === 'string' ? payload.subject : '';
    const rawMessageId = String(payload.message_id || '').trim();
    const messageId = rawMessageId || `local-${hmacHex(config.codeSecret, `${fromEmail}|${subject}|${text}|${payload.received_at || ''}`).slice(0, 24)}`;

    const inserted = db.prepare(
      'INSERT OR IGNORE INTO processed_replies (message_id, from_email, matched, created_at) VALUES (?, ?, 0, ?)',
    ).run(messageId, fromEmail || null, now);
    if (inserted.changes === 0) {
      return { ok: true, matched: false, duplicate: true };
    }

    if (isAutoReply(payload.headers)) {
      return { ok: true, matched: false, ignored: true };
    }
    if (!isValidEmail(fromEmail)) {
      return { ok: true, matched: false };
    }

    const pending = getLatestChallenge(fromEmail, 'pending', now);
    if (!pending) {
      return { ok: true, matched: false };
    }

    const candidates = extractCodeCandidates(text);
    let matched = false;
    for (const candidate of candidates) {
      if (!isValidCodeShape(candidate)) continue;
      const hash = codeHash(config.codeSecret, fromEmail, candidate);
      if (safeEqualHex(hash, pending.challenge_hash)) {
        matched = true;
        break;
      }
    }
    if (!matched) {
      return { ok: true, matched: false };
    }

    db.prepare(
      `UPDATE email_challenges
       SET status = 'confirmed', confirmed_at = ?, confirm_expires_at = ?, reply_message_id = ?
       WHERE id = ?`,
    ).run(now, now + config.confirmWindowSeconds, messageId, pending.id);
    db.prepare('UPDATE processed_replies SET matched = 1 WHERE message_id = ?').run(messageId);

    const issued = await issueFinalForConfirmed(fromEmail, meta.ip || null, now);
    if (!issued.ok) {
      return { ok: true, matched: true, mail_sent: false };
    }
    return { ok: true, matched: true, mail_sent: true };
  }

  async function pollReplies() {
    const { pollUrl, pollToken } = config.reply;
    if (!pollUrl) return { ok: false, error: 'MAIL_REPLY_POLL_URL 未配置' };
    const cursorRow = db.prepare("SELECT value FROM meta WHERE key = 'reply_cursor'").get();
    const since = cursorRow ? cursorRow.value : '';

    let url;
    try {
      url = new URL(pollUrl);
      url.searchParams.set('since', since || '');
      url.searchParams.set('limit', '50');
    } catch {
      return { ok: false, error: 'MAIL_REPLY_POLL_URL 不是合法 URL' };
    }

    const headers = {};
    if (pollToken) headers.Authorization = `Bearer ${pollToken}`;

    let res;
    try {
      res = await fetch(url, { headers, signal: AbortSignal.timeout(10000) });
    } catch (err) {
      return { ok: false, error: String(err && err.message ? err.message : err) };
    }
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };

    let data;
    try {
      data = await res.json();
    } catch {
      return { ok: false, error: '轮询接口返回非 JSON' };
    }

    let processed = 0;
    let matched = 0;
    const items = Array.isArray(data && data.items) ? data.items : [];
    for (const item of items) {
      const r = await handleReply(item, { source: 'poll' });
      processed += 1;
      if (r.matched) matched += 1;
    }
    if (data && data.next_cursor !== undefined && data.next_cursor !== null && data.next_cursor !== '') {
      db.prepare(
        `INSERT INTO meta (key, value) VALUES ('reply_cursor', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      ).run(String(data.next_cursor));
    }
    return { ok: true, processed, matched };
  }

  /* ------------------------------------------------------------------ */
  /* 状态查询                                                            */
  /* ------------------------------------------------------------------ */

  function getStatus(rawEmail) {
    const email = normalizeEmail(rawEmail);
    if (!isValidEmail(email)) {
      return makeResp(400, false, 400, '请填写正确的邮箱地址。');
    }
    const now = nowSec();
    expireStale(email, now);
    const whitelisted = isWhitelisted(email, whitelist);
    const verifiedRow = db.prepare(
      'SELECT verified_at FROM verified_audit WHERE email = ? ORDER BY id DESC LIMIT 1',
    ).get(email);
    const active = getActiveCode(email, now);
    const challenge = db.prepare(
      'SELECT status, expires_at, confirm_expires_at FROM email_challenges WHERE email = ? ORDER BY id DESC LIMIT 1',
    ).get(email);

    return makeResp(200, true, 0, 'ok', {
      whitelisted,
      verified: Boolean(verifiedRow),
      verified_at: verifiedRow ? verifiedRow.verified_at : null,
      has_active_code: Boolean(active),
      challenge_status: challenge ? challenge.status : null,
      challenge_expires_at: challenge ? challenge.expires_at : null,
      confirm_expires_at: challenge ? (challenge.confirm_expires_at || null) : null,
    });
  }

  return {
    sendCode,
    verifyCode,
    handleReply,
    pollReplies,
    getStatus,
    close() {
      db.close();
    },
    db,
    config,
  };
}
