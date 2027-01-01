# 完整功能清单

本文档是 terminal-1000 的详细功能列表（README 中的精简版对应的完整说明）。
界面截图见 [README](../README.md)，各专题的实现与边界见文末链接。


### 连接管理
- 多协议统一管理：SSH / SFTP / Telnet / 隧道（端口转发）/ VNC / RDP
- 多级分组、收藏、最近、常用视图；按延迟与信息排序
- 批量操作：导出、复制、删除、并发连接
- 连接导入（OpenSSH config 等）

### SSH
- 认证方式：密码、私钥（含口令）、登录凭证引用、keyboard-interactive（含 2FA）
- 自定义认证尝试顺序
- 多跳跳板机链路（逐跳代理与指纹校验）
- 代理：SOCKS4/5、HTTP(S)
- 算法偏好：KEX / Cipher / HostKey / HMAC
- 三层保活：传输层心跳、shell 层保活、转发层退避重连
- X11 转发
- 主机密钥指纹校验（首次确认 + 变更告警）

### 终端
- 多标签、水平/垂直分屏
- 同一连接可多开：默认每次显式连接新建会话标签；设置 → 外观与通用 →「再次打开已连接的会话」可改为切回已有会话
- **kitty 渲染内核**（详见下文[终端渲染内核](#终端渲染内核kitty)）
- Shell Integration：命令块、退出码、当前目录
- 命令补全：语料 + 历史 + 动态变量
- 快捷命令（支持 `${{变量:格式}}` 动态变量）
- 终端显示编码切换（UTF-8 / GBK / Big5 …）
- 可自定义高亮规则（正则 + 颜色 + 优先级）
- 会话日志记录
- 并发广播：一次输入，多台服务器同时执行

### 文件传输
- 图形化 SFTP 浏览器，拖拽上传下载
- 目录递归传输、进度显示、可取消
- 冲突处理与权限管理
- 远端文件在线编辑

### 端口转发
- 本地转发 / 远程转发 / 动态代理（SOCKS5）
- 可视化状态管理与自动重连

### 图形远程桌面
- RDP 与 VNC
- 缩放 / 全屏 / 剪贴板共享 / 只读模式 / 多客户端共享

### 本地终端
- 无需远程连接即可操作本机 Shell
- Bash / Zsh / PowerShell 等
- 与 SSH 终端共享分屏、主题与命令块能力

### 服务器监控
- CPU（逐核）、内存、磁盘（分区级读写）、网络、进程、GPU（NVIDIA / AMD）
- **两种采集通道**，自动选择：
  - **常驻代理**（推荐）：连接成功后询问是否安装。代理是 **Go 语言实现的单文件静态可执行程序**
    （源码 `apps/desktop/agent/main.go`，`CGO_ENABLED=0` 交叉编译 linux/amd64 · arm64 · arm，
    随包压缩内置，**不依赖 Python、glibc 或任何运行时**），安装到远端
    `~/.t1000-monitor/t1000-agent`（约 5 MiB，权限 `700`）。它常驻远端、计数器留在内存里，
    速率是真增量；只监听服务器本机的 `127.0.0.1`（端口由 `-port 0` 交给内核分配），
    桌面端经 **SSH 隧道**（`direct-tcpip`）访问，服务器**不用开任何入站端口**、不用改防火墙。
    每次启动传入随机 token 校验，状态写在 `~/.t1000-monitor/agent-state.json`（`0600`）；
    用 `setsid` / `nohup` 脱离会话启动，日志写 `~/.t1000-monitor/agent.log`；
    空闲 15 分钟自动退出并清理状态文件；面板里「卸载代理」一键停止并删除远端二进制、
    状态与日志等文件，回退脚本模式。版本号记在 `agent.version`，落后时提示升级。
  - **脚本模式**（兼容）：服务器架构没有随包提供（仅 amd64 / arm64 / arm）、你选择不装、
    或代理启动/健康检查失败时自动回退，每拍在远端执行一段随包分发的 shell 脚本。
    功能相同，只是刷新更粗、开销更大。
  - **Windows 服务器**：使用 PowerShell 采集脚本（`collect.ps1`，依赖系统自带 PowerShell 5.1+），
    无需安装 Go 代理或 Python；平台自动探测并缓存。macOS 服务器不在支持范围。
- 卡片可开关，关闭即停止对应采集；采不到数据的卡片会说明原因（没有 GPU 驱动等），不会整块消失

### 安全与数据
- 主密码派生密钥（argon2id）+ AES-256-GCM 加密存储凭证
- 数据本地 SQLite，凭证不上传
- 加密备份导入导出
- 云同步（可选、自建后端、**零知识**：服务端只存密文，密钥不出本机）

### 同步通道的安全模型（TLS）

多端同步默认走**标准 TLS 1.2/1.3 加密通道**（Node 内置 `node:https` / `node:tls`，零 npm 依赖；
详见 [SYNC-SECURE-CHANNEL.md](SYNC-SECURE-CHANNEL.md)），三条不变量：

1. **零知识**：数据在本机用「同步口令」加密后才上传；服务端被攻破也只是密文泄露，
   与备份文件被拿走同级。同步口令与服务端账号口令是两个独立的口令。
2. **SSH 式信任（TOFU）**：服务端首次启用 TLS 时用 openssl 生成自签 X.509 证书
   （`<dataDir>/tls/cert.pem` 可公开、`key.pem` 仅 `0600`）。客户端首次连接在应用内
   **只做 TLS 握手、不发送任何数据**（`inspectServer`），由用户带外核对**证书 SHA-256 指纹**
   （8 组 4 字符，32 个 hex）后钉扎 `{ fingerprint, cert }`（`trustServer`）；
   之后每次连接都校验证书与钉扎一致，不符立即拒绝。
3. **身份变化 ≠ 首次连接**：已钉扎的服务端换了证书时，界面给出的是**常驻的中间人告警**
   （`SERVER_IDENTITY_CHANGED`，附已记录/本次收到两个指纹），而不是"请核对后信任"——
   这两件事被混淆等于引导用户信任攻击者的证书。此路径有端到端验收
   （`scripts/acceptance.mjs` 的 S21）盯防。

TLS 失败**永不退回明文 HTTP**：有退路就有降级攻击。明文 HTTP 仅允许回环地址，
非回环地址的明文请求会被直接拒绝（`PLAINTEXT_NOT_ALLOWED`）。TLS 之上仍是
`/api/v1/*` JSON + Bearer token，路由/鉴权/限流与 HTTP 共用；TLS 端口不采信
`X-Forwarded-For`。

> 早期自研的 TSC/1 加密通道及其冻结测试向量已废弃并移除（历史与边界见安全文档）。

### 自建同步后端

同步是可选功能；不配置就是纯本地应用。要启用时自己跑 `server/`（零依赖纯 JS）：

```bash
cd server && node src/index.js                            # 默认 HTTP 8787（仅回环）
T1000_TLS_ENABLE=1 T1000_TLS_HOST=:: node src/index.js    # 再加 TLS 8788（可公网直连）
```

- 只依赖 Node ≥ 22，无 npm 依赖；数据落本地目录，账号/令牌/密文 blob 三类记录
- TLS 首次启动用 openssl 自动生成自签证书（`<dataDir>/tls/cert.pem`、`key.pem`），
  启动日志打印证书指纹；也可随时用 `node server/src/tls/identity.js --fingerprint` 查看
- 单机部署、反代、端口隔离、systemd 与指纹核对流程见 [SELF-HOSTING.md](SELF-HOSTING.md)
- 安全模型与威胁边界见 [SYNC-SECURE-CHANNEL.md](SYNC-SECURE-CHANNEL.md)

### 扩展
- AI 助手（BYO-key，支持 OpenAI / Anthropic 兼容接口）
  - 命令解释、生成、错误诊断
  - 风险命令黑白名单 + 执行次数上限
- MCP 服务：向外部 AI 客户端暴露受策略约束的工具

### 外观与美化
- 背景可播放：**纯色 / 图片 / 视频 / TS 脚本**
- 三个内置脚本开箱即用：`matrix` 代码雨、`donut` 旋转甜甜圈、`snow` 下雪
- 自带帧率上限与错误围栏；脚本在独立沙箱 Worker（OffscreenCanvas）中运行，无 DOM / IPC / 网络访问；脚本怎么写见 [background-scripts.md](background-scripts.md)
- 毛玻璃与透明度按**本软件的窗口分区**调节（不是通用模板）：
  - **背景**：壁纸自身不透明度 / 壁纸高斯模糊 / 背景遮罩（浅色盖白、深色盖黑）
  - **窗口区域**：主区域（终端 / 文件浏览 / 监控）、侧边栏（图标栏 + 会话列表）
  - **浮层**：弹窗与设置窗口、菜单与命令补全、输入框、代码块与编辑器
  - **质感**：毛玻璃强度、强调色浓度、界面缩放
- 一条硬规则：**一个区域只有一层半透明底色**。底色只画在 `.rail` / `.panel` / `.content`
  三个区域容器上，区域内部再满幅的容器一律透明、靠 1px 边框分层；毛玻璃也只挂在这三处。
  否则 72% 叠 72% 会变成 92%，屏幕上就是「有的地方透、有的地方发白」。
- 终端画布的透明度与「主区域」读同一个值（有壁纸时完全透明、透出主区域那一层），
  所以终端和两侧从机制上不可能再脱节。

---

## 相关文档

- [ARCHITECTURE.md](ARCHITECTURE.md)
- [DEVELOPMENT.md](DEVELOPMENT.md)
- [TERMINAL-RENDERING.md](TERMINAL-RENDERING.md)
- [MONITOR-AGENT.md](MONITOR-AGENT.md)
- [APPEARANCE.md](APPEARANCE.md)
- [SYNC-SECURE-CHANNEL.md](SYNC-SECURE-CHANNEL.md)
- [SELF-HOSTING.md](SELF-HOSTING.md)
- [background-scripts.md](background-scripts.md)
- [ANDROID.md](ANDROID.md)
