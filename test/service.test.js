import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config.js';
import { createService } from '../src/service.js';
import { createApp } from '../src/server.js';

const silentLogger = { log() {}, warn() {}, error() {} };

async function startMockMail() {
  const sent = [];
  let fail = false;
  let counter = 0;
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    let body = {};
    try {
      body = JSON.parse(raw);
    } catch {
      body = raw;
    }
    sent.push({ headers: req.headers, body });
    if (fail) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: 'mock failure' }));
      return;
    }
    counter += 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, message_id: `mock-${counter}` }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  return {
    sent,
    url: `http://127.0.0.1:${port}/api/mail/send`,
    setFail(value) {
      fail = value;
    },
    close() {
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

async function setup(t, envOverrides = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lane-verify-test-'));
  const mockMail = await startMockMail();
  const env = {
    NODE_ENV: 'test',
    PORT: '0',
    DB_PATH: path.join(tmpDir, 'verify.db'),
    SITE_URL: 'https://laneoj.xyz',
    LOGO_URL: 'https://laneoj.xyz/assets/img/email-logo.png',
    CODE_SECRET: 'test-secret-0123456789abcdef0123456789abcdef',
    API_KEY: '',
    EMAIL_DOMAIN_WHITELIST: 'laneoj.xyz',
    CODE_TTL_SECONDS: '600',
    CHALLENGE_TTL_SECONDS: '1800',
    CONFIRM_WINDOW_SECONDS: '1800',
    RESEND_COOLDOWN_SECONDS: '60',
    MAX_VERIFY_ATTEMPTS: '5',
    RATE_LIMIT_EMAIL_PER_DAY: '10',
    RATE_LIMIT_IP_PER_HOUR: '30',
    RATE_LIMIT_IP_PER_DAY: '100',
    RATE_LIMIT_VERIFY_FAILS_PER_10MIN: '5',
    MAIL_DRIVER: 'http',
    MAIL_API_URL: mockMail.url,
    MAIL_API_TOKEN: 'mail-token',
    MAIL_API_TIMEOUT_MS: '2000',
    MAIL_FROM: '阡陌 OJ <noreply@laneoj.xyz>',
    MAIL_REPLY_TO: 'verify@laneoj.xyz',
    MAIL_REPLY_MODE: 'webhook',
    REPLY_HOOK_TOKEN: 'hook-secret',
    REPLY_HOOK_ALLOW_IPS: '127.0.0.1',
    MAIL_REPLY_POLL_URL: '',
    MAIL_REPLY_POLL_TOKEN: '',
    MAIL_REPLY_POLL_INTERVAL_MS: '10000',
    ...envOverrides,
  };
  const config = loadConfig(env);
  const service = createService(config, { logger: silentLogger });
  const app = createApp(service, config);
  await new Promise((resolve) => app.listen(0, '127.0.0.1', resolve));
  const port = app.address().port;
  const base = `http://127.0.0.1:${port}`;

  t.after(async () => {
    await new Promise((resolve) => app.close(resolve));
    service.close();
    await mockMail.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  async function request(method, pathname, body, headers = {}) {
    const opts = { method, headers: { ...headers } };
    if (body !== undefined) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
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
    service,
    mockMail,
    get(pathname, headers = {}) {
      return request('GET', pathname, undefined, headers);
    },
    post(pathname, body, headers = {}) {
      return request('POST', pathname, body, headers);
    },
    hook(payload, token = 'hook-secret') {
      return request('POST', '/api/reply-hook', payload, { 'X-Webhook-Token': token });
    },
  };
}

function extractCode(mail) {
  const text = String(mail.body.text || '');
  const found = text.match(/[A-Z0-9]{8}/g) || [];
  const code = found.find((item) => /^[A-Z0-9]{8}$/.test(item));
  if (!code) throw new Error(`未能从邮件正文提取验证码: ${text}`);
  return code;
}

function assertEnvelope(body) {
  assert.equal(typeof body.success, 'boolean');
  assert.equal(typeof body.code, 'number');
  assert.equal(typeof body.message, 'string');
  assert.equal(typeof body.retry_after, 'number');
  assert.equal(typeof body.expire_minutes, 'number');
  assert.equal(typeof body.need_confirm, 'boolean');
  assert.equal(typeof body.confirm_token, 'string');
}

test('health 与白名单直发：发信 → 错码 → 正确码 → 复用失败', async (t) => {
  const ctx = await setup(t);
  const health = await ctx.get('/health');
  assert.equal(health.status, 200);
  assert.deepEqual(health.body, { status: 'ok' });

  const email = 'student@laneoj.xyz';
  const send = await ctx.post('/api/send-code', { email });
  assert.equal(send.status, 200);
  assertEnvelope(send.body);
  assert.equal(send.body.success, true);
  assert.equal(send.body.need_confirm, false);
  assert.equal(send.body.expire_minutes, 10);
  assert.ok(send.body.retry_after > 0);
  assert.equal(ctx.mockMail.sent.length, 1);

  const mail = ctx.mockMail.sent[0];
  assert.deepEqual(mail.body.to, [email]);
  assert.equal(mail.body.reply_to, 'verify@laneoj.xyz');
  assert.ok(mail.body.html.includes('laneoj.xyz'));
  assert.ok(!/Landon\.xyz|laneoj\.xo\.je|example\.com/i.test(mail.body.html));
  assert.equal(mail.headers.authorization, 'Bearer mail-token');

  const code = extractCode(mail);
  const wrongCode = code === 'AAAAAAAA' ? 'BBBBBBBB' : 'AAAAAAAA';

  const bad = await ctx.post('/api/verify-code', { email, code: wrongCode });
  assert.equal(bad.status, 400);
  assertEnvelope(bad.body);
  assert.equal(bad.body.success, false);

  const good = await ctx.post('/api/verify-code', { email, code });
  assert.equal(good.status, 200);
  assert.equal(good.body.success, true);
  assert.equal(good.body.message, '邮箱验证成功。');

  const reused = await ctx.post('/api/verify-code', { email, code });
  assert.equal(reused.status, 400);
  assert.equal(reused.body.success, false);

  const status = await ctx.get(`/api/status?email=${encodeURIComponent(email)}`);
  assert.equal(status.status, 200);
  assert.equal(status.body.whitelisted, true);
  assert.equal(status.body.verified, true);
  assert.equal(status.body.has_active_code, false);
});

test('冷却期间重复发送不重发；验证成功后冷却内重发返回 429', async (t) => {
  const ctx = await setup(t);
  const email = 'student@laneoj.xyz';

  const first = await ctx.post('/api/send-code', { email });
  assert.equal(first.status, 200);
  const second = await ctx.post('/api/send-code', { email });
  assert.equal(second.status, 200);
  assert.equal(second.body.success, true);
  assert.ok(second.body.retry_after > 0);
  assert.equal(ctx.mockMail.sent.length, 1);

  const code = extractCode(ctx.mockMail.sent[0]);
  const ok = await ctx.post('/api/verify-code', { email, code });
  assert.equal(ok.status, 200);

  const third = await ctx.post('/api/send-code', { email });
  assert.equal(third.status, 429);
  assert.equal(third.body.success, false);
  assert.ok(third.body.retry_after > 0);
  assert.equal(ctx.mockMail.sent.length, 1);
});

test('非白名单：安全确认邮件 → 回调匹配 → 自动下发验证码 → 校验成功', async (t) => {
  const ctx = await setup(t);
  // 白名单为精确匹配 laneoj.xyz，子域 mail.laneoj.xyz 视为非白名单
  const email = 'user@mail.laneoj.xyz';

  const first = await ctx.post('/api/send-code', { email });
  assert.equal(first.status, 403);
  assertEnvelope(first.body);
  assert.equal(first.body.success, false);
  assert.equal(first.body.need_confirm, true);
  assert.ok(first.body.confirm_token.startsWith('ch_'));
  assert.equal(ctx.mockMail.sent.length, 1);

  const confirmMail = ctx.mockMail.sent[0];
  assert.ok(confirmMail.body.subject.includes('请回复本邮件'));
  const challengeCode = extractCode(confirmMail);

  // 挑战确认码不能直接用于 verify-code
  const challengeVerify = await ctx.post('/api/verify-code', { email, code: challengeCode });
  assert.equal(challengeVerify.status, 400);
  assert.equal(ctx.mockMail.sent.length, 1);

  // 错误回调令牌
  const unauthorized = await ctx.hook(
    { message_id: 'r-unauth', from: email, text: challengeCode },
    'wrong-token',
  );
  assert.equal(unauthorized.status, 401);

  // 正确回复回调 → 自动发送正式验证码
  const hookResult = await ctx.hook({
    message_id: 'r-1',
    from: `User <${email}>`,
    subject: 'Re: 安全确认',
    text: challengeCode,
  });
  assert.equal(hookResult.status, 200);
  assert.equal(hookResult.body.ok, true);
  assert.equal(hookResult.body.matched, true);
  assert.equal(hookResult.body.mail_sent, true);
  assert.equal(ctx.mockMail.sent.length, 2);

  const finalMail = ctx.mockMail.sent[1];
  assert.ok(finalMail.body.subject.includes('安全确认已通过'));
  const finalCode = extractCode(finalMail);

  // 重复回调幂等：不再发信
  const duplicate = await ctx.hook({
    message_id: 'r-1',
    from: email,
    text: challengeCode,
  });
  assert.equal(duplicate.status, 200);
  assert.equal(duplicate.body.duplicate, true);
  assert.equal(ctx.mockMail.sent.length, 2);

  // 确认后再次点击获取验证码：冷却内返回成功且不重发
  const reclick = await ctx.post('/api/send-code', { email });
  assert.equal(reclick.status, 200);
  assert.equal(reclick.body.success, true);
  assert.ok(reclick.body.retry_after > 0);
  assert.equal(ctx.mockMail.sent.length, 2);

  const verified = await ctx.post('/api/verify-code', { email, code: finalCode });
  assert.equal(verified.status, 200);
  assert.equal(verified.body.success, true);

  const status = await ctx.get(`/api/status?email=${encodeURIComponent(email)}`);
  assert.equal(status.body.whitelisted, false);
  assert.equal(status.body.verified, true);
  assert.equal(status.body.challenge_status, 'consumed');
});

test('回复解析：忽略引用区、自动回复与错误确认码', async (t) => {
  const ctx = await setup(t);
  const email = 'user@mail.laneoj.xyz';

  const first = await ctx.post('/api/send-code', { email });
  assert.equal(first.status, 403);
  const challengeCode = extractCode(ctx.mockMail.sent[0]);

  // 引用区里出现确认码，但用户正文只说 thanks → 不匹配
  const quoted = await ctx.hook({
    message_id: 'r-quoted',
    from: email,
    text: `thanks\n\n> 原始邮件\n> 确认码 ${challengeCode}`,
  });
  assert.equal(quoted.status, 200);
  assert.equal(quoted.body.matched, false);

  // 自动回复头 → 忽略
  const auto = await ctx.hook({
    message_id: 'r-auto',
    from: email,
    text: challengeCode,
    headers: { 'auto-submitted': 'auto-replied' },
  });
  assert.equal(auto.status, 200);
  assert.equal(auto.body.matched, false);
  assert.equal(auto.body.ignored, true);

  // 正文带说明文字里的确认码 → 匹配
  const realReply = await ctx.hook({
    message_id: 'r-real',
    from: email,
    text: `确认码是 ${challengeCode}`,
  });
  assert.equal(realReply.status, 200);
  assert.equal(realReply.body.matched, true);
  assert.equal(ctx.mockMail.sent.length, 2);
});

test('发信失败返回 502 并回滚，恢复后可重新发送', async (t) => {
  const ctx = await setup(t);
  const email = 'student@laneoj.xyz';

  ctx.mockMail.setFail(true);
  const failed = await ctx.post('/api/send-code', { email });
  assert.equal(failed.status, 502);
  assert.equal(failed.body.success, false);
  assert.equal(failed.body.code, 502);

  const statusAfterFail = await ctx.get(`/api/status?email=${encodeURIComponent(email)}`);
  assert.equal(statusAfterFail.body.has_active_code, false);

  ctx.mockMail.setFail(false);
  const ok = await ctx.post('/api/send-code', { email });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.success, true);
  assert.equal(ctx.mockMail.sent.length, 2);

  const code = extractCode(ctx.mockMail.sent[1]);
  const verified = await ctx.post('/api/verify-code', { email, code });
  assert.equal(verified.status, 200);
});

test('验证码连续错误达到上限后作废', async (t) => {
  const ctx = await setup(t, {
    MAX_VERIFY_ATTEMPTS: '3',
    RATE_LIMIT_VERIFY_FAILS_PER_10MIN: '100',
  });
  const email = 'student@laneoj.xyz';

  const send = await ctx.post('/api/send-code', { email });
  assert.equal(send.status, 200);
  const code = extractCode(ctx.mockMail.sent[0]);
  const wrong = code === 'AAAAAAAA' ? 'BBBBBBBB' : 'AAAAAAAA';

  for (let i = 0; i < 3; i += 1) {
    const res = await ctx.post('/api/verify-code', { email, code: wrong });
    assert.equal(res.status, 400);
  }
  const locked = await ctx.post('/api/verify-code', { email, code });
  assert.equal(locked.status, 400);
  assert.equal(locked.body.success, false);
});

test('API_KEY 鉴权生效', async (t) => {
  const ctx = await setup(t, { API_KEY: 'secret-key' });
  const email = 'student@laneoj.xyz';

  const noAuth = await ctx.post('/api/send-code', { email });
  assert.equal(noAuth.status, 401);
  assertEnvelope(noAuth.body);
  assert.equal(noAuth.body.success, false);

  const wrongAuth = await ctx.post('/api/send-code', { email }, { Authorization: 'Bearer nope' });
  assert.equal(wrongAuth.status, 401);

  const okBearer = await ctx.post('/api/send-code', { email }, { Authorization: 'Bearer secret-key' });
  assert.equal(okBearer.status, 200);

  const okHeader = await ctx.post('/api/send-code', { email }, { 'X-API-Key': 'secret-key' });
  assert.equal(okHeader.status, 200);
  assert.equal(okHeader.body.success, true);

  const statusNoAuth = await ctx.get(`/api/status?email=${encodeURIComponent(email)}`);
  assert.equal(statusNoAuth.status, 401);

  const statusAuth = await ctx.get(`/api/status?email=${encodeURIComponent(email)}`, {
    Authorization: 'Bearer secret-key',
  });
  assert.equal(statusAuth.status, 200);
});

test('回复轮询模式：拉取新回复并推进游标', async (t) => {
  const replies = [];
  let pollCalls = 0;
  let capturedAuth = '';
  const pollServer = http.createServer((req, res) => {
    pollCalls += 1;
    capturedAuth = String(req.headers.authorization || '');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ items: replies.splice(0, replies.length), next_cursor: `cursor-${pollCalls}` }));
  });
  await new Promise((resolve) => pollServer.listen(0, '127.0.0.1', resolve));
  const pollUrl = `http://127.0.0.1:${pollServer.address().port}/api/mail/replies`;
  t.after(() => new Promise((resolve) => pollServer.close(resolve)));

  const ctx = await setup(t, {
    MAIL_REPLY_MODE: 'poll',
    MAIL_REPLY_POLL_URL: pollUrl,
    MAIL_REPLY_POLL_TOKEN: 'poll-token',
  });
  const email = 'user@mail.laneoj.xyz';

  const first = await ctx.post('/api/send-code', { email });
  assert.equal(first.status, 403);
  const challengeCode = extractCode(ctx.mockMail.sent[0]);

  replies.push({
    message_id: 'poll-r1',
    from: `User <${email}>`,
    text: challengeCode,
  });
  const result = await ctx.service.pollReplies();
  assert.equal(result.ok, true);
  assert.equal(result.processed, 1);
  assert.equal(result.matched, 1);
  assert.equal(capturedAuth, 'Bearer poll-token');
  assert.equal(ctx.mockMail.sent.length, 2);

  // 游标已推进
  const cursor = ctx.service.db.prepare("SELECT value FROM meta WHERE key = 'reply_cursor'").get();
  assert.equal(cursor.value, 'cursor-1');

  const finalCode = extractCode(ctx.mockMail.sent[1]);
  const verified = await ctx.post('/api/verify-code', { email, code: finalCode });
  assert.equal(verified.status, 200);
});

