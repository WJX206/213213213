# 阡陌 OJ 邮箱验证服务 · 接口架构与邮件样式设计

> 适用仓库：`WJX206/213213213`（阡陌Lane 验证码 API）
> 对接方：`WJX206/laneoj`（阡陌 OJ，线上站点 <https://laneoj.xyz>）
> 邮件样式预览：[email-templates/preview-laneoj.html](email-templates/preview-laneoj.html)

---

## 1. 背景与目标

阡陌 OJ（`WJX206/laneoj`，PHP 8.4）原有站点环境不支持 `PHP mail()`，也没有 SMTP，因此邮箱验证码统一委托给外部验证码服务，现部署在你自己的服务器 `laneoj.xyz` 上。LaneOJ 侧已有客户端 `app/Core/MailCode.php`，调用契约固定为：

| 已有调用 | 用途 |
| --- | --- |
| `POST /api/send-code` `{email}` | 发送验证码（注册、登录后邮箱验证、忘记密码共用） |
| `POST /api/verify-code` `{email, code}` | 校验 8 位字母数字验证码 |
| `GET /health` | 后台「检测连通性」探测 |

已有响应契约（`MailCode::request()` 已按此解析）：

```json
{
  "success": true,
  "code": 0,
  "message": "验证码已发送，请查收邮箱。",
  "retry_after": 60,
  "expire_minutes": 10,
  "need_confirm": false,
  "confirm_token": ""
}
```

本仓库（`213213213`）要实现的 **阡陌Lane 验证码 API** 需达成：

1. **与 LaneOJ 现有 `MailCode` 完全兼容**，LaneOJ 仅需配置 `mail_code.api`（可选 `key`），不改代码即可接入。
2. **域名白名单直发**：邮箱后缀为 `laneoj.xyz`（`@laneoj.xyz`）直接发送 8 位验证码邮件。
3. **非白名单二次确认**：先发送「安全确认」邮件，要求用户**真实回复**邮件中的确认码；服务收到回复并匹配后，自动发送新的 8 位正式验证码供用户填写。
4. **发信由本服务直接通过 SMTP 发出**：内置 nodemailer，配置 `SMTP_HOST / SMTP_PORT / SMTP_USER / SMTP_PASS` 即可发信；同时保留 `MAIL_DRIVER=http` 适配器，需要时仍可改回调用本机邮件程序 API。
5. **统一、克制的邮件样式**：贴合阡陌 OJ「纸感米白 + 青墨绿」的视觉体系（`assets/css/style.css`、`assets/img/brand.svg`）。

**不在本服务职责内**：用户账号、密码、验证状态落库。LaneOJ 自己保存 `users.email_verified / email_verified_at`，本服务只负责验证码生命周期与邮件发送。

---

## 2. 总体架构

```
┌─────────────────────────────────────────────┐
│ 阡陌 OJ 站点（WJX206/laneoj / PHP 8.4）       │
│  MailCode::send() / verify() / probe()      │
└──────────────────┬──────────────────────────┘
                   │ HTTPS + JSON
                   │ 可选 Authorization: Bearer <key> / X-API-Key: <key>
                   ▼
┌─────────────────────────────────────────────┐
│ 验证码服务（本仓库，Node.js + SQLite）         │
│  部署在你自己的服务器 laneoj.xyz               │
│  · POST /api/send-code   发码 / 触发安全确认   │
│  · POST /api/verify-code 校验 8 位验证码       │
│  · GET  /health          健康检查              │
│  · POST /api/reply-hook  收信程序回调（内部）   │
│  · 定时轮询收信接口（备选，内部）               │
│  · 发信：SMTP 直发（nodemailer）或 HTTP 适配器  │
│  · 收信：Webhook 回调 / 定时轮询回复接口        │
│  · 限流 / 哈希存储 / 一次性消费 / 审计日志      │
└───────┬──────────────────────────▲──────────┘
        │ SMTP（465 / 587）          │ 回复 Webhook / 轮询结果
        ▼                           │
┌──────────────────────────┐  ┌─────────────────────────────┐
│ SMTP 邮件服务器            │  │ 收信回复来源（可选）           │
│ 发件人 verify@laneoj.xyz │  │ 邮箱程序回调 / 查询接口         │
└────────────┬─────────────┘  └─────────────────────────────┘
             ▼
        用户邮箱收件箱
```

> **部署位置**：验证码服务部署在你自己的服务器 **laneoj.xyz** 上，对外通过该域名的 HTTPS（`https://laneoj.xyz`）提供接口，LaneOJ 的 `config.php` 里 `mail_code.api` 填 `https://laneoj.xyz`。发信由服务直接连接 SMTP 服务器完成；非白名单的回复确认仍需通过 Webhook 或轮询接口接入收信来源（如 `verify@laneoj.xyz` 的收信程序）。

---

## 3. 接口架构

### 3.1 通用约定

- 请求/响应均为 `application/json; charset=utf-8`，请求体上限 32 KB。
- 响应包统一包含下列字段（与 LaneOJ `MailCode` 对齐，缺省值由服务端补齐）：

```json
{
  "success": true,
  "code": 0,
  "message": "可直接展示给用户的中文文案",
  "retry_after": 0,
  "expire_minutes": 0,
  "need_confirm": false,
  "confirm_token": ""
}
```

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `success` | bool | 业务是否成功；LaneOJ 判定条件为 `success === true && HTTP 2xx` |
| `code` | int | 业务码：`0` 成功、`400` 参数/校验失败、`403` 需安全确认、`429` 限流、`500` 内部错误、`502` 发信失败 |
| `message` | string | 面向用户的中文提示，LaneOJ 原样展示 |
| `retry_after` | int | 冷却剩余秒数（限流 / 发送成功后返回，供倒计时） |
| `expire_minutes` | int | 验证码有效分钟数（发送成功后返回，LaneOJ 展示为「N 分钟内有效」） |
| `need_confirm` | bool | 非白名单域名需要先完成回复确认时为 `true`；LaneOJ 会把它当作「非错误」引导用户 |
| `confirm_token` | string | 确认挑战的不透明 ID，当前 LaneOJ 不消费，预留给未来 H5 确认页/轮询 |

