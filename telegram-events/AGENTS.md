# telegram-events 文件分布

| 文件 | 用途 |
| --- | --- |
| [README.md](README.md) | 部署 Worker、配置 GitHub App 和 Telegram、验证投递以及运行本地检查。 |
| [knowledge.md](knowledge.md) | 了解项目目标、设计取舍、演进过程和故障排查记录。 |
| [telegram-events-worker.mjs](telegram-events-worker.mjs) | Worker 入口，负责 Webhook 验签、事件筛选、活动摘要和 Telegram 通知。 |
| [telegram-events-worker.test.mjs](telegram-events-worker.test.mjs) | Worker 的自动化测试。 |
| [Makefile](Makefile) | 提供 test、coverage、complexity 和 mi 四个检查目标。 |
| [.gitignore](.gitignore) | 忽略本地检查工具目录 `.quality-tools/`。 |
| [rsyslog.conf.example](rsyslog.conf.example) | 服务器端过滤和 HTTPS 转发配置示例。 |
| [issue_token.py](issue_token.py) | 在签发端生成 GitHub Webhook secret 或 syslog 凭据。 |