test('挑战过期后回复不再匹配', async (t) => {
  const ctx = await setup(t);
  const email = 'user@mail.laneoj.xyz';
  const first = await ctx.post('/api/send-code', { email });
  assert.equal(first.status, 403);
  const challengeCode = extractCode(ctx.mockMail.sent[0]);

  ctx.service.db.prepare('UPDATE email_challenges SET expires_at = expires_at - 3600 WHERE email = ?').run(email);
  const reply = await ctx.hook({
    message_id: 'r-expired',
    from: email,
    text: challengeCode,
  });
  assert.equal(reply.status, 200);
  assert.equal(reply.body.matched, false);
  assert.equal(ctx.mockMail.sent.length, 1);
});

async function startMockSmtp() {
  const messages = [];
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
            socket.write('250 OK queued\r\n');
          } else {
            current += `${line}\r\n`;
          }
          continue;
        }
        const upper = line.toUpperCase();
        if (upper.startsWith('EHLO') || upper.startsWith('HELO')) {
          socket.write('250 mock ESMTP\r\n');
        } else if (upper === 'DATA') {
          inData = true;
          current = '';
          socket.write('354 End data with <CR><LF>.<CR><LF>\r\n');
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
    close() {
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

function decodeTransfer(part, body) {
  if (/Content-Transfer-Encoding:\s*base64/i.test(part)) {
    return Buffer.from(body.replace(/\s+/g, ''), 'base64').toString('utf8');
  }
  return body
    .replace(/=\r?\n/g, '')
    .replace(/=([0-9A-Fa-f]{2})/g, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16)));
}