- 鉴权：若配置了 `API_KEY`，则 `/api/send-code`、`/api/verify-code` 需携带 `Authorization: Bearer <key>` **或** `X-API-Key: <key>`；`/health` 不鉴权（与现有 `MailCode::probe()` 一致）。
- 时间统一存 Unix 秒；对外不暴露内部主键与验证码明文。

### 3.2 端点总览

| 方法 | 路径 | 调用方 | 是否公开 | 说明 |
| --- | --- | --- | --- | --- |
| GET | `/health` | LaneOJ 后台探测 / 监控 | 公开 | 返回 `{"status":"ok"}` |
| POST | `/api/send-code` | LaneOJ `MailCode::send` | 需 API Key（若启用） | 白名单直发验证码；非白名单先发安全确认邮件 |
| POST | `/api/verify-code` | LaneOJ `MailCode::verify` | 需 API Key（若启用） | 校验 8 位验证码 |
| POST | `/api/reply-hook` | 收信来源（邮箱程序/回调） | 内部令牌 | 收到用户回复时推送，匹配后自动下发正式验证码 |
| GET | `/api/status` | 调试 / 管理（可选） | 需 API Key | 查询某邮箱的白名单状态、挑战状态、是否有活跃验证码（脱敏，不返回验证码） |

### 3.3 `POST /api/send-code`

**请求**

```json
{ "email": "someone@laneoj.xyz" }
```

服务端处理顺序：

1. 规范化邮箱：`trim` → 小写 → 合法性校验（长度 ≤ 254、单 `@`、基础 RFC 语法）。
2. 限流检查（见 §7）。
3. 提取域名（最后一个 `@` 之后），与白名单比对 → `direct` 或 `challenge` 分支。
4. 生成验证码 / 挑战码，写入哈希。
5. 调用发信适配器发送邮件（默认 SMTP 直发）；失败则回滚并返回 `502`。
6. 返回如下响应。

**A. 白名单直发（`direct`）**

HTTP `200`

```json
{
  "success": true,
  "code": 0,
  "message": "验证码已发送，请查收邮箱。",
  "retry_after": 60,
  "expire_minutes": 10,
  "need_confirm": false,
  "confirm_token": ""
}
```

行为：使该邮箱旧的未消费验证码全部失效 → 生成 8 位验证码 → 发送「直发验证码邮件」→ 记录 60s 冷却。

**B. 非白名单，尚未完成回复确认（`challenge`，首次）**

HTTP `403`

```json
{
  "success": false,
  "code": 403,
  "message": "该邮箱不在直接放行名单内，已发送安全确认邮件，请查收并直接回复邮件中的确认码。",
  "retry_after": 60,
  "expire_minutes": 0,
  "need_confirm": true,
  "confirm_token": "ch_9f2c1a7e4b"
}
```

行为：生成挑战码 → 发送「安全确认邮件」（`Reply-To: verify@laneoj.xyz`，正文含 8 位确认码）→ 记录 60s 确认邮件冷却。

> LaneOJ 前端 `assets/js/email-code.js` 收到 `need_confirm` 后会拼接提示「完成回复后请再次点击『获取验证码』。」并把按钮恢复可点，因此这里的 `message` 文案**不要重复**这句引导。

**C. 非白名单，已发送挑战码但仍未确认（重复请求）**

- 距离上次确认邮件 < 60s：HTTP `403`，`need_confirm: true`，`message: "确认邮件已发送，请查收并回复邮件中的确认码。"`，`retry_after` 为剩余秒数，**不重复发信**。
- 超过 60s 且挑战仍有效：重发确认邮件（生成新的挑战码，旧挑战码作废），返回同上。
- 挑战已过期：按首次处理。

**D. 非白名单，已完成回复确认**

收到有效回复时服务已经**自动发送**了正式验证码（§3.5）。此时用户再次点击「获取验证码」：

- 若该邮箱存在活跃的正式验证码且仍在 60s 冷却内：HTTP `200`，`success: true`，`message: "验证码已发送，请查收邮箱。"`，`retry_after` 为剩余秒数，不重发。
- 若冷却已过：重新生成并发送新的正式验证码，返回 HTTP `200`，`retry_after: 60`。
- 若确认窗口（默认 30 分钟）已过期：重新进入 `challenge` 流程，发确认邮件，返回 HTTP `403`。

**E. 邮箱格式错误 / 缺少参数**

HTTP `400`，`success: false`，`code: 400`，`message: "请填写正确的邮箱地址。"`

**F. 限流**

HTTP `429`，`success: false`，`code: 429`，`retry_after: <剩余秒>`，`message: "验证码发送过于频繁，请 N 秒后再试。"`

**G. 发信失败**

HTTP `502`，`success: false`，`code: 502`，`message: "邮件发送失败，请稍后重试。"`
不占用冷却、不留下已发送记录（回滚）。

### 3.4 `POST /api/verify-code`

**请求**

```json
{ "email": "someone@laneoj.xyz", "code": "K7M9PX3R" }
```

处理规则：

- 邮箱、验证码规范化：去首尾空白；验证码转大写；长度必须为 8；字符集 `[A-Z0-9]`。
- **只匹配正式验证码**（`verification_codes` 表）。挑战确认码不能用于验证。
- 校验顺序：存在活跃验证码 → 未过期 → 未消费 → 未超尝试次数 → 常量时间比对哈希。
- 每次失败 `attempts + 1`；达到上限（默认 5 次）后作废该验证码，必须重新获取。
- 成功：将验证码标记为已消费（`consumed_at`），联动把对应 `email_challenges` 标记为 `consumed`，追加一条审计记录。

**成功**

HTTP `200`

```json
{
  "success": true,
  "code": 0,
  "message": "邮箱验证成功。",
  "retry_after": 0,
  "expire_minutes": 0,
  "need_confirm": false,
  "confirm_token": ""
}
```

**失败（验证码错误 / 过期 / 已使用 / 次数超限）**

HTTP `400`

```json
{
  "success": false,
  "code": 400,
  "message": "验证码错误或已过期，请重新获取。",
  "retry_after": 0,
  "expire_minutes": 0,
  "need_confirm": false,
  "confirm_token": ""
}
```

> 统一文案，不区分「不存在 / 过期 / 错码」，避免枚举；校验失败限流命中返回 HTTP `429`，文案「验证失败次数过多，请稍后再试。」

### 3.5 回复事件入口（两种模式，二选一或同时启用）

#### 方式一：Webhook 回调（推荐）

