# telegram-events 项目说明

本文记录为什么搭建这个监控、排查时确认了什么，以及脚本如何演进。部署操作见 [README.md](<README.md>)，实现见 [telegram-events-worker.mjs](<telegram-events-worker.mjs>)。

## 起点：给仓库活动加一条独立通知渠道

目的是尽早发现可疑的 Push 或 Pull Request，例如账号凭证被盗后出现的非预期操作。方案是安装一个私有、只读的 GitHub App，让它把 `push` 和 `pull_request` 事件以 JSON Webhook 投递给 Cloudflare Worker。Worker 验签并提取摘要，再通过 Telegram Bot 发送提醒。这样可以不常驻服务器，初版仅凭签名事件即可生成摘要。

这里的「账号级」是监控目标，不是 GitHub App 的实际覆盖范围：`All repositories` 指 **该次 App 安装覆盖的仓库**，不是该账号在全站的所有活动。脚本通知这些仓库中所有操作者的相关事件，并以 `sender.login` 显示 GitHub 记录的操作者，不把 Git 提交作者当作推送人，也不判断一次活动是否确属盗号。

## 先修复确定的错误：Telegram URL 拼接

原 Worker 拼接 Telegram API URL 时漏了域名的 `api.` 和路径中的 `/bot`，GitHub 投递收到 `500`，日志报 `Fetch API cannot load`。正确接口是 `https://api.telegram.org/bot<TOKEN>/sendMessage`：Secret 只保存原始 Token，由代码补上 `bot`。

第一次重写同时补齐了几个容易出错的点：

- 用 Web Crypto 对 GitHub 发来的原始请求字节验证 `X-Hub-Signature-256`（HMAC-SHA256），验签后才解码、解析事件 JSON。
- Push 摘要支持空提交列表、`head_commit: null`、创建或删除引用，也区分分支和标签。PR 显示源分支、目标分支及 head/base SHA；事件不附逐条提交消息，因此使用 PR 标题和 GitHub 的 Files changed 页面，而不是把标题当作提交消息。
- Telegram 消息用纯文本，不指定 `parse_mode`；标题和摘要中的星号、下划线等不会被当成 Markdown。Telegram 返回成功后才向 GitHub 确认该通知事件。

## 再排查一次偶发失败：确定了阶段，没有确定根因

URL 修复后，一次 Push 投递仍出现 `telegram_fetch_failed`。按当时的代码，能到这个分支说明 GitHub 验签和事件处理已经通过，出站 `fetch()` 在 Worker 拿到 HTTP 响应前抛了异常。它不是 Telegram 已返回 `401`、`403` 等错误的证据；旧日志也不足以区分网络故障、运行时限制和旧版 `redirect: 'error'` 引起的抛错。

因此补充了安全诊断：失败时记录 delivery ID、事件类型、耗时、固定错误分类和可用的 HTTP 状态码；Telegram 拒绝时还记录数字错误码和限流等待秒数。改用 `redirect: 'manual'` 只是为了把重定向单独记为 `telegram_redirect`，仍不会跟随，也不会记录 `Location`、带 Token 的完整 URL、原始异常或原始响应。

更新后，用户确认通知已经成功。没有捕捉到原故障的细分类日志，所以**无法确认第二次故障的根因，也不能把恢复归功于重定向设置**。短暂的出站故障是一种可能。由于失败诊断不会额外发请求，且正常成功不产生日志，决定保留这些诊断。

## 收拢入口，并对偶发错误重试一次

- **入口固定为 `POST /github`。** 路由与验签、通知格式、Telegram 发送逻辑分离。旧入口 `/` 和 `/github/` 不再接受投递；GitHub App 的 Webhook URL 需要同步更新。
- **最多尝试两次。** 首次 `fetch` 未取得响应便异常（包括超时，已识别的子请求上限除外），或收到 Telegram HTTP `5xx` 时，等待 300 毫秒再试一次。每次独立设置 4 秒超时，为 GitHub 的 10 秒响应时限留余量。`4xx`（包括 `429`）、重定向，以及收到非 `5xx` 后的响应解析异常不触发快速重试。诊断日志用 `attempt` 标出是第几次。
- **既不吞失败，也不保证恰好一次。** 第二次成功就返回 `200`；最终出站失败或超时返回 `502` 或 `504`。Telegram `sendMessage` 没有这里可用的幂等保证：首次可能已经发出消息，只是响应丢失，第二次就可能重复。这一版没有持久化队列或去重，GitHub 也不会自动重新投递失败事件，需要手动重投或另建补偿机制。

