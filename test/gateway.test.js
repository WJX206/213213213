import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadGatewayConfig } from '../src/gateway/config.js';
import { createGateway } from '../src/gateway/service.js';
import { createGatewayApp } from '../src/gateway/server.js';

const silentLogger = { log() {}, warn() {}, error() {} };

async function startMockSmtp() {
  const messages = [];
  const state = { reject: false };
  const server = net.createServer((socket) => {
    let buffer = '';
    let inData = false;
    let current = '';
    socket.write('220 mock ESMTP\r\n');
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      let idx = buffer.indexOf('\r\n');
      while (idx !== -1) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        idx = buffer.indexOf('\r\n');
        if (inData) {
          if (line === '.') {
            inData = false;
            messages.push(current);
            current = '';
            socket.write(state.reject ? '550 rejected\r\n' : '250 OK queued\r\n');
          } else {
            current += `${line}\r\n`;
          }
          continue;
        }
        const upper = line.toUpperCase();
        if (upper.startsWith('EHLO') || upper.startsWith('HELO')) {
          socket.write('250 mock ESMTP\r\n');
        } else if (upper.startsWith('MAIL FROM') || upper.startsWith('RCPT TO')) {
          socket.write(state.reject ? '550 rejected\r\n' : '250 OK\r\n');
        } else if (upper === 'DATA') {
          if (state.reject) {
            socket.write('550 rejected\r\n');
          } else {
            inData = true;
            current = '';
            socket.write('354 End data with <CR><LF>.<CR><LF>\r\n');
          }
        } else if (upper === 'QUIT') {
          socket.write('221 Bye\r\n');
          socket.end();
        } else {
          socket.write('250 OK\r\n');
        }
      }
    });
    socket.on('error', () => {});
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    messages,
    port: server.address().port,
    setReject(value) {
      state.reject = value;
    },
    close() {
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

async function startMockWebhook() {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    let body = null;
    try {
      body = JSON.parse(raw);
    } catch {
      body = raw;
    }
    requests.push({ headers: req.headers, body });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, matched: true }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    requests,
    url: `http://127.0.0.1:${server.address().port}/api/reply-hook`,
    close() {
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

async function waitFor(check, timeoutMs = 2000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('waitFor timeout');
}

async function setupGateway(t, envOverrides = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lane-gateway-test-'));
  const smtp = await startMockSmtp();
  const hook = await startMockWebhook();
  const env = {
    MAIL_GATEWAY_HOST: '127.0.0.1',
    MAIL_GATEWAY_PORT: '0',
    MAIL_GATEWAY_DB_PATH: path.join(tmpDir, 'gateway.db'),
    MAIL_API_TOKEN: 'send-token',
    MAIL_REPLY_POLL_TOKEN: 'poll-token',
    SMTP_HOST: '127.0.0.1',
    SMTP_PORT: String(smtp.port),
    SMTP_SECURE: 'false',
    SMTP_USER: '',
    SMTP_PASS: '',
    SMTP_TLS_REJECT_UNAUTHORIZED: 'false',
    MAIL_FROM: '阡陌 OJ <noreply@laneoj.xyz>',
    MAIL_REPLY_TO: 'verify@laneoj.xyz',
    MAIL_MAX_ATTEMPTS: '2',
    MAIL_RETRY_BASE_MS: '50',
    MAIL_WORKER_INTERVAL_MS: '50',
    IMAP_HOST: '',
    REPLY_HOOK_ENABLED: 'true',
    REPLY_HOOK_URL: hook.url,
    REPLY_HOOK_TOKEN: 'hook-token',
    ...envOverrides,
  };
  const config = loadGatewayConfig(env);
  const gateway = createGateway(config, { logger: silentLogger });
  const app = createGatewayApp(gateway, config);
  await new Promise((resolve) => app.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.address().port}`;

  t.after(async () => {
    await new Promise((resolve) => app.close(resolve));
    gateway.close();
    await smtp.close();
    await hook.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  async function request(method, pathname, body, headers = {}) {
    const opts = { method, headers: { ...headers } };
    if (body !== undefined) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = typeof body === 'string' ? body : JSON.stringify(body);
    }
    const res = await fetch(base + pathname, opts);
    let json = null;
    try {
      json = await res.json();
    } catch {
      json = null;
    }
    return { status: res.status, body: json };
  }

  return {
    base,
    config,
    gateway,
    smtp,
    hook,
    get(pathname, headers = {}) {
      return request('GET', pathname, undefined, headers);
    },
    post(pathname, body, headers = {}) {
      return request('POST', pathname, body, headers);
    },
  };
}

test('发信接口：入队即返回、后台 SMTP 投递、幂等去重、鉴权生效', async (t) => {
  const ctx = await setupGateway(t);
  const auth = { Authorization: 'Bearer send-token' };
  const payload = {
    from: '阡陌 OJ <noreply@laneoj.xyz>',
    to: ['student@laneoj.xyz'],
    reply_to: 'verify@laneoj.xyz',
    subject: '【阡陌 OJ】邮箱验证码 ABCDEFGH',
    text: '你的验证码是：ABCDEFGH',
    html: '<p>你的验证码是：ABCDEFGH</p>',
    idempotency_key: 'code-1-123',
    metadata: { template: 'code-direct' },
  };

  const noAuth = await ctx.post('/api/mail/send', payload);
  assert.equal(noAuth.status, 401);
  assert.equal(noAuth.body.ok, false);

  const accepted = await ctx.post('/api/mail/send', payload, auth);
  assert.equal(accepted.status, 202);
  assert.equal(accepted.body.ok, true);
  assert.equal(typeof accepted.body.message_id, 'string');

  await waitFor(() => ctx.smtp.messages.length === 1);
  const raw = ctx.smtp.messages[0];
  assert.ok(/To: student@laneoj\.xyz/i.test(raw));
  assert.ok(/Reply-To: verify@laneoj\.xyz/i.test(raw));
  assert.ok(/X-Idempotency-Key: code-1-123/i.test(raw));

  const duplicate = await ctx.post('/api/mail/send', payload, auth);
  assert.equal(duplicate.status, 202);
  assert.equal(duplicate.body.message_id, accepted.body.message_id);
  assert.equal(duplicate.body.duplicate, true);
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(ctx.smtp.messages.length, 1);

  const health = await ctx.get('/health');
  assert.equal(health.status, 200);
  assert.equal(health.body.status, 'ok');
  assert.equal(health.body.queue.sent, 1);
  assert.equal(health.body.smtpConfigured, true);
});

test('发信参数校验：非法邮箱、缺少正文返回 400', async (t) => {
  const ctx = await setupGateway(t);
  const auth = { Authorization: 'Bearer send-token' };

  const badTo = await ctx.post('/api/mail/send', { to: ['not-an-email'], subject: 'x', text: 'x' }, auth);
  assert.equal(badTo.status, 400);

  const noBody = await ctx.post('/api/mail/send', { to: ['a@laneoj.xyz'], subject: 'x' }, auth);
  assert.equal(noBody.status, 400);

  const badJson = await ctx.post('/api/mail/send', '{bad json', auth);
  assert.equal(badJson.status, 400);
});

test('SMTP 失败不阻塞接口，重试达上限后标记 failed', async (t) => {
  const ctx = await setupGateway(t, { MAIL_MAX_ATTEMPTS: '1' });
  ctx.smtp.setReject(true);

  const res = await ctx.post(
    '/api/mail/send',
    { to: ['student@laneoj.xyz'], subject: 's', text: 'body', idempotency_key: 'fail-1' },
    { Authorization: 'Bearer send-token' },
  );
  assert.equal(res.status, 202);
  assert.equal(res.body.ok, true);

  await waitFor(() => {
    const stats = ctx.gateway.getStats();
    return stats.queue.failed === 1;
  });

  const health = await ctx.get('/health');
  assert.equal(health.body.queue.failed, 1);
  assert.equal(health.body.queue.sent, 0);
});

test('收信接口：游标分页、轮询令牌鉴权', async (t) => {
  const ctx = await setupGateway(t);

  const noAuth = await ctx.get('/api/mail/replies');
  assert.equal(noAuth.status, 401);

  const empty = await ctx.get('/api/mail/replies?since=&limit=50', { Authorization: 'Bearer poll-token' });
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.body.items, []);
  assert.equal(empty.body.next_cursor, '');

  const inserted = ctx.gateway.insertReply({
    message_id: '<reply-1@laneoj.xyz>',
    from: 'User <user@laneoj.xyz>',
    subject: 'Re: 安全确认',
    text: 'ABCDEFGH',
    headers: { 'auto-submitted': 'auto-replied' },
    received_at: '2026-12-30T07:00:00Z',
  });
  assert.equal(inserted, true);
  const duplicate = ctx.gateway.insertReply({
    message_id: '<reply-1@laneoj.xyz>',
    from: 'User <user@laneoj.xyz>',
    subject: 'Re: 安全确认',
    text: 'ABCDEFGH',
    headers: {},
    received_at: '2026-12-30T07:00:00Z',
  });
  assert.equal(duplicate, false);

  const page1 = await ctx.get('/api/mail/replies?since=&limit=50', { Authorization: 'Bearer poll-token' });
  assert.equal(page1.status, 200);
  assert.equal(page1.body.items.length, 1);
  assert.deepEqual(page1.body.items[0], {
    message_id: '<reply-1@laneoj.xyz>',
    from: 'User <user@laneoj.xyz>',
    subject: 'Re: 安全确认',
    text: 'ABCDEFGH',
    headers: { 'auto-submitted': 'auto-replied' },
    received_at: '2026-12-30T07:00:00Z',
  });
  const cursor = page1.body.next_cursor;
  assert.ok(cursor);

  const page2 = await ctx.get(`/api/mail/replies?since=${encodeURIComponent(cursor)}&limit=50`, {
    Authorization: 'Bearer poll-token',
  });
  assert.equal(page2.status, 200);
  assert.deepEqual(page2.body.items, []);
  assert.equal(page2.body.next_cursor, cursor);
});

test('回复 Webhook 推送：携带令牌、单条对象、幂等不重发', async (t) => {
  const ctx = await setupGateway(t);
  ctx.gateway.insertReply({
    message_id: '<reply-2@laneoj.xyz>',
    from: 'user@laneoj.xyz',
    subject: 'Re: 安全确认',
    text: 'H4TW8JCN',
    headers: { 'auto-submitted': '' },
    received_at: '2026-12-30T07:10:00Z',
  });

  const first = await ctx.gateway.notifyPendingReplies();
  assert.equal(first.skipped, false);
  assert.equal(first.sent, 1);
  assert.equal(ctx.hook.requests.length, 1);
  const req = ctx.hook.requests[0];
  assert.equal(req.headers['x-webhook-token'], 'hook-token');
  assert.deepEqual(req.body, {
    message_id: '<reply-2@laneoj.xyz>',
    from: 'user@laneoj.xyz',
    subject: 'Re: 安全确认',
    text: 'H4TW8JCN',
    headers: { 'auto-submitted': '' },
    received_at: '2026-12-30T07:10:00Z',
  });

  const second = await ctx.gateway.notifyPendingReplies();
  assert.equal(second.sent, 0);
  assert.equal(ctx.hook.requests.length, 1);
});

test('Webhook 未配置令牌时跳过推送，仍可用轮询', async (t) => {
  const ctx = await setupGateway(t, { REPLY_HOOK_TOKEN: '' });
  ctx.gateway.insertReply({
    message_id: '<reply-3@laneoj.xyz>',
    from: 'user@laneoj.xyz',
    subject: 'Re',
    text: 'CODE1234',
    headers: {},
    received_at: '2026-12-30T07:20:00Z',
  });
  const result = await ctx.gateway.notifyPendingReplies();
  assert.equal(result.skipped, true);
  assert.equal(ctx.hook.requests.length, 0);

  const replies = await ctx.get('/api/mail/replies', { Authorization: 'Bearer poll-token' });
  assert.equal(replies.body.items.length, 1);
});