收信来源（邮箱程序/回调网关）收到用户回复后：

```http
POST /api/reply-hook HTTP/1.1
Content-Type: application/json
X-Webhook-Token: <REPLY_HOOK_TOKEN>
```

```json
{
  "message_id": "<rfc-message-id>",
  "from": "User Name <someone@laneoj.xyz>",
  "to": "verify@laneoj.xyz",
  "subject": "Re: 【阡陌 OJ】请回复本邮件完成邮箱安全确认（H4TW8JCN）",
  "text": "H4TW8JCN",
  "received_at": "2026-12-26T13:00:00Z",
  "headers": { "auto-submitted": "", "in-reply-to": "..." }
}
```

服务端行为：

1. 校验 `X-Webhook-Token`（常量时间比较；可叠加来源 IP 白名单 `REPLY_HOOK_ALLOW_IPS`）。
2. `message_id` 去重（`processed_replies` 主键），重复直接返回 `200`。
3. 解析发件人邮箱（取尖括号内地址，回落裸地址），规范化小写。
4. 丢弃自动回复（`Auto-Submitted: auto-replied`、`X-Autoreply`、`Precedence: bulk/auto_reply`）。
5. 提取正文：优先取 `text`；先按引用分隔（`>` 开头行、`-----原始邮件-----`、`On ... wrote:`、`发件人:` 等）截断，只在上半部分寻找 8 位 `[A-Za-z0-9]{8}` 候选。
6. 查该邮箱 `pending` 且未过期的挑战，逐一做 HMAC 比对；命中则：
   - 挑战置 `confirmed`，写 `confirmed_at`、`confirm_expires_at = now + CONFIRM_WINDOW`、`reply_message_id`；
   - 立刻生成正式验证码并发送「确认后验证码邮件」；
   - 若发信失败：挑战保持 `confirmed` 但不留验证码，由下次 `/api/send-code` 重试发信。
7. 响应：`200 {"ok":true,"matched":true|false}`（未命中不报错，避免对方重试风暴）；`401` 令牌错误；`413` 请求过大；`429` 频率超限。

#### 方式二：轮询（备选 / 兜底）

服务端后台任务每 `MAIL_REPLY_POLL_INTERVAL_MS`（默认 10s）调用：

```http
GET $MAIL_REPLY_POLL_URL?since=<cursor>&limit=50
Authorization: Bearer $MAIL_REPLY_POLL_TOKEN
```

```json
{
  "items": [
    {
      "message_id": "<rfc-message-id>",
      "from": "User Name <someone@laneoj.xyz>",
      "subject": "Re: ...",
      "text": "H4TW8JCN",
      "received_at": "2026-12-26T13:00:00Z"
    }
  ],
  "next_cursor": "opaque-cursor"
}
```

处理逻辑与 Webhook 共用同一个 `handleReply()`；游标存 `meta` 表；`message_id` 去重。为降低等待感，可在每次 `/api/send-code` 命中 pending 挑战时顺带触发一次立即拉取（限频）。

### 3.6 `GET /health`

响应 `200`：

```json
{ "status": "ok" }
```

与 LaneOJ `MailCode::probe()` 兼容（它只判断 2xx 并读取 `status` 字段用于提示）。

---

## 4. 域名白名单与双模式流程

### 4.1 白名单规则

```env
EMAIL_DOMAIN_WHITELIST=laneoj.xyz
```

- 取邮箱最后一个 `@` 之后的域名，双方统一转小写后比对，大小写不敏感（`laneoj.xyz` 与 `LANEOJ.XYZ` 等价）。
- 默认**精确匹配**：`user@laneoj.xyz` 命中；`user@mail.laneoj.xyz` 不命中。
- 需要放行子域时写通配：`*.laneoj.xyz`（匹配 `mail.laneoj.xyz` 等任意子域，不匹配裸 `laneoj.xyz`，裸域需单独列出）。
- 逗号分隔多个条目；空白项忽略；每次请求实时读取进程配置（改 `.env` 后重启生效）。

### 4.2 白名单直发（direct）时序

```
用户 / LaneOJ                验证码服务                   SMTP 邮件服务器            用户邮箱
   │ POST /api/send-code        │                            │                        │
   ├───────────────────────────▶│ 校验邮箱 / 限流 / 白名单命中  │                        │
   │                            │ 生成 8 位码，存 HMAC 哈希    │                        │
   │                            ├──── SMTP 直发（或 HTTP） ──▶│──── 投递 ─────────────▶│
   │◀── 200 success:true ───────┤                            │                        │
   │    need_confirm:false      │                            │                        │
   │                            │                            │                        │
   │ 用户查收邮件，填码提交       │                            │                        │
   │ POST /api/verify-code      │                            │                        │
   ├───────────────────────────▶│ 查活跃码 / 尝试次数 / 比对   │                        │
   │◀── 200 success:true ───────┤ 消费验证码                  │                        │
```

### 4.3 非白名单二次确认（challenge）时序

```
用户 / LaneOJ                验证码服务                 SMTP / 收信来源              用户邮箱
   │ POST /api/send-code        │                            │                        │
   ├───────────────────────────▶│ 白名单未命中                │                        │
   │                            │ 生成 8 位确认码 → 存挑战表   │                        │
   │                            ├──── SMTP 直发(Reply-To) ──▶│───────────────────────▶│
   │◀── 403 need_confirm:true ──┤                            │                        │
   │    message: 请回复确认码     │                            │                        │
   │                            │                            │                        │
   │ 用户用邮件客户端直接回复「确认码」                                                      │
   │                            │                            │◀─── 收到回复 ───────────┤
   │                            │◀── Webhook 回调 / 轮询 ─────┤                        │
   │                            │ 校验发件人 + 确认码匹配      │                        │
   │                            │ 挑战置 confirmed            │                        │
   │                            │ 生成正式验证码 + 立即发信     │                        │
   │                            ├──── SMTP 直发验证码 ──────▶│───────────────────────▶│
   │                            │                            │                        │
   │ 用户在页面填写新验证码       │                            │                        │
   │ POST /api/verify-code      │                            │                        │
   ├───────────────────────────▶│ 仅匹配正式验证码，成功消费   │                        │
   │◀── 200 success:true ───────┤                            │                        │
```