脚本在本地验证过路由、HMAC 验签、Push/PR 及边界格式、模拟 Telegram 故障、重试上限和日志脱敏。历史上的实网发送已恢复，但这不代表后续每一版都已经部署或完成实网验证。

## 保留普通活动的可见性，优先报告高风险变更

凭据被盗后，一次推送也可能来自熟悉的账号、落在普通分支。项目因此保留 Push 和 Pull request 订阅。绑定 Durable Object 后，Worker 将普通推送按仓库、操作者和引用计数，将新开或重开的普通 PR 按仓库、操作者和 PR 链接计数，在首条活动入队十分钟后发送摘要。关键分支强推、敏感工作流变更等情况仍即时发送。

监控范围也扩展到了协作者权限、仓库可见性和所有权、分支保护、规则集及安全功能。安装被暂停、卸载或仓库移出安装范围时，Telegram 会提示监控覆盖发生变化。PR 的文件风险判断使用 GitHub API，私有仓库需要单独配置可读凭据。完整的通知条件、权限和部署步骤见 [README.md](README.md)。

本次本地复测通过 14 个测试。Worker 的行、分支和函数覆盖率分别为 89.77%、61.60% 和 88.41%，函数最高 McCabe 圈复杂度为 10，最高认知复杂度为 9，模块 MI 为 97.197。本次验证使用模拟投递和 Telegram 响应，当前版本的实网投递仍待部署后核对。

## syslog 接入设计

Worker 提供 `POST /syslog` 和 `POST /github` 两个入口。

各服务器的 rsyslog 将程序名为 `sshd-session`、`sudo`、`su`、`unix_chkpwd` 且严重级别为 info 或更高（数值 0–6）的记录逐条通过 HTTPS 发往 `POST /syslog`。Worker 复核相同条件，保留时间、程序名、PID、级别和消息原文，包括 SSH 认证成功和失败记录。

Worker 按验证通过的来源 ID 聚合。每个来源的第一条记录开启固定的 30 秒窗口，后续记录加入同一批，窗口到期即发送。Telegram 标题显示来源 ID 和条数，正文每行一条，例如：

```text
Syslog · tokyo-01 · 2 条
22:21:03 sshd-session(807185) [info]: Accepted publickey for shell from 192.168.34.165 port 49870 ssh2: ECDSA SHA256:4Qw57wOqjKh3rB5SY5IvbMEskGoQR65/IMuEzbI+3zM
22:21:09 sudo(807210) [info]: shell : TTY=pts/0 ; PWD=/home/shell ; USER=root ; COMMAND=/usr/bin/id
```

### 来源凭据

- `HMAC_SECRET` 是签发端和 Worker 共享的主密钥。`ALLOWED_IDENTITY` 是明文允许列表，每行一个 ID。签发端按原始 ID 的 UTF-8 字节计算 `hex(HMAC-SHA256(HMAC_SECRET, id))`，ID 区分大小写。
- 每台机器仅配置自己的长效 `id:token`，通过 HTTPS 认证头发送。Worker 按冒号分割凭据，直接使用请求中的 ID。管理员给 GitHub 分配小写 `gh` 开头的 ID，给机器分配其他 ID。syslog 入口不添加或限制前缀。
- 对格式有效的请求，Worker 总是计算 HMAC、恒时比较两个 32 字节值并检查允许列表，最后统一判定。名单外的 ID 和名单内但 Token 错误的 ID 都完成相同操作，返回相同的 401 和正文。
- 单台机器凭据泄露时，从允许列表移除旧 ID，加入新 ID，并给机器换发凭据。相同主密钥会为相同 ID 派生相同 Token，因此已泄露的 ID 应永久停用。
- GitHub 侧用获准的 `gh` 身份派生 Webhook secret，将派生值的十六进制文本填入 GitHub App。Worker 用相同文本验证 `X-Hub-Signature-256` 对原始请求体的签名。迁移期间曾兼容独立的 Webhook secret。完成新签名投递验证后，Worker 已移除此兼容路径。
