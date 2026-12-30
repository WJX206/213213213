import nodemailer from 'nodemailer';
import { genToken } from './util.js';

export function createMailer(config) {
  const { driver, apiUrl, apiToken, timeoutMs, from, replyTo, smtp } = config.mail;
  let transporter = null;

  function getSmtpTransport() {
    if (!transporter) {
      transporter = nodemailer.createTransport({
        host: smtp.host,
        port: smtp.port,
        secure: smtp.secure,
        auth: smtp.user ? { user: smtp.user, pass: smtp.pass } : undefined,
        tls: { rejectUnauthorized: smtp.rejectUnauthorized },
        connectionTimeout: timeoutMs,
        greetingTimeout: timeoutMs,
        socketTimeout: timeoutMs,
      });
    }
    return transporter;
  }

  async function send({ to, subject, text, html, idempotencyKey, metadata }) {
    if (driver === 'console') {
      console.log(`[mail:console] to=${to} subject=${subject}\n${text}`);
      return { ok: true, messageId: genToken('console-') };
    }

    if (driver === 'smtp') {
      if (!smtp.host) {
        return { ok: false, error: 'SMTP_HOST 未配置' };
      }
      try {
        const info = await getSmtpTransport().sendMail({
          from,
          to,
          replyTo: replyTo || undefined,
          subject,
          text,
          html,
          headers: idempotencyKey ? { 'X-Idempotency-Key': idempotencyKey } : undefined,
        });
        return { ok: true, messageId: info && info.messageId ? info.messageId : null };
      } catch (err) {
        return { ok: false, error: String(err && err.message ? err.message : err) };
      }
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