**兼容说明**：LaneOJ 前端不轮询确认状态。为了「回复后自动收到新验证码」，服务在收到有效回复时**主动发送**正式验证码；用户直接回页面填码即可。若用户按提示再次点击「获取验证码」，服务按 §3.3-D 返回成功（冷却内不重发，冷却外补发），不会报错。

### 4.4 状态机

**挑战（email_challenges.status）**

```
pending ──收到有效回复──▶ confirmed ──正式验证码验证成功──▶ consumed
   │                          │
   │ 超过挑战有效期             │ 超过确认窗口未完成验证
   ▼                          ▼
 expired                  confirm 失效 → 下次 send-code 重新发起 pending
```

**验证码（verification_codes）**

```
active ──校验成功──▶ consumed
  │ ├──超过 TTL──▶ expired（查询时按 expires_at 判定）
  │ └──同邮箱发了新码──▶ superseded（旧码写 consumed_at 失效）
  └──失败次数超限──▶ locked（写 consumed_at 失效）
```

### 4.5 时间参数

| 配置 | 默认 | 说明 |
| --- | --- | --- |
| `CODE_TTL_SECONDS` | 600（10 分钟） | 正式验证码有效期；响应 `expire_minutes` 由此换算 |
| `CHALLENGE_TTL_SECONDS` | 1800（30 分钟） | 确认码有效期 |
| `CONFIRM_WINDOW_SECONDS` | 1800（30 分钟） | 回复确认通过后，可签发正式验证码的窗口 |
| `RESEND_COOLDOWN_SECONDS` | 60 | 同邮箱重发冷却（响应 `retry_after`） |
| `MAX_VERIFY_ATTEMPTS` | 5 | 单个验证码最大失败次数 |

> LaneOJ 现有页面文案略有出入：`email_verify.php` 写「5 分钟内有效」，`password_forgot.php` 写「10 分钟内有效」。服务端通过 `expire_minutes` 返回真实值，建议后续把 LaneOJ 的静态文案统一改为按服务端返回值展示；若坚持 5 分钟，把 `CODE_TTL_SECONDS` 设为 `300` 即可。

---

## 5. 数据模型（SQLite）

SQLite 单文件（WAL 模式），零外部依赖；所有时间字段为 Unix 秒；密码学随机数用 `crypto.randomInt` / `crypto.randomBytes`。

```sql
-- 正式验证码（direct 的首码、challenge 确认后的第二码）
CREATE TABLE verification_codes (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  email           TEXT    NOT NULL,             -- 规范化小写邮箱
  code_hash       TEXT    NOT NULL,             -- HMAC-SHA256(CODE_SECRET, email|code)
  mode            TEXT    NOT NULL,             -- direct | confirmed
  expires_at      INTEGER NOT NULL,
  attempts        INTEGER NOT NULL DEFAULT 0,
  max_attempts    INTEGER NOT NULL DEFAULT 5,
  consumed_at     INTEGER,                      -- 非空 = 已失效（消费/替换/锁定）
  created_at      INTEGER NOT NULL,
  request_ip      TEXT,
  mail_message_id TEXT
);
CREATE INDEX idx_vc_email_created ON verification_codes(email, created_at DESC);
CREATE INDEX idx_vc_email_active  ON verification_codes(email, consumed_at, expires_at);

-- 非白名单安全确认挑战
CREATE TABLE email_challenges (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  email              TEXT    NOT NULL,
  challenge_hash     TEXT    NOT NULL,          -- HMAC-SHA256(CODE_SECRET, email|challenge)
  status             TEXT    NOT NULL DEFAULT 'pending', -- pending|confirmed|consumed|expired
  expires_at         INTEGER NOT NULL,          -- 确认码有效期
  confirmed_at       INTEGER,
  confirm_expires_at INTEGER,                   -- 确认窗口截止
  reply_message_id   TEXT,
  created_at         INTEGER NOT NULL,
  request_ip         TEXT
);
CREATE INDEX idx_ch_email_status ON email_challenges(email, status, expires_at);

-- 发送事件（冷却 + 频率限制）
CREATE TABLE send_events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  email      TEXT    NOT NULL,
  ip         TEXT,
  kind       TEXT    NOT NULL,                  -- code | challenge | challenge_resend
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_se_email_time ON send_events(email, created_at);
CREATE INDEX idx_se_ip_time    ON send_events(ip, created_at);

-- 已处理的回复（Webhook / 轮询去重）
CREATE TABLE processed_replies (
  message_id TEXT PRIMARY KEY,
  from_email TEXT,
  matched    INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

-- 发信日志（绝不记录验证码 / 确认码明文）
CREATE TABLE mail_logs (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  email               TEXT    NOT NULL,
  template            TEXT    NOT NULL,         -- code-direct | confirm-reply | code-confirmed
  status              TEXT    NOT NULL,         -- sent | failed
  provider_message_id TEXT,
  error               TEXT,
  created_at          INTEGER NOT NULL
);

-- 可选：服务侧验证通过审计（主状态仍在 LaneOJ）
CREATE TABLE verified_audit (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  email       TEXT    NOT NULL,
  verified_at INTEGER NOT NULL,
  request_ip  TEXT
);

-- 轮询游标 / 键值
CREATE TABLE meta (
  key   TEXT PRIMARY KEY,
  value TEXT
);
```

**哈希方案**：`HMAC-SHA256(CODE_SECRET, "${email}|${code}")`，十六进制存储；比对用 `crypto.timingSafeEqual`。验证码生成字符集剔除易混淆字符：`ABCDEFGHJKMNPQRSTUVWXYZ23456789`（31 个字符，8 位 ≈ 39.6 bit 熵）。

---

## 6. 「各种方式」对比与选型

### 6.1 发信方式

| 方式 | 原理 | 优点 | 缺点 | 结论 |
| --- | --- | --- | --- | --- |
| **SMTP 直发（nodemailer）** | 服务内置 SMTP 客户端直接投递 | 单进程自包含，不需要额外的发信程序；支持 465 SSL / 587 STARTTLS | 需要维护 SMTP 账号或授权码 | ✅ **当前默认** |
| 本机邮件程序 HTTP API | 服务 `POST` 本机程序的发信接口，由它负责 SMTP 投递 | 可复用已有邮件程序的模板/重试/日志 | 多一个进程和 HTTP 一跳；需约定接口 | 保留兼容（`MAIL_DRIVER=http`） |
| 第三方邮件 API（Resend / SendGrid 等） | 公网 HTTPS API | 送达率好 | 境外服务、成本、依赖外部 | 备选 |
| 开发控制台输出 | 不真发信，输出到终端 | 本地联调快 | 不能上线 | 开发模式（`MAIL_DRIVER=console`） |

