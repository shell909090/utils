# telegram-events

本项目将不同来源的事件发送到 Telegram。当前支持 GitHub Webhook 和 rsyslog HTTPS 上报。syslog 的过滤、聚合和身份验证约定见 [接入设计](knowledge.md#syslog-接入设计)。

[telegram-events-worker.mjs](<telegram-events-worker.mjs>) 是一个无第三方依赖的 Cloudflare Worker（ES Module）。它在 `POST /github` 接收 GitHub App 的签名 Webhook，筛选仓库与安装安全事件，并向 Telegram 发送告警和活动摘要。项目背景、故障排查经过和设计取舍见 [knowledge.md](<knowledge.md>)。

## 1. 准备 Telegram Bot

1. 通过 Telegram 的 `@BotFather` 创建 Bot，保存原始 Token。不要在 Token 前加 `bot`，也不要粘贴完整 URL。
2. 私聊通知：打开与 Bot 的对话，发送 `/start`。群组通知：把 Bot 加入目标群组，确保它有发消息的权限。
3. 获取该会话的 `chat.id`。如果 Bot 未配置 Telegram webhook，可以给 Bot 发一条消息，再用自己的客户端调用 Bot API 的 `getUpdates`，查看目标消息的 `message.chat.id`。群组 ID 可能为负数，保留负号。不要把带 Token 的请求 URL 贴到日志、截图或公共工具里；如果 Bot 已配置 Telegram webhook，不要为了取 ID 而删除现有 webhook。

## 2. 配置并部署 Cloudflare Worker

在 Cloudflare Dashboard 打开现有 Worker（或创建一个），用 [Worker 脚本](<telegram-events-worker.mjs>) 替换代码，并为实际部署的环境配置以下三个 **Secret**：

| Secret | 填什么 |
| --- | --- |
| `WEBHOOK_SECRET` | 自行生成的随机密钥，必须与 GitHub App 的 Webhook secret 完全一致。不要人为加引号、空格或换行。 |
| `TG_BOT_TOKEN` | BotFather 提供的原始 Token。 |
| `TG_CHAT_ID` | 接收通知的 `chat.id`，作为字符串保存。 |

部署后记下对 GitHub 可达的 HTTPS 地址。若沿用此前版本，复用同名 Secret 即可；**仅部署脚本不会自动更新 GitHub 的 Webhook URL**。

## 3. 配置 GitHub App

1. 在 GitHub 的 **Settings → Developer settings → GitHub Apps** 打开你的 App。启用 Webhook，在 **Webhook URL** 填 `https://<你的 Worker 域名>/github`，不要带尾斜杠。
2. 把步骤 2 使用的同一个随机密钥填入 **Webhook secret**。GitHub App 的 Webhook 投递为 JSON；如果界面提供内容类型选项，选 `application/json`。
3. 在 **Permissions & events** 中按下表设置只读权限，并在 **Subscribe to events** 勾选表中的 8 项。需要监控组织级规则集时，再授予组织级 Administration 只读权限。保存后，按 GitHub 提示为现有安装批准新增权限。
4. 确认安装覆盖目标仓库。Worker 检查安装范围内所有操作者的事件，包括 App 所有者自己的操作。

| 权限位置 | 只读权限 | 勾选的事件 |
| --- | --- | --- |
| Repository permissions | Administration | Branch protection configuration、Branch protection rule、Repository ruleset、Security and analysis |
| Repository permissions | Contents | Push |
| Repository permissions | Pull requests | Pull request |
| Repository permissions | Metadata（默认） | Repository |
| Organization permissions | Members | Member |

权限与事件对应关系见 [GitHub Webhook 文档](https://docs.github.com/en/webhooks/webhook-events-and-payloads)。

## 4. 验证投递

在已覆盖的测试仓库向普通分支推送一条只修改说明文档的提交，然后在 **Advanced → Recent Deliveries** 查看响应正文。配置摘要绑定时应看到 `200 Queued`，首条活动入队约十分钟后在 Telegram 核对仓库、操作者和引用。未配置绑定时应看到 `200 OK` 并收到即时消息。签名有效的 `ping` 返回 `200 Pong`，只验证 GitHub 到 Worker 这一段。

| GitHub 看到的 HTTP 状态 | 如何处理 |
| --- | --- |
| `404` | 检查 Webhook URL 是否以 `/github` 结尾；旧根路径 `/`、`/github/` 不接受投递。 |
| `405` | `/github` 只接受 `POST`；浏览器直接打开地址通常就会返回 `405`。 |
| `401` | 签名缺失或不匹配。检查 GitHub App Webhook secret 与当前部署的 `WEBHOOK_SECRET`，并确认中间层没有改写请求体。 |
| `400` | 已签名的目标事件 JSON 或载荷结构不符合预期；检查投递详情。 |
| `500` | 查看 Worker 日志，确认三个 Secret 绑定到当前部署环境；也可能是 Worker 内部错误。 |
| `502` / `504` | Worker 未能确认 Telegram 发送成功。用 delivery ID 在 Worker 日志里查同一投递。 |

### Telegram 日志怎么读

- `telegram_fetch_failed` / `telegram_timeout`：看 `kind`、`elapsedMs` 和 `attempt`。分类用于提示排查方向，不是对网络根因的证明。
- `telegram_redirect`：核对请求是否指向标准 Telegram Bot API；不要改成自动跟随重定向。
- `telegram_invalid_response` / `telegram_rejected`：看 `telegramHttpStatus`，以及有值时的 `telegramErrorCode`、`retryAfterSeconds`。Telegram `401` 优先查 Token；`400` 或 `403` 检查 Chat ID、是否已经 `/start`、Bot 是否有发送权限；`429` 等限流窗口过去后再考虑手动重投。

首次 Telegram `fetch` 未取得响应便异常（含超时，已识别的子请求上限除外），或收到 HTTP `5xx` 时，Worker 等待 300 毫秒再试一次，每次限时 4 秒；`4xx` 和重定向不会立即重试。连续失败可修复配置或等待故障恢复后，在 **Recent Deliveries** 中选择失败投递并点击 **Redeliver**；GitHub 不会自动重投。即时通知重试或手动重投可能产生重复通知。

**保密提醒：** Telegram 消息会包含仓库名、分支、提交摘要或 PR 标题。私有仓库只应发到经过授权的会话。排查时只分享日志类别、尝试次数、耗时和状态码等必要信息，不要分享 Secret 或含 Token 的 URL。

## 安全事件与摘要

Worker 处理 8 种订阅事件和 3 种自动投递事件。下表给出当前实现的通知条件。

| 事件 | Telegram 行为 |
| --- | --- |
| `push` | 关键分支强推或删除、标签强推或删除，以及分支推送的提交清单包含敏感路径时立即提醒。普通推送进入摘要。 |
| `pull_request` | PR 打开、重开、更新提交或修改目标分支时，若目标是关键分支，检查变更文件。发现敏感路径或无法完成检查时立即提醒。其他普通新开、重开 PR 进入摘要。 |
| `member` | 新增可写协作者、私有仓库新增协作者或权限提升时提醒。新增或编辑时遇到无法识别的权限级别也提醒。 |
| `repository` | 仓库转为公开、转移或删除时提醒。 |
| `repository_ruleset` | 删除强制规则集、降低执行级别时提醒。对仍然强制执行的规则集，条件或绕过范围变化、规则删除或更新，以及编辑载荷缺少变更明细时，提示人工核实。 |
| `branch_protection_rule` | 删除规则或检测到保护削弱时提醒。检查覆盖所有分支保护规则。 |
| `branch_protection_configuration` | 仓库全部分支保护被关闭时提醒。 |
| `security_and_analysis` | 对比前后状态，列出从启用变为停用的安全功能。 |
| `installation`（自动） | App 被暂停或卸载时提醒。 |
| `installation_repositories`（自动） | 仓库移出监控时提醒，并列出移出的仓库。 |
| `ping`（自动） | 只回复 GitHub。 |

敏感路径包括任意目录下的 `CODEOWNERS`、仓库根目录的 `.github/workflows/` 和 `.github/actions/`，以及根目录或 `scripts/` 下以 `release` 或 `deploy` 命名的目录和脚本（如 `scripts/deploy.sh`）。

普通 Push 和新开或重新打开的 PR 可按十分钟汇总。给此 Worker 绑定名为 `ACTIVITY_DIGEST` 的 Durable Object，类名为本模块导出的 `ActivityDigest`。首次部署该类时在 Wrangler 配置中使用以下绑定和迁移（已有迁移历史时追加一个新的 tag）。

```toml
[[durable_objects.bindings]]
name = "ACTIVITY_DIGEST"
class_name = "ActivityDigest"

[[migrations]]
tag = "add-activity-digest"
new_sqlite_classes = ["ActivityDigest"]
```

未绑定时普通活动直接通知。默认分支和 release、releases、release/*、releases/* 视为关键分支。PR 文件检查通过 GitHub REST API 进行；私有仓库需要 Worker Secret `GITHUB_TOKEN`，对目标仓库授予 Pull requests 读取权限。查询失败会发“文件待核实”提醒。绑定摘要对象后，同一 PR 首次发现敏感文件时即时提醒。规则集或协作者变更缺少判断方向的数据时，提醒人工核实。


## 本地验证

从仓库根目录运行以下命令。四个目标也可单独执行，首次运行静态检查会通过 npm 安装工具。

```sh
make -C telegram-events test coverage complexity mi
```

覆盖率只统计 Worker 源码，要求行、分支和函数覆盖率各超过 50%。每个函数的 McCabe 圈复杂度上限为 10，认知复杂度上限为 15，整个模块的可维护性指数（MI）下限为 30。

## 接入 rsyslog

1. 在签发端用 `openssl rand -hex 32` 生成主密钥，把输出文本作为 Worker Secret `HMAC_SECRET`。将明文环境变量 `ALLOWED_IDENTITY` 配置为每行一个 ID，如 `tokyo-01`。使用不含空白和冒号的 ID。
2. 在签发端运行下面的 Python 命令。提示输入时粘贴主密钥，输出的凭据仅分发到对应机器。可将参数替换为其他 ID。
3. 配置 Durable Object 绑定 `SYSLOG_DIGEST`，指向本 Worker 导出的 `SyslogDigest`。在 Wrangler 配置中追加下面的绑定和迁移，保留已有迁移历史。
4. 安装带 omhttp 的 rsyslog，将 [rsyslog 配置示例](rsyslog.conf.example) 放入 rsyslog 的配置目录并使用 `.conf` 后缀。替换域名和 `ID:TOKEN`，限制配置文件的读取权限，执行 `rsyslogd -N1` 验证后重新加载。请求通过 HTTPS POST 到 `/syslog`。
5. 在一台测试机执行 `logger -p auth.info -t sudo -- "telegram-events test"`。有效记录返回 `200 Queued`，同一来源首条记录入队约 30 秒后发往 Telegram。窗口内按接收顺序排列，超出消息长度或单批 100 条时分批发送，单条过长的正文会截短。发送失败时保留该批并重试，有可能重复送达。

```sh
python3 - tokyo-01 <<'PYTHON'
import getpass, hmac, sys
identity = sys.argv[1]
master = getpass.getpass("HMAC_SECRET: ").encode()
print(identity + ":" + hmac.digest(master, identity.encode(), "sha256").hex())
PYTHON
```

```toml
[[durable_objects.bindings]]
name = "SYSLOG_DIGEST"
class_name = "SyslogDigest"

[[migrations]]
tag = "add-syslog-digest"
new_sqlite_classes = ["SyslogDigest"]
```

GitHub 迁移时将 `gh` 开头的身份加入同一允许列表，用上述命令签发凭据，将冒号后的十六进制文本填入 GitHub App 的 Webhook secret。过渡期间 Worker 同时接受原 `WEBHOOK_SECRET`。确认新签名投递成功后删除旧 Secret。吊销机器时从名单中移除旧 ID，使用新 ID 换发凭据。
