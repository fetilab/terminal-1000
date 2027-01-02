# terminal-1000

> 现代跨平台终端与远程连接管理器 —— SSH / SFTP / Telnet / 隧道 / VNC / RDP 统一在一个界面里。

**terminal-1000** 把终端、文件传输、端口转发、图形远程桌面、服务器监控和笔记整合到一个桌面应用，
面向需要管理多台服务器的开发者与运维人员。独立实现、自研协议栈，**GPL-3.0** 开源。

**许可证：[GPL-3.0](LICENSE)** · 当前版本：**v0.6.3** ·
[下载安装包](https://github.com/fetilab/terminal-1000/releases) · [文档索引](#文档)

![terminal-1000 工作区：SSH 终端、SFTP 文件栏与服务器监控](docs/screenshots/workspace-monitor.png)

## 界面预览

| 连接中心 | 笔记与 Markdown 编辑 |
| --- | --- |
| ![连接中心](docs/screenshots/connections.png) | ![笔记](docs/screenshots/notes.png) |
| **同步与 TLS** | **工具** |
| ![同步与 TLS](docs/screenshots/settings-tls.png) | ![工具](docs/screenshots/tools.png) |

## 功能亮点

### 连接与终端
- 协议：SSH / SFTP / Telnet / 隧道（端口转发）/ VNC / RDP / 串口
- 多级分组、收藏、最近、常用；按状态与延迟排序；批量操作；导入 OpenSSH 配置
- 多标签与水平/垂直分屏；**kitty VT 内核 + WebGL2 渲染器**（可回退 xterm.js）
- Shell Integration：命令块、退出码与当前目录
- 命令补全、快捷命令（支持动态变量）、自定义高亮、会话日志、并发广播
- 多跳跳板机、SOCKS4/5 与 HTTP(S) 代理、跳板代理链、主机指纹校验

### 文件传输与端口转发
- 图形化 SFTP 浏览器：拖拽上传下载、递归目录、进度、取消、冲突策略、权限管理
- 远端文件在线编辑与写回
- 本地转发 `-L` / 远程转发 `-R` / 动态代理 SOCKS5 `-D`，可视化管理与自动重连

### 远程桌面与本地终端
- RDP 与 VNC：缩放 / 全屏 / 剪贴板 / 只读模式 / 多客户端共享
- 本地终端：无需远程连接直接使用本机 Shell，与 SSH 终端共享主题、分屏与命令块

### 服务器监控
- CPU（逐核）、内存、磁盘、网络、进程、GPU
- Linux 使用 **Go 单文件静态监控代理**（不依赖 Python/glibc），经 SSH 隧道访问，无需开放入站端口；
  不可用时可回退 shell 脚本采集。Windows 服务器使用内置 **PowerShell 脚本**采集。
  详见 [docs/MONITOR-AGENT.md](docs/MONITOR-AGENT.md)

### 扩展与效率
- **AI 助手**（自带 API Key，OpenAI / Anthropic 兼容）：命令解释、生成、错误诊断与风险护栏
- **MCP 服务**：向外部 AI 客户端暴露受策略约束的工具
- **笔记**：Markdown 编辑与预览、标签、收藏、回收站，可关联连接/分组
- 密码生成器、离线命令手册、全局搜索

### 安全与隐私
- 主密码派生密钥 + AES-256-GCM 加密存储凭据，数据本地 SQLite，凭证不上传
- 加密备份导入导出
- 可选的**零知识云同步**：服务端只存密文；默认走 **TLS 加密通道**并钉扎服务端证书指纹。
  详见 [docs/SYNC-SECURE-CHANNEL.md](docs/SYNC-SECURE-CHANNEL.md) 与
  [docs/SELF-HOSTING.md](docs/SELF-HOSTING.md)
- 动态背景 TS 脚本运行在独立 Worker 沙箱中（无 DOM / IPC / 网络访问）

### 外观与美化
- 浅色 / 深色主题与多套配色预设
- 背景支持纯色 / 图片 / 视频 / TS 脚本（内置 `matrix`、`donut`、`snow`）
- 毛玻璃、区域透明度与界面缩放分区调节；详见 [docs/APPEARANCE.md](docs/APPEARANCE.md)

## 自建同步后端

不想把同步数据交给第三方云？**部署手册：[docs/SELF-HOSTING.md](docs/SELF-HOSTING.md)**

同步后端零 npm 依赖，一台装有 Node ≥ 22 的机器 5 分钟即可跑起来：
TLS 加密端口公网直连（无需域名与 CA 证书，客户端钉扎证书指纹）、服务端只存密文（零知识）、
systemd 常驻。部署、防火墙、备份回滚与故障排查见完整指南。

## 下载与安装

全部安装包在本仓库的 [Releases](https://github.com/fetilab/terminal-1000/releases) 提供，
也可以从源码构建：

| 格式 | 适用 | 安装 |
|---|---|---|
| `.deb` | Debian / Ubuntu 及衍生 | `sudo apt install ./terminal-1000_0.6.3_amd64.deb` |
| `.rpm` | Fedora / openSUSE / RHEL 系 | `sudo dnf install ./terminal-1000-0.6.3.x86_64.rpm` |
| `.pacman` | Arch / Manjaro | `sudo pacman -U terminal-1000-0.6.3.pacman` |
| `.AppImage` | 任意发行版 | `chmod +x` 后直接运行 |
| `.flatpak` | 支持 Flatpak 的环境 | `flatpak install ./terminal-1000-0.6.3-x86_64.flatpak` |
| `.exe` | Windows 10+ | NSIS 安装器 |
| `.apk` | Android 平板（ARM / x86_64） | 见 [docs/ANDROID.md](docs/ANDROID.md) |

每个版本都附 `SHA256SUMS.txt`，下载后可 `sha256sum -c` 自校验。
升级/覆盖安装不会丢失数据（数据在系统配置目录，不在安装目录内）。

**系统要求**：Linux x86-64 / Windows 10+ / Android 平板（横屏，API 26+）。
首次启动会要求设置主密码，用于加密本机保存的服务器凭证。

## 快速开始

1. 下载对应安装包并安装（或见 [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) 从源码构建）
2. 首次启动设置主密码
3. 在「连接中心」新建连接，或从 `~/.ssh/config` 导入；双击连接即可打开终端
4. 终端、文件栏、监控栏可在同一工作区同时打开

## 项目性质声明

terminal-1000 是一个**独立实现**的开源项目。它**不是**任何商业软件的衍生作品：

- 本项目不包含、不复制、不链接任何第三方专有软件的代码、二进制、图标、插画或文案
- 项目的功能范围参考了同类工具的公开文档与用户可见行为，**实现全部自主完成**
- 与本项目功能相近的任何商业产品**均无关联、未获其授权、也不为其背书**；反之亦然

## 文档

| 文档 | 内容 |
| --- | --- |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | 进程边界、IPC 契约、服务分层 |
| [docs/FEATURES.md](docs/FEATURES.md) | 完整功能清单（详细版） |
| [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) | 开发、类型检查、整机验收、打包、目录结构、数据位置 |
| [docs/TERMINAL-RENDERING.md](docs/TERMINAL-RENDERING.md) | 终端渲染内核（kitty）实现细节 |
| [docs/MONITOR-AGENT.md](docs/MONITOR-AGENT.md) | 服务器监控与 Go 常驻代理 |
| [docs/APPEARANCE.md](docs/APPEARANCE.md) | 外观、背景、毛玻璃与透明度 |
| [docs/background-scripts.md](docs/background-scripts.md) | 动态背景 TS 脚本开发指南 |
| [docs/SYNC-SECURE-CHANNEL.md](docs/SYNC-SECURE-CHANNEL.md) | 同步通道安全模型（TLS）与威胁边界 |
| [docs/SELF-HOSTING.md](docs/SELF-HOSTING.md) | 自建同步后端部署手册 |
| [docs/ANDROID.md](docs/ANDROID.md) | Android 平板版说明 |
| [docs/PERFORMANCE-GOALS.md](docs/PERFORMANCE-GOALS.md) | 性能目标 |
| [docs/RDP-HANDOFF.md](docs/RDP-HANDOFF.md) | RDP 协议栈开发记录 |
| [docs/SECURITY.md](docs/SECURITY.md) | 安全模型、已知边界与漏洞报告 |
| [docs/CHANGELOG.md](docs/CHANGELOG.md) | 变更记录 |
| [docs/CONTRIBUTING.md](docs/CONTRIBUTING.md) | 贡献指南 |
| [docs/CODE_OF_CONDUCT.md](docs/CODE_OF_CONDUCT.md) | 行为准则 |

## 贡献

欢迎提交 Issue 与 Pull Request。提交前请确保：

1. `pnpm typecheck` 与 `pnpm test` 通过
2. 新增功能附带测试或可复现的验证步骤
3. **不要**引入任何第三方的专有代码、二进制或未明确许可的语料资源
4. 新文件使用项目的许可证头（见 [docs/CONTRIBUTING.md](docs/CONTRIBUTING.md)）
5. 修复类提交在信息里写清「现象 → 根因」

所有贡献默认以 GPL-3.0 授权。

## 许可证

本项目以 **GNU General Public License v3.0** 发布，全文见 [LICENSE](LICENSE)。
