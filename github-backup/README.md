# GitHub 定期备份

这些工具保存可离线读取的 GitHub 核心资源，用于服务不可用时查阅和恢复源码，不负责向其他代码托管服务迁移。

## 备份范围

- Git 镜像：提交历史、分支和可获取的引用。
- Git LFS：通过 `git lfs fetch --all` 下载历史对象；仓库使用 LFS 时，体积可能较大。
- Wiki：单独保存 Git 镜像。GitHub 的 `has_wiki` 只表示功能开启；未创建或无权访问的 Wiki 会警告并写入状态文件，不应视为已完整备份。
- Issue、普通评论、PR 详情、评审、行内评论：保存为 JSON。
- GitHub 托管的正文附件：下载并按内容哈希去重，保存 URL 到文件的索引；不遍历任意外部网站链接。
- Release：保存说明及元数据，**不下载上传文件**。

不包含 Actions 产物、Packages、Discussions 等未列出的数据。每个压缩包是完整快照，没有跨快照去重；附件去重只在对应仓库的快照内生效。JSON 可以离线查看，但不是一键恢复 GitHub 页面或关系的格式。

## 安装

Debian 上安装依赖：

```sh
sudo apt-get install python3 gh git git-lfs 7zip logrotate util-linux
```

确认 `gh`、`git`、`git-lfs`、`7z`、`logrotate` 和 `flock` 可用。从本目录安装三个脚本到同一目录：

```sh
mkdir -p "$HOME/bin" "$HOME/.config/github-backup"
cp github-backup.py github-backup-prune.py github-backup-daily.sh "$HOME/bin/"
python3 - <<'PY'
from pathlib import Path
template = Path('github-backup.logrotate.example').read_text()
target = Path.home() / '.config/github-backup/logrotate.conf'
target.write_text(template.replace('@HOME@', str(Path.home())))
PY
chmod 700 "$HOME/.config/github-backup"
chmod 600 "$HOME/.config/github-backup/logrotate.conf"
```

示例使用 `~/bin`，也可把三个脚本放在其他目录；相应修改 cron 中启动脚本的位置。logrotate 模板中的 `@HOME@` 由安装命令替换为用户目录，不依赖 logrotate 的波浪号展开；它供当前普通用户调用，不应直接放进系统 `/etc/logrotate.d/`。

## 配置与认证

默认配置是 `~/.config/github-backup/config.json`，例如：

```json
{
  "username": "YOUR_USERNAME",
  "dest": "~/github/github-%Y%m%d-%H%M%S.7z",
  "onlyuser": true,
  "ignores": [],
  "zip": true
}
```

`dest` 支持本地时间的 `strftime` 日期格式。`onlyuser: true` 只备份指定用户拥有的仓库；关闭后备份 token 可访问的仓库，并按 owner/name 分目录。`ignores` 接受仓库名或 owner/name。

推荐在运行环境提供 `GH_TOKEN`；也兼容 `GITHUB_TOKEN`。已有配置可以保留 `token` 字段，该字段优先于环境变量。token 必须有权读取目标私有仓库和所需元数据；使用细粒度 token 时确认仓库选择及读取权限。

无需交互式 `gh auth login` 或 `.git-credentials`。脚本使用进程环境中的 gh credential helper，不把 token 拼入克隆 URL，也不改全局 Git 配置。不要把真实配置或 token 提交到 Git。配置中含 token 时：

```sh
chmod 600 "$HOME/.config/github-backup/config.json"
```

cron 不会自动继承交互式终端里的 `GH_TOKEN`，也不应把 token 直接写在 crontab。应由自己的受保护环境加载方式提供，或使用权限为 600 的配置文件。脚本不输出配置，但私有源码、讨论和附件本身仍属敏感数据；生成的 7z **未加密**。

## 手工运行

```sh
python3 "$HOME/bin/github-backup.py"
# 指定另一份配置
python3 "$HOME/bin/github-backup.py" --config /path/to/config.json
# 成功完成并校验压缩包后，再清理该压缩包所在目录
python3 "$HOME/bin/github-backup.py" --prune
```

新压缩包在临时位置生成，通过 `7z t` 后替换目标；下载或校验失败不会覆盖已有目标文件。`zip: false` 保存未压缩目录，可更新已有镜像，但不支持 `--prune`。命令失败会返回非零状态；少数临时网络错误会有限重试，Wiki 不可用则警告。

## 调度与日志

用 `crontab -e` 将 `github-backup.crontab.example` 中的任务合并到自己的 crontab，**不要覆盖已有任务**。默认示例每天 04:48 执行，时间由机器时区决定；根据需要调整。

启动脚本默认读取 `~/.config/github-backup/config.json`，可通过 `GITHUB_BACKUP_CONFIG` 指定其他配置。它先用 logrotate 轮转日志，再运行备份和成功后的清理；锁文件避免多个定时任务重叠。

- 日志：`~/.local/state/github-backup/run.log`。
- 日志轮转：每天一次，保留 7 代并压缩。
- logrotate 配置：`~/.config/github-backup/logrotate.conf`。

真实配置文件及 crontab 需要纳入设备配置备份；通用脚本、模板由本项目管理。锁文件、logrotate 状态及运行日志不需要作为恢复必需配置保存。项目本身也应有 GitHub 以外的副本。

## 快照保留规则

清理取以下日期的并集：最近 7 个自然日（含当天）、最近 5 个周一、最近 12 个月的每月 1 日。同一天多份按修改时间、文件名保留最新一份；某个日期没有备份时，不用其他日期替代。

只处理指定目录内 `github-YYYYMMDD-*.7z` 格式的普通文件；未知名称、非法日期、未来日期、目录和符号链接均忽略。应使用专用备份目录，避免把其他同名格式文件放入其中。

```sh
# 仅预览
python3 "$HOME/bin/github-backup-prune.py" "$HOME/github"
# 真正执行删除
python3 "$HOME/bin/github-backup-prune.py" --apply "$HOME/github"
```

`github-backup.py --prune` 要求压缩模式和上述命名格式；清理目录取本次备份目标的父目录，不固定为 `~/github`。

## 验证与恢复

```sh
7z t /path/to/backup.7z
mkdir restored
7z x /path/to/backup.7z -orestored
git --git-dir=restored/REPOSITORY fsck --full
```

解压后 Git 镜像可直接用于查阅历史或克隆工作副本；Wiki 单独恢复，LFS 对象需保留。附件索引记录原 URL 与本地内容文件的关系。压缩校验不等于业务恢复演练，应定期选择仓库实际验证。

开发时运行离线测试（不读取真实配置或访问 GitHub）：

```sh
python3 -m unittest discover -s github-backup -p 'test_github_backup*.py' -v
```

上述测试命令从项目根目录执行。
