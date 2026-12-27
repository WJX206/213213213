import { genToken } from './util.js';

export function createMailer(config) {
  const { driver, apiUrl, apiToken, timeoutMs, from, replyTo } = config.mail;

  async function send({ to, subject, text, html, idempotencyKey, metadata }) {
    if (driver === 'console') {
      console.log(`[mail:console] to=${to} subject=${subject}\n${text}`);
      return { ok: true, messageId: genToken('console-') };
    }

    if (driver !== 'http') {
      return { ok: false, error: `不支持的 MAIL_DRIVER：${driver}` };
    }
    if (!apiUrl) {
      return { ok: false, error: 'MAIL_API_URL 未配置' };
    }

    const headers = { 'Content-Type': 'application/json' };
    if (apiToken) headers.Authorization = `Bearer ${apiToken}`;

    const payload = {
      from,
      to: [to],
      reply_to: replyTo,
      subject,
      text,
      html,
      idempotency_key: idempotencyKey,
      metadata: metadata || undefined,
    };

    try {
      const res = await fetch(apiUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
      });
      let body = null;
      try {
        body = await res.json();
      } catch {
        // 邮件程序可能返回非 JSON 响应，忽略解析错误
      }
      if (!res.ok) {
        const detail = body && typeof body === 'object' && body.message ? `: ${body.message}` : '';
        return { ok: false, error: `HTTP ${res.status}${detail}` };
      }
      const messageId = body && typeof body === 'object'
        ? (body.message_id || body.id || null)
        : null;
      return { ok: true, messageId };
    } catch (err) {
      const message = err && err.name === 'TimeoutError'
        ? '请求本机邮件程序超时'
        : String(err && err.message ? err.message : err);
      return { ok: false, error: message };
    }
  }

  return { send };
}