**实现**：`src/mailer.js` 作为唯一发信出口，支持 `smtp | http | console` 三种驱动：

- **smtp（默认）**：`nodemailer.createTransport({ host, port, secure, auth, tls })`，使用 `MAIL_FROM` / `MAIL_REPLY_TO`；`SMTP_SECURE=true` 对应 465 端口（SSL），`false` 对应 587/25（STARTTLS）。
- **http（兼容）**：`POST $MAIL_API_URL`，JSON 体包含 `{from, to, reply_to, subject, text, html, idempotency_key, metadata}`，可选 `Authorization: Bearer $MAIL_API_TOKEN`，HTTP 2xx 视为成功。
- **console（开发）**：输出到终端，不真发信。
- 重试：验证码邮件**不自动重试**（防止重复投递与「旧码/新码」错乱）；失败回滚状态并返回 `502`，由用户手动再点。
- 发信身份建议：`From: 阡陌 OJ <verify@laneoj.xyz>`；`Reply-To: verify@laneoj.xyz`；为 `laneoj.xyz` 配好 SPF / DKIM / DMARC，降低进垃圾箱概率。

### 6.2 检测用户回复的方式

| 方式 | 原理 | 优点 | 缺点 | 结论 |
| --- | --- | --- | --- | --- |
| **Webhook 回调** | 本机邮件程序收到回复立即 `POST /api/reply-hook` | 秒级确认；无轮询开销；可携带 message_id / headers 做严格校验 | 需要本机程序支持「收到新邮件触发回调」 | ✅ **首选** |
| **轮询收信 API** | 服务每 10s `GET` 本机程序的新回复列表 | 任何能查询邮件的程序都能接；实现简单 | 有延迟；需要游标与去重；空轮询开销 | ✅ **备选 / 兜底** |
| IMAP 直连 | 服务直接登录 `verify@laneoj.xyz` 收件箱找回复 | 不依赖本机程序收信能力 | 要保管邮箱密码/授权码；IMAP 状态复杂；解析编码麻烦 | 不建议 |
| 邮件转发到网关 | `verify@laneoj.xyz` 自动转发到 HTTP Webhook 网关 | 与现有邮箱系统解耦 | 需要域名转发/网关能力 | 可选 |
| 人工后台确认 | 管理员查收记录后手动标记该邮箱已确认 | 零开发量 | 不及时，不能规模化；仅应急 | 仅作运维兜底 |

**选定实现**：`MAIL_REPLY_MODE=webhook | poll | both`。核心处理函数 `handleReply()` 独立于入口，两种模式共用；`processed_replies` 按 `message_id` 幂等去重。Webhook 优先、轮询兜底时设为 `both`，即使漏回调也能在下一轮拉到。

**回复解析细节（防误判）**：

- 只认发件人邮箱与 pending 挑战完全一致的回复。
- 只在正文**引用区之前**找确认码；用户客户端自动带上的原文引用（含确认码）不参与匹配。
- 拒绝 `Auto-Submitted: auto-replied` 等自动回复，防止假期自动应答误确认。
- 一个邮箱只接受第一条有效回复；重复回复不重复发码。
- 支持用户只回确认码，也支持正文里带确认码（如「确认码是 H4TW8JCN」）；大小写不敏感。
- 若用户回复时改了主题、无主题页不影响匹配（按发件人 + 确认码哈希匹配）。

---

## 7. 安全与防滥用设计

| 风险 | 措施 |
| --- | --- |
| 验证码泄露（数据库/日志） | 只存 HMAC-SHA256；日志与响应不出现明文码；邮件只在发送瞬间持有明文 |
| 在线暴力破解 | 8 位 31 字符集（≈39.6 bit）；单个验证码最多 5 次失败即作废；服务侧按邮箱 10 分钟 5 次失败限流；LaneOJ 自身还有 1 小时 5 次限制 |
| 验证码过期重放 | TTL 10 分钟；用后立即 `consumed_at`；校验后不可复用；新码签发使旧码失效 |
| 确认码被当作验证码使用 | 两张表分离，`/api/verify-code` 只查 `verification_codes` |
| 邮件轰炸 / 刷接口 | 同邮箱 60s 冷却；同邮箱每天 ≤ 10 次；同 IP 每小时 ≤ 30 次、每天 ≤ 100 次；超限返回 `429 + retry_after` |
| 确认邮件被滥发 | 确认邮件共用冷却；未确认前重复请求超过冷却才重发，并生成新挑战码作废旧码 |
| 伪造回调 | `X-Webhook-Token` 常量时间比较；可选来源 IP 白名单；未知/未命中请求也返回 200 但不动状态 |
| 回调重放 | `processed_replies.message_id` 主键去重；已 confirmed/consumed 的挑战不再处理 |
| 自动回复误确认 | 忽略自动回复头；只解析引用区之前的确认码 |
| 邮箱枚举、信息泄露 | 对外文案统一；`/api/status` 脱敏；不返回验证码、不区分内部错误原因 |
| 邮件头注入 / 超大请求 | 邮箱长度 ≤ 254、拒绝 CR/LF；请求体上限 32 KB；仅接受 `application/json` |
| 接口裸露被第三方调用 | 支持 `API_KEY`（`Authorization: Bearer` / `X-API-Key`），与 LaneOJ `mail_code.key` 对应；强烈建议公网部署时开启 |
| 传输安全 | 服务对外只走 HTTPS（Nginx/Caddy 反代 + 证书）；SMTP 优先使用 465 SSL / 587 STARTTLS；收信回调仅允许配置令牌与来源 IP |
| 时钟回拨 / 并发 | 时间用服务端 `Date.now()`；关键更新用 SQLite 事务 + `BEGIN IMMEDIATE`，避免并发重复发码 |

---

## 8. 配置项（`.env`）