function extractCodeFromRawSmtp(raw) {
  const parts = raw.split(/\r?\n--[^\r\n]+/);
  for (const part of parts) {
    if (!/text\/plain/i.test(part)) continue;
    const sep = part.indexOf('\r\n\r\n');
    const body = sep >= 0 ? part.slice(sep + 4) : part;
    const text = decodeTransfer(part, body);
    const m = text.match(/\b([A-Z0-9]{8})\b/);
    if (m) return m[1];
  }
  throw new Error('未能从 SMTP 邮件中提取验证码');
}

test('SMTP 直发模式：通过 SMTP 发送验证码邮件并可完成校验', async (t) => {
  const smtp = await startMockSmtp();
  t.after(() => smtp.close());

  const ctx = await setup(t, {
    MAIL_DRIVER: 'smtp',
    SMTP_HOST: '127.0.0.1',
    SMTP_PORT: String(smtp.port),
    SMTP_SECURE: 'false',
    SMTP_USER: '',
    SMTP_PASS: '',
    SMTP_TLS_REJECT_UNAUTHORIZED: 'false',
  });
  const email = 'student@laneoj.xyz';

  const send = await ctx.post('/api/send-code', { email });
  assert.equal(send.status, 200);
  assert.equal(send.body.success, true);
  assert.equal(smtp.messages.length, 1);

  const raw = smtp.messages[0];
  assert.ok(/To:.*student@laneoj\.xyz/i.test(raw));
  const code = extractCodeFromRawSmtp(raw);

  const verified = await ctx.post('/api/verify-code', { email, code });
  assert.equal(verified.status, 200);
  assert.equal(verified.body.success, true);
});

test('SMTP 未配置主机时返回 502 并回滚', async (t) => {
  const ctx = await setup(t, {
    MAIL_DRIVER: 'smtp',
    SMTP_HOST: '',
  });
  const email = 'student@laneoj.xyz';
  const send = await ctx.post('/api/send-code', { email });
  assert.equal(send.status, 502);
  assert.equal(send.body.success, false);

  const status = await ctx.get(`/api/status?email=${encodeURIComponent(email)}`);
  assert.equal(status.body.has_active_code, false);
});
