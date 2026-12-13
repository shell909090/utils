# telegram-events

Cloudflare Worker 将 GitHub 仓库活动和服务器 syslog 发送到同一个 Telegram 会话。GitHub App 投递到 `POST /github`，rsyslog 通过 HTTPS 投递到 `POST /syslog`。设计背景见 [knowledge.md](knowledge.md)。

## 1. 配置 Worker

用 BotFather 创建 Bot。私聊时先向 Bot 发送 `/start`，群聊时将 Bot 加入群组并授予发言权限。准备 Bot Token 和目标会话的 `chat.id`（群组 ID 保留负号）。

| Worker 配置项 | 类型 | 用途 |
| --- | --- | --- |
| `TG_BOT_TOKEN` | Secret | BotFather 给出的原始 Token |
| `TG_CHAT_ID` | 字符串 | 在 Cloudflare Dashboard 设置的会话 ID。Wrangler 通过 keep_vars 保留此值 |
| `HMAC_SECRET` | Secret | Worker 与签发端共用的主密钥。首次可用 `openssl rand -hex 32` 生成，双方按原始文本使用 |
| `ALLOWED_IDENTITY` | 多行文本 | 每行一个允许的 ID，区分大小写，行首尾不加空格 |
| `GITHUB_TOKEN` | 可选 Secret | 读取私有仓库 PR 的文件和提交列表，授予目标仓库 Pull requests 读取权限 |

例如，下面的允许列表对应一个 GitHub App 和一台服务器。GitHub 身份以小写 `gh` 开头，服务器使用其他 ID。移除一行即可吊销该身份，泄露后用新 ID 换发凭据。

```text
gh-main
tokyo-01
```

部署入口为 [telegram-events-worker.mjs](telegram-events-worker.mjs)。按启用的功能配置 Durable Object。首次部署相应类时在 Wrangler 配置中追加绑定和迁移，已有迁移按原顺序保留。以下是 TOML 示例。

```toml
[[durable_objects.bindings]]
name = "ACTIVITY_DIGEST"
class_name = "ActivityDigest"

[[migrations]]
tag = "add-activity-digest"
new_sqlite_classes = ["ActivityDigest"]
```

```toml
[[durable_objects.bindings]]
name = "SYSLOG_DIGEST"
class_name = "SyslogDigest"

[[migrations]]
tag = "add-syslog-digest"
new_sqlite_classes = ["SyslogDigest"]
```

`SYSLOG_DIGEST` 用于 syslog 的 30 秒聚合。`ACTIVITY_DIGEST` 可选，用于 GitHub 的十分钟摘要和同一 PR 的敏感文件提醒去重。省略它时，普通 Push 和新开或重开的 PR 直接发送。

## 2. 接入 GitHub App

从仓库根目录运行签发命令，按提示输入主密钥。把输出的 64 位十六进制字符串填入 GitHub App 的 **Webhook secret**。主密钥仅保存在签发端和 Worker。

```sh
python3 telegram-events/issue_token.py gh-main
```

在 GitHub App 设置中启用 Webhook，将 URL 设为 `https://<Worker 域名>/github`。Worker 使用允许列表中各个 `gh` 身份的派生密钥验证原始请求体的签名。按下表设置权限和事件，确认 App 安装覆盖目标仓库。组织级规则集还需要组织级 Administration 只读权限。

| 权限位置 | 只读权限 | 勾选的事件 |
| --- | --- | --- |
| Repository permissions | Administration | Branch protection configuration、Branch protection rule、Repository ruleset、Security and analysis |
| Repository permissions | Contents | Push |
| Repository permissions | Pull requests | Pull request |
| Repository permissions | Metadata（默认） | Repository |
| Organization permissions | Members | Member |