```env
# ---- 基础 ----
NODE_ENV=production
PORT=3000
DB_PATH=./data/verify.db
SITE_URL=https://laneoj.xyz
LOGO_URL=https://laneoj.xyz/assets/img/email-logo.png   # 建议上线一张 128px PNG 品牌图

# ---- 安全 ----
CODE_SECRET=<64 位随机十六进制，至少 32 字节>
API_KEY=                       # 可选；配置后 LaneOJ config.php 的 mail_code.key 填同值
EMAIL_DOMAIN_WHITELIST=laneoj.xyz
CODE_TTL_SECONDS=600
CHALLENGE_TTL_SECONDS=1800
CONFIRM_WINDOW_SECONDS=1800
RESEND_COOLDOWN_SECONDS=60
MAX_VERIFY_ATTEMPTS=5
RATE_LIMIT_EMAIL_PER_DAY=10
RATE_LIMIT_IP_PER_HOUR=30
RATE_LIMIT_IP_PER_DAY=100
RATE_LIMIT_VERIFY_FAILS_PER_10MIN=5

# ---- 发信（默认 SMTP 直发；也支持 http 调用本机邮件程序 API / console 调试）----
MAIL_DRIVER=smtp                # smtp | http | console
SMTP_HOST=
SMTP_PORT=465
SMTP_SECURE=true                # true=465 SSL，false=587 STARTTLS
SMTP_USER=verify@laneoj.xyz
SMTP_PASS=
SMTP_TLS_REJECT_UNAUTHORIZED=true
MAIL_FROM=阡陌 OJ <verify@laneoj.xyz>
MAIL_REPLY_TO=verify@laneoj.xyz
# 仅 MAIL_DRIVER=http 时使用：
MAIL_API_URL=http://127.0.0.1:8080/api/mail/send
MAIL_API_TOKEN=
MAIL_API_TIMEOUT_MS=5000

# ---- 收信（检测用户回复）----
MAIL_REPLY_MODE=both            # webhook | poll | both
REPLY_HOOK_TOKEN=
REPLY_HOOK_ALLOW_IPS=127.0.0.1
MAIL_REPLY_POLL_URL=http://127.0.0.1:8080/api/mail/replies
MAIL_REPLY_POLL_TOKEN=
MAIL_REPLY_POLL_INTERVAL_MS=10000

# ---- 邮件文案 ----
BRAND_NAME=阡陌 OJ
BRAND_URL=https://laneoj.xyz
```

---

## 9. 与 LaneOJ 的对接

### 9.1 必做

LaneOJ 线上 `config.php`（不进仓库、不被同步覆盖）：

```php
'mail_code' => [
    'api' => 'https://laneoj.xyz',   // 验证码服务地址（部署在你自己的服务器 laneoj.xyz），不带末尾斜杠
    'key' => '<与 API_KEY 一致，或留空>',
],
```

- 后台 `/admin/settings` 点「检测连通性」→ 调 `GET /health`，应显示正常。
- `MailCode::TIMEOUT = 15s`，本服务发信适配器超时控制在 5s 内，避免 LaneOJ 侧超时把外部故障变成页面卡顿。

### 9.2 现有流程已兼容（无需改 LaneOJ 代码）

- 白名单邮箱：`send-code` 直接 200 成功 → 用户填码 → `verify-code` 通过。
- 非白名单邮箱：`send-code` 返回 403 + `need_confirm: true` → LaneOJ 前端提示并恢复按钮 → 用户回复确认邮件 → 服务自动发新验证码 → 用户直接填码提交，或再点一次「获取验证码」拿成功提示。
- `confirm_token` 已返回但 LaneOJ 暂未消费，不影响流程。

### 9.3 建议优化（可选）

1. **文案统一**：验证页/忘记密码页把「5 分钟 / 10 分钟」改为使用服务端 `expire_minutes` 动态展示。
2. **非白名单二次确认 UI**：目前 `need_confirm` 只是文字提示，可加一个「我已回复，重新获取」按钮（现有按钮本身可用）。
3. **429 透传冷却**：LaneOJ 当前把服务端 429 包进 HTTP 400 返回给前端，前端只在 `ok` 时倒计时；可在 `AuthController::sendRegisterCode` 等处保留 `retry_after` 并在 JS `ok=false` 分支也启动倒计时。
4. **确认后轮询提示**（可选）：若希望页面自动感知「已确认」，LaneOJ 可轮询 `/api/status`，但当前「确认后自动发码」已覆盖主流程。

---

## 10. 部署与运维

- **运行环境**：Node.js 22 LTS + SQLite（`node:sqlite`），Web 层使用原生 `node:http`，发信依赖 `nodemailer`。
- **部署位置**：你自己的服务器 `laneoj.xyz`。
- **部署拓扑**：`Internet → https://laneoj.xyz（Nginx/Caddy HTTPS）→ 验证码服务（本机 3100 端口）→ 本机发信程序 Mail Gateway（127.0.0.1:8080）→ 本机自建 docker-mailserver（SMTP 587 发信 / IMAP 993 收信 / 公网 25 收信）`；非白名单的回复确认由 Mail Gateway 经 Webhook / 轮询回传。
- **进程守护**：systemd unit，崩溃自动重启；SQLite 开启 WAL；数据目录 `0700`。
- **备份**：每日复制 `data/verify.db`（含 WAL checkpoint）；日志按天轮转，保留 30 天。
- **监控**：外部探活 `GET /health`；日志告警关注 `mail_logs.status=failed`、`502/500` 比例、回调 401 次数。
- **发信链路检查**：`laneoj.xyz` 的 SPF、DKIM、DMARC；`verify@laneoj.xyz` 能真实收信并被收信来源检测到回复；预热发信域名。
- **容量**：单机 SQLite 足以支撑小型 OJ（日均几百封）；发信同步等待 SMTP 完成，若未来量级上升再引入队列。

---

## 11. 验收 / 测试清单

**白名单直发**

- [ ] `laneoj.xyz` 邮箱 `send-code` → 200，收到直发验证码邮件，8 位、10 分钟内有效。
- [ ] 填正确验证码 → 200 成功；同一码再次校验失败。
- [ ] 错码 5 次后该码作废；过期后校验失败；重新获取后旧码失效。
- [ ] 冷却内重复发送 → 429 且 `retry_after` 合理。

**非白名单二次确认**

