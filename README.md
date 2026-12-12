# utils

常用脚本和工具清单。根目录的 [Makefile](Makefile) 提供部分命令和 Bash 配置的安装入口。

## 备份与系统运维

| 工具 | 用途 |
| --- | --- |
| [github-backup](github-backup/README.md) | 定期备份 GitHub 仓库、Git LFS 对象和相关数据，附定时任务和旧备份清理脚本。 |
| [telegram-events](telegram-events/README.md) | 通过 Cloudflare Worker 接收 GitHub Webhook 和服务器 syslog，向 Telegram 发送告警和摘要。 |
| [backup.sh](backup.sh) | 通过 SSH 备份远端主机文件并生成加密归档。 |
| [7z](7z/README.md) | 批量打包、加密、解包和签名文件。 |
| [uft](uft/) | 扫描本地目录或 rclone 远端，建立文件索引并搜索、查重。 |
| [wg](wg/) | 管理 WireGuard 配置并查看连接状态。 |
| [chnroutes](chnroutes/) | 根据 APNIC 等数据生成和合并中国 IP 网段列表。 |
| [scandeb](scandeb) | 扫描 Debian 软件包，生成软件源索引和签名。 |
| [cve](cve/) | 查询并筛选 CVE 漏洞信息。 |
| [gauth](gauth)、[kp2pass](kp2pass) | 生成一次性验证码，将 KeePass 条目导入 pass。 |
| [init.sh](init.sh)、[fabfile.py](fabfile.py) | 初始化主机，通过 Fabric 执行远程升级和公钥配置。 |

## 文档、媒体与数据

| 工具 | 用途 |
| --- | --- |
| [ai](ai/) | 调用 AI 服务进行问答、代码补全、文档摘要、转录和字幕翻译。 |
| [comic-ocr](comic-ocr/) | 识别和翻译漫画图片中的文字。 |
| [livephoto](livephoto/) | 制作小米动态照片。 |
| [md2slide](md2slide) | 使用仓库内的模板和 [reveal.js 资源](reveal/) 将 Markdown 转为 HTML 幻灯片。 |
| [srt.py](srt.py)、[watermark.py](watermark.py) | 处理 SRT 字幕、为图片添加水印。 |
| [cedict.py](cedict.py)、[dictcn.py](dictcn.py) | 处理 CEDICT 词典数据、查询海词词典。 |
| [crawlers](crawlers/README.md)、[selector](selector/) | 抓取图片和相册，使用选择器从页面中提取内容。 |
| [bm.py](bm.py) | 解析书签并清理重复条目。 |
| [car](car/) | 绘制倒车入库、侧方停车等车辆运动轨迹。 |

## 开发与命令行

| 工具 | 用途 |
| --- | --- |
| [gitver](gitver) | 根据 Git 标签和提交历史生成版本号和变更信息。 |
| [packpy](packpy) | 打包 Python 程序。 |
| [render](render/) | 根据数据文件渲染模板。 |
| [ansi2html](ansi2html) | 将带 ANSI 转义序列的终端输出转换为 HTML。 |
| [bash_aliases](bash_aliases)、[bash_funces](bash_funces) | 常用 Bash 别名和函数。 |
| [archive](archive/) | 归档的 Anki、下载及系统配置等历史脚本。 |
