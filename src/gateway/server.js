import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadGatewayConfig } from './config.js';
import { createGateway } from './service.js';
import { extractEmailAddress, isValidEmail, safeEqualStr } from '../util.js';

const MAX_BODY = 512 * 1024;

function sendJson(res, status, body) {
  if (res.headersSent) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(payload);
}

function readJson(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size <= limit) chunks.push(chunk);
    });
    req.on('end', () => {
      if (size > limit) {
        const err = new Error('payload too large');
        err.status = 413;
        reject(err);
        return;
      }
      if (size === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        const err = new Error('invalid json');
        err.status = 400;
        reject(err);
      }
    });
    req.on('error', (err) => reject(err));
  });
}

function checkToken(req, token) {
  if (!token) return true;
  const auth = String(req.headers.authorization || '');
  let provided = '';
  if (auth.toLowerCase().startsWith('bearer ')) provided = auth.slice(7).trim();
  if (!provided && req.headers['x-api-key']) provided = String(req.headers['x-api-key']).trim();
  return provided ? safeEqualStr(provided, token) : false;
}

export function createGatewayApp(gateway, config) {
  return http.createServer((req, res) => {
    handle(req, res, gateway, config).catch((err) => {
      if (err && (err.status === 413 || err.status === 400)) {
        sendJson(res, err.status, {
          ok: false,
          error: err.status === 413 ? '请求体过大' : '请求格式错误',
        });
        return;
      }
      console.error('[gateway] 未处理异常:', err);
      sendJson(res, 500, { ok: false, error: '服务器内部错误' });
    });
  });
}

async function handle(req, res, gateway, config) {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

  if (url.pathname === '/health' && req.method === 'GET') {
    sendJson(res, 200, { status: 'ok', ...gateway.getStats() });
    return;
  }

  if (url.pathname === '/api/mail/send' && req.method === 'POST') {
    if (!checkToken(req, config.mailApiToken)) {
      sendJson(res, 401, { ok: false, error: 'unauthorized' });
      return;
    }
    const body = await readJson(req, MAX_BODY);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      sendJson(res, 400, { ok: false, error: 'invalid body' });
      return;
    }

    const toRaw = Array.isArray(body.to) ? body.to : (typeof body.to === 'string' ? [body.to] : []);
    const to = toRaw.map((v) => (typeof v === 'string' ? v.trim() : '')).filter(Boolean);
    if (to.length === 0 || !to.every((addr) => isValidEmail(extractEmailAddress(addr)))) {
      sendJson(res, 400, { ok: false, error: 'invalid to' });
      return;
    }

    const subject = typeof body.subject === 'string' ? body.subject : '';
    const text = typeof body.text === 'string' ? body.text : '';
    const html = typeof body.html === 'string' ? body.html : '';
    if (!text && !html) {
      sendJson(res, 400, { ok: false, error: 'text or html required' });
      return;
    }

    const from = typeof body.from === 'string' && body.from.trim()
      ? body.from.trim()
      : config.smtp.from;
    const replyTo = typeof body.reply_to === 'string' ? body.reply_to.trim() : '';
    const metadata = body.metadata && typeof body.metadata === 'object' ? body.metadata : {};

    const result = gateway.enqueueMail({
      from,
      to,
      reply_to: replyTo,
      subject,
      text,
      html,
      idempotency_key: body.idempotency_key,
      metadata,
    });
    sendJson(res, 202, { ok: true, message_id: result.message_id, duplicate: Boolean(result.duplicate) });
    return;
  }

  if (url.pathname === '/api/mail/replies' && req.method === 'GET') {
    if (!checkToken(req, config.pollToken)) {
      sendJson(res, 401, { ok: false, error: 'unauthorized' });
      return;
    }
    const result = gateway.listReplies({
      since: url.searchParams.get('since') || '',
      limit: url.searchParams.get('limit') || '50',
    });
    sendJson(res, 200, result);
    return;
  }

  sendJson(res, 404, { ok: false, error: 'not found' });
}

function isLoopbackHost(host) {
  return host === '127.0.0.1' || host === '::1' || host === 'localhost';
}

function main() {
  const config = loadGatewayConfig(process.env);
  const gateway = createGateway(config);
  const server = createGatewayApp(gateway, config);
  const stopWorker = gateway.startWorker();
  const stopImap = gateway.startImapPoller();

  if (!isLoopbackHost(config.host)) {
    console.warn(`[gateway] 警告：当前监听 ${config.host}，建议仅监听 127.0.0.1 不暴露公网`);
  }

  server.listen(config.port, config.host, () => {
    console.log(`[gateway] 发信程序已启动：http://${config.host}:${config.port}`);
    if (!config.smtp.host) {
      console.warn('[gateway] 警告：SMTP_HOST 未配置，入队邮件会失败');
    }
  });

  const shutdown = () => {
    stopImap();
    stopWorker();
    server.close(() => {
      try {
        gateway.close();
      } catch {
        // ignore
      }
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) main();