- [ ] 非 `laneoj.xyz` 邮箱首次 `send-code` → 403、`need_confirm: true`，收到安全确认邮件。
- [ ] 回复确认码 → 服务命中并自动发出正式验证码邮件（变体三样式）。
- [ ] 用挑战确认码去 `verify-code` → 失败。
- [ ] 回复错误码 / 别人邮箱回复 / 引用区里的码 / 自动回复 → 不确认。
- [ ] 重复 Webhook 同一 `message_id` → 幂等，只发一次正式验证码。
- [ ] 确认窗口过期后再请求 → 重新走安全确认。
- [ ] 确认后再次点击获取验证码 → 200，不报错、不重复轰炸。

**集成与异常**

- [ ] LaneOJ 后台「检测连通性」正常。
- [ ] SMTP 故障 / 发信失败 → `send-code` 返回 502，状态回滚，恢复后可正常发送。
- [ ] `/api/status` 不泄露验证码；日志无验证码明文。
- [ ] 启用 `API_KEY` 后无头请求返回 401，带正确头正常。

---

## 12. 邮件样式设计

完整预览：[email-templates/preview-laneoj.html](email-templates/preview-laneoj.html)；模板文件在 `docs/email-templates/`。

### 12.1 视觉体系（取自 LaneOJ 现有设计令牌）

| 令牌 | 值 | 用途 |
| --- | --- | --- |
| 品牌主色 | `#1f7a5a` | 品牌字、链接、强调 |
| 主色深调 | `#135a41` | 验证码大字 |
| 主色悬停 | `#186a4d` | 徽标文字 |
| 浅绿底 | `#e8f4ee` | 徽标底、验证码框底、成功提示条 |
| 浅绿描边 | `#cfe6da` | 验证码框边框 |
| 纸感底色 | `#f5f4ee` | 邮件画布背景 |
| 卡片底色 | `#ffffff` | 主内容卡片 |
| 卡片描边 | `#e6e4dc` | 卡片边框 |
| 主文字 | `#1c2420` / `#3a423d` | 标题 / 正文 |
| 次要文字 | `#5a635d` | 说明文字 |
| 弱文字 | `#8a938c` | 页脚、辅助提示 |
| 辅助青 | `#2a8f86` | 可选点缀 |

设计原则延续 LaneOJ `style.css` 的取向：**纸感米白底、青墨绿主色、圆角、实色无渐变无发光、克制留白**；品牌标志直接使用 `assets/img/brand.svg` 导出的 PNG（邮件客户端对 SVG 支持不稳定，生产环境请用公网 PNG 地址）。

### 12.2 版式结构

```
┌──────────── 画布 #f5f4ee，上下留白 32px ────────────┐
│  ┌─ 600px 品牌栏 ────────────────────────────────┐ │
│  │ [叶标 36px] 阡陌 Lane OJ          laneoj.xyz │ │
│  └───────────────────────────────────────────────┘ │
│  ┌─ 白色卡片：圆角 16px，内边距 40px ──────────────┐ │
│  │ [小徽标：邮箱验证 / 安全确认]                   │ │
│  │ H1 标题（24px 加粗，主文字色）                  │ │
│  │ 引导正文（14px，行高 1.8，含收件邮箱）           │ │
│  │ ┌─ 验证码框：浅绿底、圆角 12px ──────────────┐ │ │
│  │ │        K 7 M 9 P X 3 R                   │ │ │
│  │ │     10 分钟内有效 · 仅可使用一次            │ │ │
│  │ └──────────────────────────────────────────┘ │ │
│  │ 辅助说明 / 步骤条 / 成功提示条                  │ │
│  │ ┌─ 提示框 #f6f5f0 ──────────────────────────┐ │ │
│  │ │ 没有发起此操作？忽略本邮件即可……            │ │ │
│  │ └──────────────────────────────────────────┘ │ │
│  └───────────────────────────────────────────────┘ │
│  页脚：阡陌 OJ · 在线评测系统 / laneoj.xyz        │
│        自动发送说明（确认邮件为「请直接回复」）        │
└────────────────────────────────────────────────────┘
```

### 12.3 三种邮件变体

| 变体 | 模板文件 | 触发时机 | 主题建议 | 页脚说明 |
| --- | --- | --- | --- | --- |
| ① 白名单直发验证码 | `code-direct.html` | `send-code` 命中 `laneoj.xyz` 白名单 | `【阡陌 OJ】邮箱验证码 K7M9PX3R` | 自动发送，请勿直接回复 |
| ② 安全确认（要求回复） | `confirm-reply.html` | `send-code` 未命中白名单，首次/重发 | `【阡陌 OJ】请回复本邮件完成邮箱安全确认（H4TW8JCN）` | **请直接回复本邮件**，保持主题不变 |
| ③ 确认后验证码 | `code-confirmed.html` | 收到有效回复、自动下发正式验证码 | `【阡陌 OJ】安全确认已通过 · 邮箱验证码 K7M9PX3R` | 自动发送，请勿直接回复 |

三种变体共用同一套卡片、验证码框、页脚；② 额外包含「回复步骤条」，③ 额外包含「已收到你的回复，安全确认完成」成功提示条，让用户明确知道「回复生效了，现在填新码」。

### 12.4 邮件客户端兼容规则

- 全部使用 `table` 布局（`role="presentation"`）+ 关键内联样式；无 Flex/Grid、无 `<style>` 之外的外部 CSS、无 JS。
- 宽度 600px，移动端通过 `@media (max-width:600px)` 收缩卡片内边距与验证码字号（Chrome/Safari/Apple Mail 生效；Outlook 桌面用固定 600px 亦可读）。
- 图片带 `alt` 与固定 `width/height`；生产用公网 PNG（`{{LOGO_URL}}`），不依赖 SVG。
- 预头（preheader）隐藏文本包含验证码，收件箱列表可直接预览。
- 提供 `text/plain` 兜底内容（发信 API 的 `text` 字段），确保纯文本客户端可读。
- 深色模式不强制改造色值（背景用显式十六进制，避免透明继承变黑）；如后续需要再补 `prefers-color-scheme`。
- 验证码框用等宽字体 + 较大字距，便于抄录；同时提醒「请勿转发或告诉他人」。

### 12.5 模板变量