权限与事件对应关系见 [GitHub Webhook 文档](https://docs.github.com/en/webhooks/webhook-events-and-payloads)。

在已覆盖的测试仓库推送普通提交，在 **Advanced → Recent Deliveries** 查看响应。`200 OK` 表示即时发送成功，`200 Queued` 表示已入摘要队列。签名有效的 `ping` 返回 `200 Pong`。

## 3. 接入 rsyslog

在签发端为每台服务器运行同一脚本，将输出的完整 `id:token` 仅分发到对应机器。

```sh
python3 telegram-events/issue_token.py tokyo-01
```

每台发送服务器只选一种配置，安装为 `/etc/rsyslog.d/telegram-events.conf`，避免重复投递。

- **omhttp**：使用 [rsyslog-omhttp.conf.example](rsyslog-omhttp.conf.example)。替换 `WORKER_HOST` 和 `Bearer ID:TOKEN` 中的凭据，限制配置文件的读取权限。由模块直接发起 HTTPS 请求。
- **omprog**：使用 [rsyslog-omprog.conf.example](rsyslog-omprog.conf.example)。替换 `WORKER_HOST`，把完整 `id:token` 写入 `/etc/telegram-events.token`，仅授予 rsyslog 运行账号读取权限。在发送服务器上安装 Python 3，从仓库根目录执行以下命令安装转发脚本：

  ```sh
  sudo install -D -m 755 telegram-events/rsyslog_forward.py /usr/local/libexec/telegram-events-forward
  ```

两种配置中的 `WORKER_HOST` 都只填主机名，例如 `telegram-events.shell909090.workers.dev`。

1. 执行 `rsyslogd -N1` 验证配置，再重新加载。rsyslog 和 Worker 均筛选 `sshd-session`、`sudo`、`su`、`unix_chkpwd` 的 info 及以上级别（0–6）。转发时忽略所有来源的 `pam_unix(...)` 消息，以及 `sshd-session` 的 `syslogin_perform_logout:`、`Received disconnect from`、`Unable to negotiate with`、`banner exchange:`。按正文开头匹配，允许前导空白。
2. 执行 `logger -p auth.info -t sudo -- "telegram-events test"`。入队返回 `200 Queued`。每个来源的首条记录开启固定 30 秒窗口，按接收顺序聚合。超过 Telegram 长度或单批 100 条时分批发送，单条过长会截短。

## GitHub 通知条件

关键分支包括默认分支以及 `release`、`releases` 和它们的斜杠子分支。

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

## 排查投递

| 响应 | 检查项 |
| --- | --- |
| 404 / 405 | 路径和 HTTP 方法，两个入口均使用 POST 且路径末尾无斜杠 |
| 401 | 对照允许列表、签发时的 ID 和主密钥。GitHub 检查 Webhook secret 和请求体是否被改写，syslog 检查 Bearer 凭据 |
| 400 | 请求体的 JSON 和事件字段 |
| 500 / 503 | 查看 Worker 日志，检查对应入口的配置。syslog 入队需要 SYSLOG_DIGEST 绑定 |
| 502 / 504 | 即时投递未获 Telegram 成功确认，按 delivery ID 查日志；已入队消息的发送结果查看 Durable Object 日志 |

### Telegram 日志怎么读

- `telegram_fetch_failed` / `telegram_timeout`：看 `kind`、`elapsedMs` 和 `attempt`。分类用于提示排查方向，不是对网络根因的证明。
- `telegram_redirect`：核对请求是否指向标准 Telegram Bot API；不要改成自动跟随重定向。
- `telegram_invalid_response` / `telegram_rejected`：看 `telegramHttpStatus`，以及有值时的 `telegramErrorCode`、`retryAfterSeconds`。Telegram `401` 优先查 Token；`400` 或 `403` 检查 Chat ID、是否已经 `/start`、Bot 是否有发送权限；`429` 等限流窗口过去后再考虑手动重投。

首次 Telegram `fetch` 未取得响应便异常（含超时，已识别的子请求上限除外），或收到 HTTP `5xx` 时，Worker 等待 300 毫秒再试一次，每次限时 4 秒；`4xx` 和重定向不会立即重试。连续失败可修复配置或等待故障恢复后，在 **Recent Deliveries** 中选择失败投递并点击 **Redeliver**；GitHub 不会自动重投。即时通知重试或手动重投可能产生重复通知。

**保密提醒：** Telegram 消息会包含仓库名、分支、提交摘要或 PR 标题。私有仓库只应发到经过授权的会话。排查时只分享日志类别、尝试次数、耗时和状态码等必要信息，不要分享 Secret 或含 Token 的 URL。

## 本地验证

从仓库根目录运行以下命令。四个目标也可单独执行，首次运行静态检查会通过 npm 安装工具。

```sh
make -C telegram-events test coverage complexity mi
```

覆盖率只统计 Worker 源码，要求行、分支和函数覆盖率各超过 50%。每个函数的 McCabe 圈复杂度上限为 10，认知复杂度上限为 15，整个模块的可维护性指数（MI）下限为 30。
