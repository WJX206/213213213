import crypto from 'node:crypto';
import nodemailer from 'nodemailer';
import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';
import { openGatewayDatabase } from './db.js';

const MAX_ERROR_LEN = 500;

function deriveMailDomain(from) {
  const m = String(from || '').match(/@([A-Za-z0-9.-]+)/);
  return m ? m[1].toLowerCase() : 'laneoj.xyz';
}

export function createGateway(config, deps = {}) {
  const db = deps.db || openGatewayDatabase(config.dbPath);
  const logger = deps.logger || console;
  const mailDomain = deriveMailDomain(config.smtp.from);

  let transporter = null;
  function getTransporter() {
    if (!transporter) {
      transporter = nodemailer.createTransport({
        host: config.smtp.host,
        port: config.smtp.port,
        secure: config.smtp.secure,
        auth: config.smtp.user ? { user: config.smtp.user, pass: config.smtp.pass } : undefined,
        tls: { rejectUnauthorized: config.smtp.rejectUnauthorized },
        connectionTimeout: config.smtp.connectionTimeoutMs,
        greetingTimeout: config.smtp.connectionTimeoutMs,
        socketTimeout: config.smtp.timeoutMs,
      });
    }
    return transporter;
  }

  function getMeta(key) {
    const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key);
    return row ? row.value : '';
  }

  function setMeta(key, value) {
    db.prepare(
      `INSERT INTO meta (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    ).run(key, String(value));
  }

  /* ------------------------------------------------------------------ */
  /* 发信队列                                                            */
  /* ------------------------------------------------------------------ */

  let processing = false;
  let kickScheduled = false;
  let workerTimer = null;

  async function processQueueOnce() {
    if (processing) return { processed: 0, sent: 0, failed: 0 };
    processing = true;
    let processed = 0;
    let sent = 0;
    let failed = 0;
    try {
      while (true) {
        const now = Date.now();
        const row = db.prepare(
          "SELECT * FROM outbox WHERE status = 'queued' AND next_attempt_at <= ? ORDER BY id ASC LIMIT 1",
        ).get(now);
        if (!row) break;
        processed += 1;

        let payload;
        try {
          payload = JSON.parse(row.payload);
        } catch {
          payload = null;
        }

        let ok = false;
        let error = null;
        let permanent = false;
        if (!payload) {
          error = '队列内容损坏';
          permanent = true;
        } else if (!config.smtp.host) {
          error = 'SMTP_HOST 未配置';
          permanent = true;
        } else {
          try {
            await getTransporter().sendMail({
              from: payload.from || config.smtp.from,
              to: payload.to,
              replyTo: payload.reply_to || undefined,
              subject: payload.subject || '',
              text: payload.text || undefined,
              html: payload.html || undefined,
              messageId: row.message_id,
              headers: payload.idempotency_key
                ? { 'X-Idempotency-Key': String(payload.idempotency_key) }
                : undefined,
            });
            ok = true;
          } catch (err) {
            error = String(err && err.message ? err.message : err).slice(0, MAX_ERROR_LEN);
          }
        }

        const attempts = row.attempts + 1;
        if (ok) {
          db.prepare(
            "UPDATE outbox SET status = 'sent', attempts = ?, sent_at = ?, last_error = NULL WHERE id = ?",
          ).run(attempts, Date.now(), row.id);
          sent += 1;
          continue;
        }

        failed += 1;
        if (permanent || attempts >= config.smtp.maxAttempts) {
          db.prepare(
            "UPDATE outbox SET status = 'failed', attempts = ?, last_error = ?, next_attempt_at = 0 WHERE id = ?",
          ).run(attempts, error, row.id);
          logger.error(`[gateway] 邮件发送失败（永久/达上限）message_id=${row.message_id}: ${error}`);
          continue;
        }

        const delay = Math.min(300000, config.smtp.retryBaseMs * 2 ** (attempts - 1));
        db.prepare(
          "UPDATE outbox SET status = 'queued', attempts = ?, last_error = ?, next_attempt_at = ? WHERE id = ?",
        ).run(attempts, error, Date.now() + delay, row.id);
        logger.error(`[gateway] 邮件发送失败，将在 ${delay}ms 后重试 message_id=${row.message_id}: ${error}`);
        break;
      }
    } finally {
      processing = false;
    }
    return { processed, sent, failed };
  }

  function kickWorker() {
    if (kickScheduled) return;
    kickScheduled = true;
    setImmediate(async () => {
      kickScheduled = false;
      try {
        await processQueueOnce();
      } catch (err) {
        logger.error('[gateway] 队列处理异常:', err && err.message ? err.message : err);
      }
    });
  }

  function startWorker() {
    if (workerTimer) return () => {};
    workerTimer = setInterval(() => {
      processQueueOnce().catch((err) => {
        logger.error('[gateway] 队列处理异常:', err && err.message ? err.message : err);
      });
    }, config.smtp.workerIntervalMs);
    if (typeof workerTimer.unref === 'function') workerTimer.unref();
    kickWorker();
    return () => {
      if (workerTimer) clearInterval(workerTimer);
      workerTimer = null;
    };
  }

  function enqueueMail(input) {
    const now = Date.now();
    const idem = input.idempotency_key ? String(input.idempotency_key) : null;

    if (idem) {
      const existing = db.prepare('SELECT message_id FROM outbox WHERE idempotency_key = ?').get(idem);
      if (existing) return { message_id: existing.message_id, duplicate: true };
    }

    const messageId = input.message_id || `<${crypto.randomUUID()}@${mailDomain}>`;
    const payload = {
      from: input.from || config.smtp.from,
      to: input.to,
      reply_to: input.reply_to || config.smtp.replyTo || '',
      subject: input.subject || '',
      text: input.text || '',
      html: input.html || '',
      idempotency_key: idem,
      metadata: input.metadata || {},
    };

    try {
      db.prepare(
        `INSERT INTO outbox (message_id, idempotency_key, payload, status, attempts, next_attempt_at, created_at)
         VALUES (?, ?, ?, 'queued', 0, ?, ?)`,
      ).run(messageId, idem, JSON.stringify(payload), now, now);
    } catch (err) {
      if (idem) {
        const existing = db.prepare('SELECT message_id FROM outbox WHERE idempotency_key = ?').get(idem);
        if (existing) return { message_id: existing.message_id, duplicate: true };
      }
      throw err;
    }

    kickWorker();
    return { message_id: messageId };
  }

  /* ------------------------------------------------------------------ */
  /* 回复列表与 Webhook 推送                                              */
  /* ------------------------------------------------------------------ */

  function rowToReplyItem(row) {
    let headers = {};
    try {
      headers = JSON.parse(row.headers || '{}');
    } catch {
      headers = {};
    }
    return {
      message_id: row.message_id,
      from: row.from_addr,
      subject: row.subject || '',
      text: row.text_body || '',
      headers,
      received_at: row.received_at || '',
    };
  }

  function listReplies({ since = '', limit = 50 } = {}) {
    const sinceNum = Number.parseInt(String(since || '0'), 10);
    const start = Number.isFinite(sinceNum) && sinceNum > 0 ? sinceNum : 0;
    const limitNum = Number.parseInt(String(limit || '50'), 10);
    const lim = Math.min(100, Math.max(1, Number.isFinite(limitNum) ? limitNum : 50));
    const rows = db.prepare('SELECT * FROM replies WHERE id > ? ORDER BY id ASC LIMIT ?').all(start, lim);
    const items = rows.map(rowToReplyItem);
    const nextCursor = rows.length > 0 ? String(rows[rows.length - 1].id) : (start > 0 ? String(start) : '');
    return { items, next_cursor: nextCursor };
  }

  function insertReply(item) {
    const headers = item.headers && typeof item.headers === 'object' ? item.headers : {};
    const result = db.prepare(
      `INSERT OR IGNORE INTO replies
       (message_id, from_addr, subject, text_body, headers, received_at, notified, notify_attempts, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?)`,
    ).run(
      String(item.message_id),
      String(item.from || ''),
      String(item.subject || ''),
      String(item.text || ''),
      JSON.stringify(headers),
      String(item.received_at || ''),
      Date.now(),
    );
    return result.changes > 0;
  }

  async function notifyPendingReplies() {
    const { enabled, url, token, timeoutMs, maxAttempts } = config.replyHook;
    if (!enabled || !url || !token) {
      return { skipped: true, sent: 0, failed: 0 };
    }
    const rows = db.prepare(
      'SELECT * FROM replies WHERE notified = 0 AND notify_attempts < ? ORDER BY id ASC LIMIT 20',
    ).all(maxAttempts);
    let sent = 0;
    let failed = 0;
    for (const row of rows) {
      const item = rowToReplyItem(row);
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Webhook-Token': token,
          },
          body: JSON.stringify(item),
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (res.ok) {
          db.prepare('UPDATE replies SET notified = 1, notify_attempts = notify_attempts + 1 WHERE id = ?')
            .run(row.id);
          sent += 1;
        } else {
          db.prepare('UPDATE replies SET notify_attempts = notify_attempts + 1 WHERE id = ?').run(row.id);
          failed += 1;
          logger.error(`[gateway] 回复 Webhook 失败 HTTP ${res.status} message_id=${row.message_id}`);
          break;
        }
      } catch (err) {
        db.prepare('UPDATE replies SET notify_attempts = notify_attempts + 1 WHERE id = ?').run(row.id);
        failed += 1;
        logger.error(`[gateway] 回复 Webhook 异常 message_id=${row.message_id}: ${err && err.message ? err.message : err}`);
        break;
      }
    }
    return { skipped: false, sent, failed };
  }

  /* ------------------------------------------------------------------ */
  /* IMAP 收信轮询                                                       */
  /* ------------------------------------------------------------------ */

  let imapRunning = false;
  let imapTimer = null;

  function extractReplyHeaders(parsed) {
    const wanted = ['auto-submitted', 'precedence', 'x-autoreply', 'x-autoresponder', 'in-reply-to', 'references'];
    const headers = {};
    if (parsed.headers && typeof parsed.headers.forEach === 'function') {
      for (const key of wanted) {
        if (parsed.headers.has(key)) {
          const val = parsed.headers.get(key);
          headers[key] = Array.isArray(val) ? val.join(', ') : String(val ?? '');
        }
      }
    }
    return headers;
  }

  function htmlToRoughText(html) {
    return String(html || '')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/gi, ' ')
      .replace(/&amp;/gi, '&')
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .replace(/&quot;/gi, '"')
      .replace(/&#39;/gi, "'")
      .replace(/\s+/g, ' ')
      .trim();
  }

  async function pollImapOnce() {
    if (!config.imap.host) return { ok: false, skipped: true, added: 0 };
    if (imapRunning) return { ok: false, skipped: true, added: 0 };
    imapRunning = true;

    const client = new ImapFlow({
      host: config.imap.host,
      port: config.imap.port,
      secure: config.imap.secure,
      auth: config.imap.user ? { user: config.imap.user, pass: config.imap.pass } : undefined,
      logger: false,
      tls: { rejectUnauthorized: config.imap.rejectUnauthorized },
      socketTimeout: config.imap.socketTimeoutMs,
    });

    let added = 0;
    try {
      await client.connect();
      const lock = await client.getMailboxLock(config.imap.mailbox);
      try {
        const mailbox = client.mailbox || {};
        const uidValidity = String(mailbox.uidValidity ?? '');
        const uidNext = Number(mailbox.uidNext || 1);
        const savedValidity = getMeta('imap_uidvalidity');
        let lastUid = Number.parseInt(getMeta('imap_last_uid') || '0', 10) || 0;

        if (!savedValidity || savedValidity !== uidValidity) {
          lastUid = config.imap.initialSync ? 0 : Math.max(0, uidNext - 1);
          setMeta('imap_uidvalidity', uidValidity);
          setMeta('imap_last_uid', String(lastUid));
        }

        const maxUid = uidNext - 1;
        if (maxUid > lastUid) {
          const startUid = lastUid + 1;
          let maxSeen = lastUid;
          for await (const msg of client.fetch(`${startUid}:*`, { uid: true, source: true, internalDate: true }, { uid: true })) {
            if (!msg.uid || msg.uid < startUid) continue;
            const parsed = await simpleParser(msg.source);
            let text = parsed.text || '';
            if (!text && parsed.html) text = htmlToRoughText(parsed.html);
            const messageId = parsed.messageId || `<imap-uid-${msg.uid}@${mailDomain}>`;
            const from = parsed.from && parsed.from.text ? parsed.from.text : '';
            const receivedAt = msg.internalDate instanceof Date
              ? msg.internalDate.toISOString()
              : new Date().toISOString();
            const inserted = insertReply({
              message_id: messageId,
              from,
              subject: parsed.subject || '',
              text,
              headers: extractReplyHeaders(parsed),
              received_at: receivedAt,
            });
            if (inserted) added += 1;
            if (msg.uid > maxSeen) maxSeen = msg.uid;
          }
          setMeta('imap_last_uid', String(maxSeen));
        }
      } finally {
        lock.release();
      }
      try {
        await client.logout();
      } catch {
        // ignore logout error
      }
    } catch (err) {
      try {
        await client.logout();
      } catch {
        // ignore
      }
      imapRunning = false;
      return { ok: false, added: 0, error: String(err && err.message ? err.message : err) };
    }
    imapRunning = false;

    // 清理过期回复记录
    const cutoff = Date.now() - config.retentionDays * 86400 * 1000;
    try {
      db.prepare('DELETE FROM replies WHERE created_at < ?').run(cutoff);
    } catch {
      // ignore cleanup failure
    }

    const notified = await notifyPendingReplies();
    return { ok: true, added, notified };
  }

  function startImapPoller() {
    if (!config.imap.host) {
      logger.warn('[gateway] IMAP_HOST 未配置：/api/mail/replies 将无新回复，非白名单二次确认不可用');
      return () => {};
    }
    if (imapTimer) return () => {};
    const tick = async () => {
      const result = await pollImapOnce();
      if (result.ok && result.added > 0) {
        logger.log(`[gateway] IMAP 收到 ${result.added} 封新邮件`);
      } else if (!result.ok && result.error) {
        logger.error(`[gateway] IMAP 轮询失败: ${result.error}`);
      }
    };
    imapTimer = setInterval(tick, config.imap.pollIntervalMs);
    if (typeof imapTimer.unref === 'function') imapTimer.unref();
    tick();
    return () => {
      if (imapTimer) clearInterval(imapTimer);
      imapTimer = null;
    };
  }

  function getStats() {
    const queue = db.prepare(
      "SELECT status, COUNT(*) AS c FROM outbox GROUP BY status",
    ).all();
    const counts = { queued: 0, sent: 0, failed: 0 };
    for (const row of queue) counts[row.status] = row.c;
    return {
      queue: counts,
      imapConfigured: Boolean(config.imap.host),
      smtpConfigured: Boolean(config.smtp.host),
    };
  }

  return {
    enqueueMail,
    processQueueOnce,
    startWorker,
    listReplies,
    insertReply,
    notifyPendingReplies,
    pollImapOnce,
    startImapPoller,
    getStats,
    close() {
      db.close();
    },
    db,
    config,
  };
}
