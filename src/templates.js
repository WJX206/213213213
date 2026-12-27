import fs from 'node:fs';
import path from 'node:path';
import { escapeHtml } from './util.js';

const TEMPLATE_FILES = {
  'code-direct': 'code-direct.html',
  'confirm-reply': 'confirm-reply.html',
  'code-confirmed': 'code-confirmed.html',
};

export function loadTemplates(templatesDir) {
  const map = {};
  for (const [name, file] of Object.entries(TEMPLATE_FILES)) {
    const full = path.join(templatesDir, file);
    map[name] = fs.readFileSync(full, 'utf8');
  }
  return map;
}

function renderTemplate(html, vars) {
  return html.replace(/\{\{([A-Z_]+)\}\}/g, (match, key) => {
    return Object.prototype.hasOwnProperty.call(vars, key) ? String(vars[key]) : match;
  });
}

function commonVars(config) {
  return {
    LOGO_URL: escapeHtml(config.logoUrl),
    SITE_URL: escapeHtml(config.siteUrl),
    YEAR: String(new Date().getFullYear()),
  };
}

export function buildMail(templateName, data, config, templates) {
  const expireMinutes = Math.max(1, Math.ceil(config.codeTtlSeconds / 60));
  const challengeExpireMinutes = Math.max(1, Math.ceil(config.challengeTtlSeconds / 60));
  const email = String(data.email || '');
  const code = String(data.code || '');
  const challengeCode = String(data.challengeCode || '');

  const vars = {
    ...commonVars(config),
    EMAIL: escapeHtml(email),
    CODE: code,
    EXPIRE_MINUTES: expireMinutes,
    CHALLENGE_CODE: challengeCode,
    CHALLENGE_EXPIRE_MINUTES: challengeExpireMinutes,
    REPLY_TO: escapeHtml(config.mail.replyTo),
  };

  let subject = '';
  let text = '';

  if (templateName === 'code-direct') {
    subject = `【阡陌 OJ】邮箱验证码 ${code}`;
    text = [
      '阡陌 OJ 邮箱验证',
      '',
      `你好，你正在验证邮箱 ${email}。`,
      `你的 8 位验证码是：${code}`,
      '',
      `${expireMinutes} 分钟内有效，仅可使用一次。请勿转发或告诉他人。`,
      '如果不是你本人操作，忽略本邮件即可，你的账号不会受到任何影响。',
      '',
      config.siteUrl,
    ].join('\n');
  } else if (templateName === 'confirm-reply') {
    subject = `【阡陌 OJ】请回复本邮件完成邮箱安全确认（${challengeCode}）`;
    text = [
      '阡陌 OJ 邮箱安全确认',
      '',
      `你好，你正在把邮箱 ${email} 用于阡陌 OJ，需要先确认这确实是你本人的邮箱。`,
      '',
      '请直接回复本邮件，正文填写以下 8 位确认码：',
      challengeCode,
      '',
      `确认码 ${challengeExpireMinutes} 分钟内有效。`,
      `1. 点击「回复」，收件人保持为 ${config.mail.replyTo}`,
      '2. 正文只填写上面的确认码后发送，保持邮件主题不变',
      '3. 系统确认你的回复后会自动发送正式验证码；若未收到，回到页面再次点击「获取验证码」',
      '',
      '此确认码只用于确认邮箱可以正常收发，不能用于注册或登录验证。',
      '如果这不是你本人的操作，忽略本邮件即可。',
      '',
      config.siteUrl,
    ].join('\n');
  } else if (templateName === 'code-confirmed') {
    subject = `【阡陌 OJ】安全确认已通过 · 邮箱验证码 ${code}`;
    text = [
      '阡陌 OJ 邮箱验证',
      '',
      `已收到来自 ${email} 的回复，邮箱安全确认完成。`,
      '请在阡陌 OJ 的验证页面中输入以下 8 位验证码：',
      code,
      '',
      `${expireMinutes} 分钟内有效，仅可使用一次。请勿转发或告诉他人。`,
      '如果不是你本人操作，忽略本邮件即可，你的账号不会受到任何影响。',
      '',
      config.siteUrl,
    ].join('\n');
  } else {
    throw new Error(`未知邮件模板：${templateName}`);
  }

  const tpl = templates[templateName];
  if (!tpl) throw new Error(`模板未加载：${templateName}`);
  const html = renderTemplate(tpl, vars);

  return { subject, text, html };
}
