# 服务器监控与远端监控代理

terminal-1000 的服务器监控支持 CPU（逐核）、内存、磁盘（分区级读写）、网络、进程、
GPU（NVIDIA / AMD）。

## 平台支持

- **Linux**：推荐 Go 常驻代理；不可用时回退 POSIX shell 采集脚本（`collect.sh`）。
- **Windows 服务器**（Windows 10 / Server 2016+，通过 OpenSSH 连接）：使用 PowerShell 采集脚本
  （`collect.ps1`，仅依赖系统自带 `powershell.exe` 5.1+），不需要安装 Go 代理、Python 或任何第三方组件。
  平台由 collector 首次采集时自动探测并缓存；脚本安装到 `%USERPROFILE%\\.t1000-monitor\\collect.ps1`，
  版本记录在 `ps.version`（与 Linux 的 `VERSION` 互不冲突）。Windows 采集的指标来源：
  `Win32_PerfFormattedData_*` 性能计数器、`Win32_OperatingSystem` / `Win32_Processor` /
  `Win32_LogicalDisk` 等 CIM 类。首次采集稍慢（约 2~3 秒，含 CIM 冷启动），超时设为 15 秒。
- **macOS 服务器**：不在支持范围。

## 两种采集通道

- **常驻代理**（Linux 推荐）：连接成功后询问是否安装。代理是 **Go 语言实现的单文件静态可执行程序**
  （源码 `apps/desktop/agent/main.go`，`CGO_ENABLED=0` 交叉编译 linux/amd64 · arm64 · arm，
  随包压缩内置，**不依赖 Python、glibc 或任何运行时**），安装到远端
  `~/.t1000-monitor/t1000-agent`（约 5 MiB，权限 `700`）。
  它常驻远端、计数器留在内存里，速率是真增量；只监听服务器本机的 `127.0.0.1`
  （端口由 `-port 0` 交给内核分配），桌面端经 **SSH 隧道**（`direct-tcpip`）访问，
  服务器**不用开任何入站端口**、不用改防火墙。
  每次启动传入随机 token 校验，状态写在 `~/.t1000-monitor/agent-state.json`（`0600`）；
  用 `setsid` / `nohup` 脱离会话启动，日志写 `~/.t1000-monitor/agent.log`；
  空闲 15 分钟自动退出并清理状态文件；面板里「卸载代理」一键停止并删除远端二进制、
  状态与日志等文件，回退脚本模式。版本号记在 `agent.version`，落后时提示升级。
- **脚本模式**（兼容）：服务器架构没有随包提供（仅 amd64 / arm64 / arm）、你选择不装、
  或代理启动/健康检查失败时自动回退，每拍在远端执行一段随包分发的 shell 脚本。
  功能相同，只是刷新更粗、开销更大。

## 卡片与行为

- 卡片可开关，关闭即停止对应采集；采不到数据的卡片会说明原因（没有 GPU 驱动等），不会整块消失
- 采集失败达到阈值会自动暂停，并显示状态
- 代理与脚本模式共用 `~/.t1000-monitor` 目录，但版本文件分开（`agent.version` / `VERSION`）