| 变量 | 变体 | 示例 |
| --- | --- | --- |
| `{{LOGO_URL}}` | 全部 | `https://laneoj.xyz/assets/img/email-logo.png` |
| `{{SITE_URL}}` | 全部 | `https://laneoj.xyz` |
| `{{EMAIL}}` | 全部 | `demo@laneoj.xyz` / `demo@laneoj.xyz` |
| `{{CODE}}` | ① ③ | `K7M9PX3R` |
| `{{EXPIRE_MINUTES}}` | ① ③ | `10` |
| `{{CHALLENGE_CODE}}` | ② | `H4TW8JCN` |
| `{{CHALLENGE_EXPIRE_MINUTES}}` | ② | `30` |
| `{{REPLY_TO}}` | ② | `verify@laneoj.xyz` |
| `{{YEAR}}` | 全部 | `2026` |

### 12.6 文件清单

```
docs/
├── email-verification-design.md          # 本文档
└── email-templates/
    ├── preview-laneoj.html               # 三封邮件样式预览（浏览器直接打开）
    ├── code-direct.html                  # ① 白名单直发验证码
    ├── confirm-reply.html                # ② 非白名单安全确认（要求回复）
    ├── code-confirmed.html               # ③ 确认后正式验证码
    └── assets/
        └── logo.png                      # 阡陌叶片标志（由 brand.svg 导出 128px PNG）
```

---

## 13. 独立发信程序（Mail Gateway）

当验证码服务使用 `MAIL_DRIVER=http` 时，由本仓库的独立发信程序负责 SMTP 投递与回复收集：

- **启动**：`npm run gateway`（入口 `src/gateway/server.js`），默认监听 `127.0.0.1:8080`，只绑回环。
- **发信**：`POST /api/mail/send` 收到请求立即入队并返回 `202 { ok, message_id }`，后台队列异步 SMTP 投递与重试；`MAIL_API_TOKEN` 非空时校验 `Authorization: Bearer <token>`。
- **收信（轮询）**：`GET /api/mail/replies?since=<cursor>&limit=50` 返回 `{ items, next_cursor }`，字段与验证码服务轮询契约一致；`MAIL_REPLY_POLL_TOKEN` 非空时校验 Bearer。
- **收信（Webhook）**：IMAP 轮询 `verify@laneoj.xyz` 收件箱（`IMAP_HOST / IMAP_USER / IMAP_PASS`），新邮件写入本地库后自动 `POST REPLY_HOOK_URL`（默认 `http://127.0.0.1:3100/api/reply-hook`），携带 `X-Webhook-Token`。
- **配置**：见 `.env.gateway.example`；未设置的令牌与 `SMTP_*` 会自动回退读取 `/opt/lane-email-verify/.env`。
- **健康检查**：`GET /health` 返回队列计数、SMTP / IMAP 是否已配置。

---

## 14. 自建邮件服务器（Docker Compose）

使用 [docker-mailserver](https://github.com/docker-mailserver/docker-mailserver)（Postfix + Dovecot + OpenDKIM）在 `laneoj.xyz` 服务器上自建邮件系统，配置在 `deploy/mailserver/`：

| 文件 | 说明 |
| --- | --- |
| `docker-compose.yml` | 邮件服务器容器；公网仅暴露 25，587/465/993/143 只绑 `127.0.0.1` |
| `mailserver.env.example` | docker-mailserver 配置（域名 `laneoj.xyz`、主机名 `mail.laneoj.xyz`、手动证书） |
| `setup.sh` | 一键初始化：生成自签证书、启动容器、创建 `verify@laneoj.xyz`、生成 DKIM、打印 DNS 记录和 Gateway 配置 |

### 14.1 前置条件

- 服务器有固定公网 IP，且云厂商安全组放行 **入站 25**、允许 **出站 25**（多数云默认封 25，需要在控制台申请解封）。
- DNS 可修改：`A mail.laneoj.xyz`、`MX laneoj.xyz -> mail.laneoj.xyz`、SPF、DMARC、DKIM；并在服务器商控制台设置 IP 反向解析 PTR 为 `mail.laneoj.xyz`。
- 安装 Docker Engine 与 Compose 插件。

### 14.2 初始化

```bash
cd /opt/lane-email-verify/deploy/mailserver
./setup.sh
```

脚本会自动：
1. 生成自签证书（`certs/fullchain.pem`），后续可替换为 Let's Encrypt 证书；
2. 启动 `mailserver` 容器；
3. 创建邮箱账号 `verify@laneoj.xyz` 并随机生成密码（保存到 `.mail-account.env`）；
4. 生成 DKIM 密钥（`data/config/.../mail.txt`）；
5. 打印需要配置的 DNS 记录、PTR 以及 Gateway 的 `.env.gateway` 配置片段。

### 14.3 让验证码服务走本机发信程序

验证码服务的 `.env` 保持 `MAIL_DRIVER=http`、`MAIL_API_URL=http://127.0.0.1:8080/api/mail/send`、`MAIL_REPLY_POLL_URL=http://127.0.0.1:8080/api/mail/replies`。发信程序的 `.env.gateway` 按 `setup.sh` 输出填写（默认即指向本机 `127.0.0.1:587` 发信、`127.0.0.1:993` 收信）：

```env
SMTP_HOST=127.0.0.1
SMTP_PORT=587
SMTP_SECURE=false
SMTP_USER=verify@laneoj.xyz
SMTP_PASS=<setup.sh 生成的密码>
SMTP_TLS_REJECT_UNAUTHORIZED=false
IMAP_HOST=127.0.0.1
IMAP_PORT=993
IMAP_SECURE=true
IMAP_USER=verify@laneoj.xyz
IMAP_PASS=<setup.sh 生成的密码>
IMAP_TLS_REJECT_UNAUTHORIZED=false
```

### 14.4 上线检查

- `docker compose ps` 容器 healthy；`ss -lnt` 可见 `0.0.0.0:25` 与 `127.0.0.1:587/993`。
- 外网可 `telnet mail.laneoj.xyz 25`；`dig MX laneoj.xyz`、`dig TXT _dmarc.laneoj.xyz`、`dig TXT mail._domainkey.laneoj.xyz` 生效。
- 用 `openssl s_client -connect 127.0.0.1:587 -starttls smtp` 检查证书；换正式证书后把 `SMTP_TLS_REJECT_UNAUTHORIZED` / `IMAP_TLS_REJECT_UNAUTHORIZED` 改为 `true`。
- 从外部邮箱向 `verify@laneoj.xyz` 发信，确认 IMAP 能收到；再走一遍白名单直发 + 非白名单回复确认全流程。
