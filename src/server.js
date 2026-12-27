import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, loadEnvFile } from './config.js';
import { createService } from './service.js';
import { safeEqualStr } from './util.js';

const MAX_BODY = 32 * 1024;
const MAX_HOOK_BODY = 64 * 1024;

function envelope(code, message) {
  return {
    success: false,
    code,
    message,
    retry_after: 0,
    expire_minutes: 0,
    need_confirm: false,
    confirm_token: '',
  };
}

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

function normalizeIp(ip) {
  return String(ip || '').replace(/^::ffff:/, '');
}

function clientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) return normalizeIp(xff.split(',')[0].trim());
  const real = req.headers['x-real-ip'];
  if (typeof real === 'string' && real.trim()) return normalizeIp(real.trim());
  return normalizeIp(req.socket.remoteAddress || '');
}

function checkApiKey(req, config) {
  if (!config.apiKey) return true;
  const auth = String(req.headers.authorization || '');
  let token = '';
  if (auth.toLowerCase().startsWith('bearer ')) token = auth.slice(7).trim();
  if (!token && req.headers['x-api-key']) token = String(req.headers['x-api-key']).trim();
  return token ? safeEqualStr(token, config.apiKey) : false;
}

function checkHook(req, config, ip) {
  const token = config.reply.hookToken;
  if (!token) return { ok: false, status: 503, message: '回复回调未配置。' };
  const got = String(req.headers['x-webhook-token'] || '');
  if (!got || !safeEqualStr(got, token)) {
    return { ok: false, status: 401, message: '回调令牌错误。' };
  }
  const allow = (config.reply.allowIps || []).map(normalizeIp);
  if (allow.length > 0 && !allow.includes(ip)) {
    return { ok: false, status: 403, message: '来源 IP 不在白名单内。' };
  }
  return { ok: true };
}

export function createApp(service, config) {
  return http.createServer((req, res) => {
    handler(req, res, service, config).catch((err) => {
      if (err && (err.status === 413 || err.status === 400)) {
        sendJson(res, err.status, envelope(err.status, err.status === 413 ? '请求体过大。' : '请求格式错误。'));
        return;
      }
      console.error('[server] 未处理异常:', err);
      sendJson(res, 500, envelope(500, '服务器内部错误，请稍后再试。'));
    });
  });
}

async function handler(req, res, service, config) {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const ip = clientIp(req);

  if (url.pathname === '/health' && req.method === 'GET') {
    sendJson(res, 200, { status: 'ok' });
    return;
  }

  if (url.pathname === '/api/send-code' && req.method === 'POST') {
    if (!checkApiKey(req, config)) {
      sendJson(res, 401, envelope(401, '未授权的请求。'));
      return;
    }
    const body = await readJson(req, MAX_BODY);
    const result = await service.sendCode({ email: body && body.email, ip });
    sendJson(res, result.status, result.body);
    return;
  }

  if (url.pathname === '/api/verify-code' && req.method === 'POST') {
    if (!checkApiKey(req, config)) {
      sendJson(res, 401, envelope(401, '未授权的请求。'));
      return;
    }
    const body = await readJson(req, MAX_BODY);
    const result = await service.verifyCode({ email: body && body.email, code: body && body.code, ip });
    sendJson(res, result.status, result.body);
    return;
  }

  if (url.pathname === '/api/reply-hook' && req.method === 'POST') {
    const auth = checkHook(req, config, ip);
    if (!auth.ok) {
      sendJson(res, auth.status, { ok: false, message: auth.message });
      return;
    }
    const body = await readJson(req, MAX_HOOK_BODY);
    const result = await service.handleReply(body, { ip, source: 'webhook' });
    const out = { ok: true, matched: Boolean(result.matched) };
    if (result.duplicate) out.duplicate = true;
    if (result.ignored) out.ignored = true;
    if (result.mail_sent !== undefined) out.mail_sent = Boolean(result.mail_sent);
    sendJson(res, 200, out);
    return;
  }

  if (url.pathname === '/api/status' && req.method === 'GET') {
    if (!checkApiKey(req, config)) {
      sendJson(res, 401, envelope(401, '未授权的请求。'));
      return;
    }
    const result = service.getStatus(url.searchParams.get('email') || '');
    sendJson(res, result.status, result.body);
    return;
  }

  sendJson(res, 404, envelope(404, '接口不存在。'));
}

export function startPoller(service, config, logger = console) {
  const { mode, pollUrl, pollIntervalMs } = config.reply;
  if (!['poll', 'both'].includes(mode) || !pollUrl) {
    return () => {};
  }
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const result = await service.pollReplies();
      if (result.ok && result.processed > 0) {
        logger.log(`[poller] 拉取回复 ${result.processed} 条，匹配 ${result.matched} 条`);
      } else if (!result.ok) {
        logger.error(`[poller] 轮询失败: ${result.error}`);
      }
    } catch (err) {
      logger.error('[poller] 异常:', err && err.message ? err.message : err);
    } finally {
      running = false;
    }
  };
  const timer = setInterval(tick, pollIntervalMs);
  if (typeof timer.unref === 'function') timer.unref();
  tick();
  return () => clearInterval(timer);
}

function main() {
  loadEnvFile();
  const config = loadConfig(process.env);
  const service = createService(config);
  const server = createApp(service, config);
  const stopPoller = startPoller(service, config);

  server.listen(config.port, () => {
    console.log(`[server] lane-email-verify 已启动：http://127.0.0.1:${config.port}`);
  });

  const shutdown = () => {
    stopPoller();
    server.close(() => {
      try {
        service.close();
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
