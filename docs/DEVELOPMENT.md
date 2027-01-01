# 开发、构建与打包

本文档收录 terminal-1000 的开发环境、测试、打包、目录结构与数据存放位置。
项目整体分层与 IPC 契约见 [ARCHITECTURE.md](../ARCHITECTURE.md)；Linux 打包的
rpm/pacman 环境细节与已知陷阱见 [HANDOFF.md](../HANDOFF.md)。

## 技术栈

Electron · React · TypeScript · xterm.js · ssh2 · node-pty · better-sqlite3 · Monaco · Go（远端监控代理）

## 目录结构

```
terminal-1000/
├── apps/desktop/            Electron 应用（唯一可执行产物）
│   ├── src/main/            主进程：IPC 路由 + 各业务服务（ssh / sftp / pty / store …）
│   ├── src/preload/         contextBridge 暴露的 API
│   ├── src/renderer/src/    React 界面（app / features / components / styles / theme）
│   ├── agent/               远端监控代理（Go 单文件静态二进制，build.sh 交叉编译）
│   ├── build/               打包资源：图标、desktop 文件、flatpak / pacman 元数据
│   ├── vendor/              内置第三方运行时（kitty-vt-wasm）
│   └── scripts/             应用级构建与验收脚本
├── packages/shared/         全局类型与 IPC 契约（冻结，改动需评估影响）
├── server/                  可选的同步后端（零依赖纯 JS，含 test/）
├── scripts/                 仓库级脚本：六格式打包、发布、SSH 测试主机
└── docs/                    工程文档：同步协议、部署、性能目标、背景脚本指南
```

构建产物 `out/`、`release/` 与依赖 `node_modules/` 不入库。更细的分层与模块边界见
[ARCHITECTURE.md](../ARCHITECTURE.md)。

## 开发

```bash
# 需要 Node >= 22 与 pnpm
corepack enable
pnpm install
pnpm dev        # 启动开发模式
pnpm build      # 构建
pnpm typecheck  # 类型检查
pnpm test       # 单元测试（1800+ 项）
```

原生模块（node-pty / better-sqlite3 / argon2）需针对 Electron ABI 重编译，`pnpm install` 后会自动执行。

### 整机验收

本项目有一条**对真实运行应用**的整机验收（通过 CDP 驱动真实 Electron，不是 mock），
当前 32 通过 / 0 失败 / 4 跳过（跳过原因在脚本里逐条写明）：

```bash
cd apps/desktop
Xvfb :75 -screen 0 1280x800x24 &           # 无头环境需要 X
pnpm build && DISPLAY=:75 node scripts/acceptance.mjs
```

另有针对真实 SSH 测试主机的门控测试（`scripts/ssh-test-host.mjs`）与
同步加密通道的真机验收（需部署后端），VNC/RDP 有进程内协议夹具覆盖、不依赖外部机器。
验收脚本设置 `T1000_TEST_HOOK=1`，自动使用一次性数据目录，不会读写真实的 `~/.config/terminal-1000`。

## 打包

```bash
cd apps/desktop
pnpm dist                        # 默认：deb + AppImage
pnpm exec electron-builder --linux rpm pacman flatpak   # 其余 Linux 目标
```

Windows 包需在 **Windows 主机**上构建（原生模块走 win32 prebuild，不需要 WSL）：

```powershell
cd apps\desktop
pnpm build
pnpm exec electron-builder --win nsis -c.win.signAndEditExecutable=true -c.win.icon=build/icon.png
```

> `-c.win.signAndEditExecutable=true` 嵌入图标与版本信息（exe / 快捷方式不再是 Electron
> 原版图标）。配置里默认为 `false` 是留给 wine 交叉构建的，原生构建请显式覆盖。
> 原生二进制过滤在 `electron-builder.yml` 按 `linux.files` / `win.files` 分平台配置 ——
> 改动过滤规则时务必两段同步检查，否则包里会缺 `.node` 文件、应用启动即崩。
> 注意 rpm 构建依赖 fpm 1.9.3，它与 rpm ≥ 4.20 的 rpmbuild 不兼容，
> 需要把 `rpmbuild` 钉在 4.x 旧版（本机的垫片方案见 HANDOFF.md）。
>
> 全部产物输出在 `apps/desktop/release/`。

## 数据存放位置

所有持久化数据都在**系统配置目录**，不在安装目录里 —— 升级 / 覆盖安装只替换程序文件，
不会碰这些数据；卸载也不会自动删除。

| 平台 | 路径 |
|---|---|
| Linux | `~/.config/terminal-1000/`（Flatpak：`~/.var/app/io.github.terminal1000/config/terminal-1000/`） |
| Windows | `%APPDATA%\terminal-1000\` |
| macOS | `~/Library/Application Support/terminal-1000/` |

目录内主要有：

| 条目 | 内容 |
|---|---|
| `local-store.db` | 连接、分组、设置、笔记、快捷命令、布局（凭据字段加密） |
| `notes/`、`session-log/`、`backups/`、`backgrounds/`、`logs/` | 笔记附件、会话录制、每日备份、背景图、运行日志 |
| `known-hosts.json`、`window-bounds.json` | 主机指纹（TOFU）、窗口位置与大小 |
| `migration.json` | 若发生过旧目录迁移，这里记录来源目录与迁移项 |

几点约定：

- 目录名**固定**为 `terminal-1000`，不随应用显示名变化 —— 改名不搬家，避免"设置凭空消失"。
- 目录**不会**落在安装目录内；若运行环境让系统配置目录指向安装目录，启动时会强制改到
  安全位置并写日志。
- 备份与迁移都是**复制**语义：识别到旧位置的数据时复制到新位置，**原目录保留**，
  确认无误后可自行删除。
- 设置 → 应用 → **存储位置** 里可以直接看到当前实际使用的路径，并一键打开。
