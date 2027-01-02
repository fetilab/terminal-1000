# 变更日志

本项目遵循 [语义化版本](https://semver.org/lang/zh-CN/)，变更记录按
[Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 组织。

关于本日志的一个约定：**修复类条目会尽量写清"现象 → 根因"**，而不只写
"修复了 X 的问题"。因为这个项目里有一批缺陷属于"看起来正常、实际从未生效"，
把根因写下来，比写"已修复"对后来者有用得多。

## [0.6.3] - 2027-01-02

### 修复

**存储与安全 → 主密码输入框与「取消 / 解锁」按钮贴在一起**：按钮行补上 14px 上间距并垂直居中。

## [0.6.2] - 2027-01-02

### 修复

**工具 → SSH 密钥页左侧贴边**：滚动容器补上与「密码生成器」一致的 18px 内边距，左侧留白对齐。

## [0.6.1] - 2027-01-02

### 变更

**SSH 密钥管理移至「工具」栏**：密钥生成/导入、凭证库、已知主机指纹从「设置 → SSH 密钥」迁到「工具 → SSH 密钥」，设置中不再重复显示；连接时仍可在凭证里选择已保存的密钥。

## [0.6.0] - 2027-01-02

### 新增

**串口连接**：新增「串口」协议，支持端口枚举 / 手动路径、波特率（含自定义）、数据位 / 校验 / 停止位、流控（RTS/CTS、XON/XOFF）、终端编码（UTF-8/GBK/GB18030/Big5/Latin-1）与本地回显；复用终端内核/录制/广播/Shell Integration。

**SSH 密钥管理器**：设置新增「SSH 密钥」分区——生成 ed25519 / rsa(2048/3072/4096) 密钥、公钥/私钥复制、导入密钥、已保存凭证列表与删除、known_hosts 指纹列表与忘记。新增 ssh.generateKeyPair / listKnownHosts / forgetKnownHost 与 store.deleteCredential IPC。

**VNC ZRLE 与本地光标**：VNC 客户端声明并解码 ZRLE（跨矩形共享 DEFLATE 流、solid/palette/RLE/raw、palette RLE），真实 TigerVNC 确认使用 ZRLE；声明 Cursor(-239)/CursorPos(-240) 伪编码，VncViewer 本地渲染远端光标形状。

**监控历史曲线与阈值告警**：每个会话维护 CPU/内存/磁盘/网络历史环形缓冲，新增 monitor.getHistory；监控面板显示四条 sparkline 曲线，顶部齿轮可配置告警阈值，超阈值时合并弹系统通知。

**会话录制增强**：新增「新会话自动开始录制」与录制保留天数清理；录制列表支持导出 asciinema v2 `.cast` 文件。

**断线自动重连**：SSH / Telnet / 串口 / VNC / RDP 意外断开（且此前已就绪）时自动按 1s/2s/4s 退避重连，最多 3 次，原地复用标签页；可在设置关闭。

**多窗口**：新增 app.newWindow IPC、托盘菜单「新建窗口」、默认快捷键 Ctrl+Shift+N、设置 → 维护面板按钮。

**诊断包导出**：设置 → 维护面板可导出 JSON 诊断包（环境信息、脱敏后的设置、最近日志尾部），机密字段一律替换为 ***。

**更新检查与下载校验**：默认更新源改为 GitHub Releases API（保留 T1000_UPDATE_URL 覆盖）；解析 stable/beta 通道、资产列表；新增 update.download 按平台下载对应安装包并校验 SHA256SUMS（失败清理临时文件、不自动安装）；维护面板新增检查/下载/打开发布页按钮。

**SSH ForwardAgent / IdentitiesOnly**：连接表单新增开关，ssh2 配置支持 agent 转发与仅使用显式私钥；OpenSSH 导入不再静默丢弃这两个字段。

### 修复

**ForwardAgent 导入静默丢失**、**IdentitiesOnly 未映射**、**更新源永远未配置** 等审计问题已修复。

**本地终端首次打开的提示符错位/碎字符**：kitty 引擎加载期间 shell 已按默认 80×24 打印提示符，终端就绪后未把真实列宽同步回 PTY，提示符被按错误列宽排版。现在终端就绪后主动同步初始尺寸，并对本机终端首帧输出做门控后重绘，提示符干净一致；窄窗口下侧栏会自适应让位，终端始终保留可读宽度。

**统一本地/远端监控 CPU 卡片 UI**：CPU 卡片结构与样式完全一致，温度信息移入系统卡片的「CPU 温度」行，本机终端不再显示无效的「安装代理」按钮。

## [0.5.10] - 2027-01-01

### 修复

**RDP/VNC 高度塌陷与动态缩放回环**：远端视图根节点原来没有铺满 `.term-slot`，高度由
画布内容反推；动态改分辨率时画布变化又反过来改容器高度，形成反馈环（VNC 被压成
1922×320、下方出现大块空白背景）。现在 `.vnc` / `.rdp` 绝对铺满槽位，舞台尺寸只由
窗口/布局决定，动态分辨率只跟着舞台尺寸走，不再抖动。

**移除多层顶栏与底部状态条**：RDP/VNC 隐藏中间那层重复的连接工具栏，只保留标签栏 +
一行远端工具栏（标题、状态、地址、分辨率/帧率、操作按钮、全屏）；删除底部
“点击画面后键盘生效 / 自研 RDP 协议栈 / 鼠标键盘已转发 / 缩放置顶”状态条。
舞台底色统一为黑色，固定分辨率时留黑边而不是露出应用背景。

## [0.5.9] - 2027-01-01

### 修复与新增

**自适应缩放改为双边界 contain**：RDP/VNC 画布按容器宽高同时约束，取更紧的一条边
等比缩放，完整显示整个远端桌面，不再出现只按宽度缩放导致的上下/左右裁剪；
原始尺寸模式仍可切换，全屏和普通窗口共用同一算法。

**全屏与顶部悬浮工具栏**：RDP/VNC 工具栏最右侧新增全屏按钮；全屏时屏幕正上方
居中显示悬浮工具栏，提供退出全屏及各自常用工具（RDP：Ctrl+Alt+Del、适应/原始、
键盘捕获、剪贴板、刷新；VNC：适应/原始、刷新画面、取回剪贴板）。

**RDP/VNC 分辨率设置与动态协商**：连接设置的显示区新增分辨率模式（自适应/固定）
与分辨率选择：当前屏幕、屏幕 1/2、屏幕 1/3、常见标准分辨率（1080p/900p/768p/800p/720p）
及自定义宽高。固定分辨率会在握手/连接时请求该尺寸；自适应模式在协议支持时随窗口/
全屏动态改远端分辨率（RDP DisplayControl，VNC ExtendedDesktopSize + SetDesktopSize），
不支持时回退为等比完整显示。

## [0.5.8] - 2027-01-01

### 修复

**VNC 滚轮不可用**：新增 `vnc.sendWheel` IPC 与处理；按 RFB 约定把滚轮编码成
PointerEvent 的 button4(bit3=8)/button5(bit4=16) 并连发“按下 + 释放”。VncViewer 用
非被动原生 wheel 监听阻止外层滚动后转交远端，兼容 viewOnly 门控。

**RDP 自适应缩放与 VNC 不一致**：RDP fit 模式由仅缩小（maxWidth/maxHeight）改为与
VNC 默认 scaleViewport 一致的 `width:100%; height:auto` 等比缩放（支持放大/缩小），
并给 `.rdp-stage` 加 pixelated 像素化渲染。

## [0.5.7] - 2027-01-01

### 修复

**重启解锁后首次连接 VNC 会认证失败（看起来像 VNC 密码被重置）**：本地库锁定时
加载的连接对象里 `password` 是 `__LOCKED__` 掩码；解锁后立即连接时渲染层仍拿着这份
旧缓存。RDP/SSH/Telnet 在主进程有 `withFreshSecrets` 按 id 回库取权威明文，但 VNC
域漏了这层，结果把 `__LOCKED__` 当作 VNC 密码发出，TigerVNC 返回 Authentication
failed。已在 VNC connect handler 补上 `withFreshSecrets`，并在渲染层 store.connectTo
解锁后重新 `getConnection` 取最新记录；新增 VNC 凭据保鲜单测。

## [0.5.6] - 2027-01-01

### 修复

**VNC 带画质/压缩档位时连接被服务端立即断开**：TigerVNC 的 QualityLevel0..9
（-32..-23）与 CompressLevel0..9（-256..-247）是单值伪编码，旧实现误按「伪编码 +
4 字节参数」发送。默认连接带 `qualityLevel=6/compressionLevel=2` 时，SetEncodings
多出 8 字节，后续 FramebufferUpdateRequest 被服务端误读为 QEMU 子消息 255
（Unknown QEMU submessage type 255）并立即断开，表现为无限加载/连不上。已按 TigerVNC
官方 encodings.h 修正编码号，更新夹具与单测；真实 TigerVNC 实测可正常接收 41 帧。

## [0.5.5] - 2027-01-01

### 修复

**VNC 首次连接可能卡在“连接中”/空白**：`VNC_STATE(ready)` 与首帧可能在 `VncViewer`
订阅之前就发出；静态桌面随后没有新帧，界面会一直停在连接中且 0 帧。现在 
`VncViewer` 订阅后调用新增的 `vnc.refresh` IPC 补查状态并强制请求一次非增量整屏，
`VNC_FRAME`/`VNC_STATE` 兜底置为 ready，首帧立即刷新工具栏帧数。另将测试服务器
TigerVNC 改到默认端口 5900（display :2，仅 IPv4），与客户端默认端口一致。

## [0.5.4] - 2027-01-01

### 修复

**RDP 连接成功后界面一直停在“连接中”**：`RDP_STATE(ready)` / `RDP_READY` 事件在
`rdp.connect` IPC 返回 sessionId 之前就发出，RDP 视图开始订阅时已经错过，导致外层连接
状态已“已连接”、内层 RDP 工具栏仍显示“连接中”并遮住已正常绘制的画布。现在 RdpView
同步 store 中 tab 的权威状态，并在收到首帧/统计/READY 事件时兜底置为 ready。

## [0.5.3] - 2027-01-01

### 修复

**RDP 画面花屏 / 横向撕裂（0.5.2 回归）**：RDP 32bpp 压缩 planar 位图的行序是自下而上，
decodePlanar 之前按自上而下输出；xrdp 会把整屏切成 3 行高的横条发送，于是每条内部的
3 行被倒序，图标、文字和面板全部撕裂错位。现在 decodePlanar 显式接收行翻转参数，
decodeBitmap 按 bottomUp 传入；已补非对称 1×2 像素测试，并在真实 xrdp 上验证客户端
画布与服务器 X 截图逐像素一致（MAE 约 5.4e-05）。

## [0.5.2] - 2027-01-01

### 修复

- **RDP 剪贴板本地→远端被误判为协议未通**：Windows e2e 的远端 PowerShell/SSH 调用使用
  `execFileSync`，阻塞测试进程的事件循环，使 RdpClient 无法响应 rdpclip 的
  `FORMAT_DATA_REQUEST`。改为异步 `execFile` 后，xrdp 0.10.1 真服务端上双向文本剪贴板
  实测通过。

### 新增

- **RDP/VNC 剪贴板自动双向同步**：渲染层共享轮询器 `lib/clipboardSync.ts`（500ms 合并 +
  remote 回写防回声），会话层 hook `useSessionClipboardSync`；VNC 域新增
  `sendClipboard` IPC 与连接的 `clipboardShare` 开关（默认开启），RDP/VNC 远端剪贴板
  文本自动写入本机系统剪贴板，本机变化自动声明给远端。

### 性能

- **RDP 位图解码**：32/24bpp 展开改用 Uint32Array 整像素写入；planar 解码用 Uint32 批量
  初始化 alpha，行内偏移增量计算；位图数据不再额外 Buffer 拷贝；渲染器按尺寸复用
  ImageData；统计数字按 ~4Hz 节流上屏。
- **RDP 帧率验证**：xrdp 0.10.1（xorgxrdp）服务端自身整屏更新约 25–34 次/秒（其单 capture
  buffer 的已知限制，并非客户端瓶颈）；125Hz 全屏动画源下客户端主进程+解码实测可处理
  174.7 帧事件/秒（解码约占 13% CPU）。真实 Electron 应用 + FreeRDP shadow 高帧率服务端
  实测：主进程→渲染层 159.9 帧/秒，100Hz 显示器上渲染 rAF 满帧 100.2Hz，4 秒 16640 块
  位图 putImageData 仅 44ms，画布采样颜色与 alpha 正确。
- **VNC 跨进程与解码重构**：桌面 Electron 走二进制帧 IPC；主进程只扫描并转发 Hextile/Raw
  线缆矩形，由渲染层用共享纯 JS 解码器直接解码进复用的 ImageData。xanim 全屏动画 4 秒内
  跨进程数据从 843MB 降到 2.63MB，主进程处理 123.5 帧/秒仅占约 4% CPU；新增完整帧合并，
  丢弃被后续整屏帧覆盖的排队帧；旧版 Node/Android base64 路径保持兼容。
- **VNC 解码/渲染**：请求像素格式与 RGBA 对齐（redShift=0/greenShift=8/blueShift=16），
  去掉整屏 B/R 换位；Hextile 32bpp 逐像素写入 + Uint32 alpha，避免逐像素 Buffer.copy；
  接收缓冲按容量增长复用；渲染层按尺寸复用 ImageData、统计上屏按 ~4Hz 节流，并在工具栏
  显示实时渲染 fps。真实 100Hz 显示器实测渲染约 95.8 帧/秒（rAF 100.5Hz）；无 vsync 上限
  时渲染层 124.9 帧/秒。测试服务器 TigerVNC 的 FrameRate 调到 120，避免服务端默认 60
  上限掩盖客户端能力。

## [0.5.1] - 2027-01-01

### 新增

- **同一连接再次打开的行为可选**：设置 → 外观与通用新增「再次打开已连接的会话」，
  默认 **新建会话标签**（同一台主机可同时开多个终端）；可切换为「切到已有会话」
  （若已有连接中或已连接的标签则直接聚焦，不再新建）。对应设置路径
  `app.reopenBehavior`（`new-tab` / `focus-existing`）。

### 修复

- **Linux 服务器 SFTP 路径显示成双斜杠根目录**（如 `//home/user`）。
  根因：面包屑把根段标签 `/` 与它右侧的分隔符 `/` 都渲染了出来。现在根段之后
  不再输出分隔符，路径显示为 `/home/user`。
- **双击「连接」按钮一次打开两个会话**：按钮双击会触发两次 click，分别发起一次连接。
  现在忽略同一次多击手势的后续 click（`event.detail > 1`），一次手势只打开一个会话。

## [0.5.0] - 2027-01-01

### 新增

- **同步通道改用标准 TLS**（服务端与客户端）：移除自研 TSC/1 加密协议，服务端用
  `node:https` 提供 TLS 8788 独立端口（首次启动自动生成自签证书，客户端 TOFU 钉扎证书
  SHA-256 指纹），客户端 `probeServer`/`tlsRequest` 严格校验证书与钉扎，TLS 失败绝不回退
  明文 HTTP；旧 `transport: 'tsc1'` 设置自动迁移，旧 pin 视为未钉扎。新增证书指纹查看命令
  `node server/src/tls/identity.js --fingerprint`。
- **动态背景脚本沙箱**：TS 脚本迁移到独立 Web Worker + OffscreenCanvas 执行，隔离 window /
  document / preload / IPC / 网络（fetch/XHR/WebSocket/eval/new Function 等被禁用），
  连续失败 30 次自动停机；没有主线程回退。
- **本地终端性能监控**：本地 PTY 会话可用监控面板（本机 exec 采集脚本，走脚本模式），
  打开本地终端即自动展开监控。
- **Windows 服务器监控**：使用 PowerShell 采集脚本（`collect.ps1`，依赖系统自带 PowerShell 5.1+，
  零第三方依赖），平台自动探测并缓存；Windows 跳过 Go 代理，命令用 `-EncodedCommand` 分片
  下发，版本文件 `ps.version` 与 Linux 的 `VERSION` 独立共存。
- **README 改版与文档重整**：README 增加真实界面截图与文档索引，技术细节移入 `docs/`
  （DEVELOPMENT、TERMINAL-RENDERING、MONITOR-AGENT、APPEARANCE、FEATURES 等）；
  根目录仅保留 README.md，其余文档移入 `docs/`，删除临时交接文档 HANDOFF.md。

### 修复

- **验收脚本污染真实用户数据目录**：`acceptance.mjs` 之前没有设置 `T1000_TEST_HOOK=1`，
  会读写真实 `~/.config/terminal-1000`；现在验收使用一次性隔离目录。
- **清理废弃的 Python 监控代理源码**：`monitor/agent-source.ts` 中已无人引用的
  Python 3 代理代码（约 776 行）删除，只保留与 Go 代理一致的路径/版本常量与注释。

### 变更

- 文档：自建同步后端指南（`docs/SELF-HOSTING.md`）按 TLS 直连路线重写，补齐部署、
  systemd、防火墙、反代、客户端指纹钉扎、备份回滚与故障排查。

## [0.4.0] - 2026-12-24

### 修复

- **同一目标主机的会话无法多开**。现象：点击「连接」或在连接列表双击一台已连接的服务器时，
  只把焦点切回旧标签，无法再开第二个会话（例如一边跑前台服务、一边看日志）。
  根因：`lib/store.ts` 的 `connectTo()` 用 `connectionId` 查 `tabs` 做幂等，命中后直接
  `return` 切焦点。修复：移除该合并逻辑，每次显式连接都新建标签；按钮与行双击的重复
  触发仍由列表的 `target.closest('button,input,a,select')` 隔离，不需要改动现有按钮。
  同时把连接状态改为聚合该连接的全部标签（任一会话已连接即显示「已连接」；全部失败
  才显示「失败」），并让 `connectTo` 返回本次新建的标签，避免并发分组/测试从标签数组
  反查时串到同连接的旧会话。

- **Kitty 终端粘贴后文字变白（白字白底看不清）**。现象：浅色主题 + 媒体背景（画布透明）
  下，粘贴触发 shell 的粘贴区高亮（zsh `region_highlight` 的 standout 即 SGR 7 反色），
  反色区只剩浅色前景，黄色/黑色背景消失，白字贴在白底上无法辨认。根因：反色格在两个
  渲染器里把交换后的背景 alpha 沿用了 `theme.bg.a`（媒体背景下为 0）。按 kitty
  `shaders/background.slang` 的实现，反色格属于 special cell
  （`is_special_cell += is_reversed`、`bg_alpha = 1`），必须按不透明背景绘制。
  WebGL2 与 Canvas 回退路径同步改为 `bg = { ...tmp, a: 1 }`；并按 kitty
  `shaders/background.slang` / `shaders/cell.slang` 逐行核对了反色、选区与块光标的着色路径。

- **粘贴后无法直接输入，必须再点一下终端区域**。现象：从右键菜单/工具条执行粘贴后，
  键盘输入没有反应。根因：菜单项按钮抢走焦点，隐藏输入 textarea 触发 `blur`，菜单卸载后
  焦点落到 `body`；`pasteFromClipboard` 只把文本写进 PTY，没有把焦点还给终端。
  修复：粘贴完成（包括空剪贴板提示）后调用 `target.focus()`，右键菜单的「复制并粘贴」
  同样在操作后恢复终端焦点；粘贴不再改变输入焦点。

### 新增与合入

- **自研 RDP 协议栈**（来自 Gitea 上已合入的提交）：去掉对外部 `xfreerdp` 的依赖，
  补齐虚拟通道/能力集/DVC 激活，剪贴板远端→本地打通，修复 CLIPRDR 长格式名编码与
  fastpath 解析卡死读循环。
- **界面**：文件栏顶栏补可见的列表/树开关；修复三栏最小宽度失效。
- `lib/connectionState.ts` + 单测：新增连接多会话状态聚合纯函数与 4 个用例。

## [0.3.1] - 2026-11-26

**只修 Android，桌面端包与 0.3.0 完全相同（无代码改动，无需重装）。**

### 修复

- **Android arm64 包装上后点开就闪退（0.3.0 的发布事故）**。
  现象：群里反馈「根本无法启动」，没有报错、没有画面，logcat 里也只是一行
  `dlopen failed`。

  根因：`packaging.jniLibs.keepDebugSymbols` 当时只白名单了 proot 的四个文件，
  其余 so 仍被 AGP 的 `llvm-strip` 处理。strip 会删掉段与段之间的填充页，
  却**不修正 `p_offset`**，于是 `(p_vaddr - p_offset) % page_size != 0`，
  `linker64` 拒绝映射。实测 0.3.0 的 arm64 包里有 **7/16 个 so 不可加载**：
  `libcrypto` / `libssl` / `libicuuc` / `libicui18n` / `libsqlite3` 连 4 KB
  同余都被破坏，`libnode` / `libz` 的 16 KB 同余被破坏 —— `libnode` 是 node
  host 的入口，它加载不了，整个应用就是「点开即死」。

  x86_64 那份恰好 strip 之后仍然对齐，所以 Waydroid 上 28/28 全绿，
  而 arm64 真机全崩。这次教训写进构建门禁里：`keepDebugSymbols` 改成
  `**/*.so` 通配，并新增 `apps/android/scripts/verify-elf-alignment.py`
  在签名前逐 so 校验 4 KB/16 KB 同余、DT_HASH/DT_GNU_HASH、DT_TEXTREL、
  依赖闭环 —— 不通过就不出包。

- **启动失败时是纯黑屏，没有任何信息**。原先 `fatalReason` 只写进 logcat，
  界面要等 35 秒且只打日志。现在失败会立刻切到诊断页：失败原因、设备 ABI、
  **页大小（16 KB 设备会标注）**、Android 版本、WebView 版本，以及 Node 日志
  末尾 40 行，长按可复制。这样再遇到装不上的情况，用户能直接把原因发出来。

### 新增

- `apps/android/scripts/verify-elf-alignment.py`：独立可复跑的 ELF 可加载性
  校验器（目录或 APK 都能查）。判据直接对齐 bionic `linker64` 的准入条件。
- 打包脚本 `host-android-release.sh` 加上 `set -e`：之前 gradle 失败它会继续
  拿**上一次构建残留的** unsigned APK 去签名，打出一个"签名有效、内容是旧的"
  包。现在构建前先删除旧产物，构建失败立即退出。

---

## [0.3.0] - 2026-11-25

首个 **Android 平板** 版本。桌面端的渲染层与主进程逻辑原样复用，只把
Electron 的宿主层换成「libnode + WebView + 回环 WS 桥」，因此六种协议、
外观体系、快捷键、命令块、AI 等能力在平板上保持一致。

### 新增

- **Android 平板移植（arm64-v8a / x86_64）**：Node 运行时（libnode）跑原有
  TypeScript 主进程，UI 用系统 WebView 承载同一份 React 产物；两边通过
  回环 WebSocket 双通道桥通信，`window.t1000.invoke/on` 契约与桌面完全一致。
- **内置 Alpine Linux 环境（proot）**：打包 Alpine 3.24.4 minirootfs 与
  Termux 的 proot 5.1.107.102。首次启动由纯 Kotlin 的 tar 解包器解到私有目录
  （516 条目 / 131ms），本地终端默认落在 guest 里（`id -u` = 0、`apk` 可用），
  失败自动回退系统 `sh`。
- **触摸键盘条**：平板软键盘没有 Esc/Tab/Ctrl/方向键，而终端离了这些基本没法
  用。新增一排按键：Ctrl/Alt 为**粘滞修饰键**（点亮后下一个字符也吃到修饰，
  因此 Ctrl+L 清屏、Ctrl+R 搜历史在软键盘上可用），其余为 Esc/Tab/方向键/
  Home/End/PgUp/PgDn/⌫/^C/^D。所有按键走 kitty 编码器（`session.key`），
  不手拼转义序列 —— 否则在 legacy / CSI u / application cursor keys 之间切换
  时（例如进 vim）会全错。
- **协议矩阵验收脚本** `apps/desktop/scripts/protocol-verify.mjs`：7 组 27 项，
  全部走真实 socket（node-pty、ssh2 真实服务端、真实 SFTP 子系统、
  direct-tcpip 隧道真穿一次 HTTP、IAC telnetd 自动登录、RFB 握手与帧、
  FreeRDP 子进程 argv 取证）。

### 修复

- **RDP 在 Ubuntu 24.04+ 上「明明装了 FreeRDP 却报未检测到」（现象 → 根因）**：
  候选二进制名只有 `xfreerdp` / `wlfreerdp` / `freerdp`，而 FreeRDP 3 的
  Debian/Ubuntu 打包拆成 `xfreerdp3`（freerdp3-x11）、`wlfreerdp3`
  （freerdp3-wayland）、`sdl-freerdp3`（freerdp3-sdl），并且**不一定**提供
  不带版本号的别名。补全候选表并区分 22.04 / 24.04+ 的安装提示。
- **proot 在应用进程里 `main()` 之前 SIGSEGV（现象 → 根因）**：`pty.open` 成功、
  零字节输出、信号 11，`--version` 也一样崩。根因不在 seccomp/uid/SELinux，
  而是 **AGP 打包时 `llvm-strip` 破坏了 patchelf 改过的 ELF 布局**：
  `patchelf` 把 `.interp/.dynstr` 追加到新页边界并留下填充，strip 删掉填充
  却不修正 `p_offset`，导致最后一个 PT_LOAD 的 `p_offset % 0x4000` 与
  `p_vaddr % 0x4000` 不再相等 → `linker64` 映射错位。
  修法三件套：`packaging.jniLibs.keepDebugSymbols` 覆盖四个 proot 相关库、
  `packageDebug` 阶段逐字节校验 APK 内二进制与源文件一致、
  `build-rootfs.sh` 增加 PT_LOAD 同余自检。
- **平板底部被系统导航栏压住（现象 → 根因）**：按键条与状态栏被切掉一半。
  两个根因叠加：① `WebView.setPadding()` **不缩小页面视口**（视图 1600×1000、
  padding 35/75 都设了，`innerHeight` 仍是 800dp），必须让容器承接 insets；
  ② `isVisible(Type.systemBars())` 是**组合判据**，只隐藏状态栏时返回 false，
  可导航栏其实画着（实测 nav 可见 75px），于是 padding 恒为 0。
  改为按 `statusBars` / `navigationBars` / `ime` 分别判断，底部取
  `max(nav, ime, tappableElement)`（Waydroid 的平板任务栏正是「画着、吞触摸、
  却报 nav 不可见」的典型）。
- **Alpine rootfs「解包成功却判定缺 /bin/sh」**：`/bin/sh` 是指向 `/bin/busybox`
  的**绝对路径符号链接**，在宿主上解析必然断链 → `File.exists()` 返回 false。
  改用 `lstat`（不跟随链接）判断条目存在性。
- **`assets/*.tar.gz` 在 APK 里莫名变成 8.7MB 的 `root.tar`**：aapt 对 `.gz`
  结尾的 asset 有「自动解压并改名」的遗留行为，`noCompress` 拦不住。产物后缀
  改用 `.tgz`（APK 从 58MB 回到 53MB）。

### 变更

- 桌面端不受影响：Android 专属能力（触摸键盘条）只在
  `window.t1000.platform === 'android'` 时渲染。

## [0.2.8] - 2026-11-24

### 修复

- **Telnet 用户名/密码无效（现象 → 根因）**：连接表单里填的凭据在主进程被收进
  schema 后**从未消费**——`connectSession` 只做 TCP 连接，认证全靠用户在终端里
  手敲。修复：新增提示符自动应答器（`services/telnet/index.ts`），检测
  `Username:` / `login:` / `Password:`（含 UTF-8 中文「用户名/密码」与 ANSI 颜色码）
  在**行尾**出现时，以与手动输入完全相同的按键映射路径自动提交保存的凭据；
  提示符被 TCP 分片切开也能匹配（跨 chunk 行尾缓冲），失败循环最多应答 6 次封顶。
  7 个新单测覆盖（分片、ANSI、横幅不误触发、封顶、只问密码的设备）。

### 修复（0.2.8 第三轮）

- **Telnet 自动登录在重启后仍失效（现象 → 根因）**：应答器本身正确，但渲染层
  重启后持有的是**锁定态加载的连接缓存**——密码字段是 `__LOCKED__` 掩码，
  telnet 域直接拿去连，应答器把 `__LOCKED__` 字面量发给设备，用户怎么填密码
  都「登录不上」。SSH 域早有 `withFreshSecrets` 防护（按 id 从库里取权威解密
  记录），telnet 域漏接。修复：该防护抽成共享模块
  `services/store/fresh-secrets.ts`，telnet `connect` 接上同款校验；
  未保存草稿的明文凭据仍原样生效，掩码绝不落到线上。
  端到端探针（`_tmp/telnet-verify.mjs`，模拟 OpenWrt 真实字节序列）验证：
  掩码缓存连接 → 设备收到真实用户名/密码，会话走到 shell 提示符。

### 变更

- **AI 助手称呼改为设置项**：默认名「问问小易」与主流语音助手撞名，改为自创词
  「问问老菜」（默认），并新增 `ai.assistantName` 设置（设置 → AI 助手 → 助手称呼），
  终端右键菜单「问问小易」改为「{称呼}（发给 AI）」并支持热更新。

### 修复（0.2.8 第二轮）

- **终端右键菜单的按钮全部点不动（现象 → 根因）**：右键能弹出菜单，但点任何
  一项都毫无反应。根因在 `ContextMenu` 组件：打开时在 `window` 上挂了**捕获阶段**
  的 `pointerdown` 关闭监听，捕获阶段比菜单元素先收到事件 —— 用户按下的瞬间
  菜单就被卸载，鼠标抬起时元素已经没了，`click` 永远不会触发。菜单根节点上的
  `stopPropagation` 挡不住 window 捕获监听（这行代码写出来时就是无效的）。
  修复：关闭回调里判 `target`，点在菜单内不关，让 click 正常走完。
- **设置变更广播**：`settings.set/reset/updateSettings` 落库后广播
  `SETTINGS_CHANGED`，渲染层订阅后热更新 store —— 此前绕过设置界面直接 IPC
  写设置（同步、自动化探针、未来的 MCP 工具）时，已打开的终端收不到新值。
- Ctrl+C / Ctrl+V 键位维持**默认不抢**（本版曾短暂改为默认接管，按用户反馈
  回退；复制粘贴走右键菜单 / Ctrl+Shift+C / Ctrl+Shift+V，两个开关仍在设置里）。
  被 0.2.8 首版翻过键位的配置由 `clipboardKeysRev` 版本戳自动回退，
  手动开过的用户不受影响。

## [0.2.7] - 2026-11-23

### 修复

- **性能监控与终端之间没有分隔线**：现象是打开监控栏后与终端连成一片。
  根因是 `terminal.css` 里 `.term-monitor > .monitor` 用 `border-left: none`
  覆盖了监控面板自带的分隔线 —— 注释声称"分隔条已经画了竖线，避免双线"，
  但 `.t-splitter` 默认 `background: transparent`（只有 hover 才显色），
  它从来不承担常驻分隔线的职责。删掉覆盖，与 `.term-files` 的
  `border-right` 同一模式。

- **同步与云端滚动条不靠边**：`.content-scroll.svc-body` 自身带
  `max-width: 900px`，滚动条就画在限宽盒子上、停在半空中 ——
  滚动容器必须全宽（这是项目里第二次踩这个坑），窄版式交给
  里层内容（`.svc-body > *` 居中限宽）。

### 新增

- **中键粘贴做成设置项**（`terminal.middleClickPaste`，默认开）：
  对应 kitty 的 `middle release ungrabbed paste_from_selection`
  默认映射，X11 的几十年肌肉记忆不该替用户关掉；但触控板容易误触
  中键的人在「设置 → 终端」里可以关。程序抓鼠标时仍照常转发给程序。

### 快捷键

- **补全"新窗口不挂应用内快捷键"的缺口**：`registerFromSettings` 只覆盖
  它运行那一刻存在的窗口 —— 主窗口销毁重建后所有应用内快捷键静默失效，
  而注册状态里还显示"生效"。现在 `createWindow` 会调用
  `attachAllInApp` 把当前启用的应用内绑定补挂上去。
- 顺手删掉了 hotkey 服务里的死代码 `matchesInputStub`（与 accelerator.ts
  的 `matchesInput` 重复，零引用）。

### 打包

- **Windows 安装器改为 Win11 虚拟机原生构建**：此前 NSIS 包是在 Linux 上
  经 wine 交叉出的，`electron-builder.yml` 里 node-pty / better-sqlite3
  的原生模块是 Linux ABI 重建的（注释里自己写着"正式 Windows 包应在
  Windows CI 上出"）。两个包都带 win32-x64 prebuilds，原生构建不需要
  Visual Studio Build Tools。

## [0.2.6] - 2026-11-22

### 修复

- **复制粘贴完全不可用**：渲染层调的是 HTML 剪贴板 `navigator.clipboard`，而它在
  Electron 里有两条硬限制 —— `writeText`/`readText` 要求 **document 有焦点**，否则抛
  `NotAllowedError: Document is not focused`；`readText` 还要 `clipboard-read` 权限，
  Electron 默认不授予。窗口切换、右键菜单抢焦点、OSC 52 在后台触发时都会踩到。
  现在新增 `clipboard` IPC 域，直接对接主进程的 `clipboard` 模块（不受焦点与权限限制，
  并能正确成为 X11 selection owner）；渲染层统一走 `lib/clipboard.ts`，仅在 IPC 不可用时
  回退 HTML API。
- **Ctrl+V 会往终端里塞一个 `\x16`**：快捷键原先在冒泡阶段处理，而引擎在隐藏 textarea
  上的 keydown 更早，组合键已经被编码成控制字符送进 PTY。现在移到**捕获阶段**并
  `stopPropagation`，引擎收不到。
- **键位补齐**（取各家终端习惯的并集）：
  - `Ctrl+Shift+C/V`（kitty / GNOME Terminal / VS Code）；
  - `Ctrl+Insert` 复制、`Shift+Insert` 粘贴（X11 与 Windows 传统终端）；
  - `Ctrl+C`：**有选区时**复制并清选区（Windows Terminal 与 VS Code 的默认），
    无选区时仍然是 SIGINT —— vim/emacs 用户不受影响；
  - `Ctrl+V` / `Cmd+V`：Windows 与 macOS 当粘贴，Linux 留给程序
    （vim 的块选择、emacs 的 quoted-insert 都要它）。
- **复制失败不再静默**：没选区时明确提示「先在终端里拖选，或双击取词」，
  成功时报告复制了多少字符。
- **中键粘贴读错了剪贴板**：kitty 的 `middle release ungrabbed paste_from_selection`
  读的是 X11 PRIMARY，我们原先读的是普通剪贴板。现在选中即复制会同时写 PRIMARY，
  中键读 PRIMARY（非 Linux 自动回退）。
- **其余界面的复制同样修好**：MCP 端点/令牌、SFTP 路径、命令手册、快捷命令、
  服务器指纹、RDP 报错、VNC「取回剪贴板」都换成同一入口，不再依赖 document 焦点。

### 变更

- **快捷键全部收进设置**（应用内快捷键再也不是"改不了、关不掉"的硬编码）：
  - **修了一个"只有最后一个快捷键生效"的 bug**：`attachInApp` 原先用
    `WeakMap<窗口, listener>` 每次注册都顶掉上一条，而注册是逐条进行的 ——
    结果设置里绑的键只有最后一条真正挂上，其余全部静默无效。
    现在按 accelerator 累积去重。
  - **`before-input-event` 捕获后必须 `preventDefault`**：不拦的话按键继续进渲染层，
    被终端编码成控制字符塞进 PTY（Ctrl+1 → `1`、Ctrl+K → `^K`）。
  - **新增一批可配置命令**：打开设置（`Ctrl+,`）、全局搜索（`Ctrl+K`，默认关）、
    手动补全（`Ctrl+Space`，默认关）、切视图 `Ctrl+1..7`。
    取舍原则与 `copyOnCtrlC`/`pasteOnCtrlV` 一致：**终端程序常用的键默认不抢**
    （Ctrl+K 是 readline 的 kill-line，Ctrl+Space 是 emacs 的 set-mark），
    想要的去「设置 → 快捷键」里打开。
  - **0.2.5 就存在但从未接线的 `HOTKEY_TRIGGERED` 事件终于有了订阅方**：
    渲染层收到事件后走统一命令表（`lib/commands.ts`）分发 —— 应用级命令直接改 store，
    终端级命令（查找/清屏/补全）经内部事件交给**焦点所在的窗格**（分屏时不串台）。
  - **旧配置自动补齐新命令**：按 command id 缺哪补哪（幂等加法），
    用户已有的改键与禁用不会被重置。
  - **设置里改快捷键即时生效**：`settings.set` 写到 `hotkeys` 时热重载注册，
    不再需要重启。
  - **`app.toggleWindow` 在主进程就地执行**：全局键在应用未聚焦时触发，
    "显示窗口并抢焦点"只有主进程能做对。
  - 旧的一批写死键（Ctrl+, / Ctrl+1..7 / Ctrl+K / 组件内的 Ctrl+Shift+F 与
    Ctrl+Space）全部删除，统一走设置。

## [0.2.5] - 2026-11-22

这一版把「光标」和「鼠标选择」按 kitty 源码（`cursor_trail.c`、`screen.c`、
`shaders/cell.slang`、`shaders/trail.slang`、`shaders/background.slang`）逐条对齐。

### 修复

- **光标移动后卡在变形状态半秒**：拖尾四边形少了 `needs_render` 这道门。kitty 的
  `stop_os_window_rendering` 只在 `cursor_trail.needs_render` 为真时画拖尾，四角收敛到
  半格以内就停笔；我们一直画，那块"变形"就一直留在屏幕上，直到 500ms 后的闪烁定时器
  把整行重画才消失 —— 观感就是"卡半秒，然后突然弹回去"。现在只在
  `needs || needs_prev` 时绘制（多跑一帧擦残影），并删掉自创的"头部角钉死"，
  恢复纯指数缓动；
- **块光标盖住字符**：改成 kitty 的「整格反色」——该格背景换成光标色、文字换成原底色
  （`cell.slang` 的 `has_block_cursor` 分支），字符始终可见；不再额外盖一个实心矩形；
- **汉字上的块光标只反色半格**：kitty 对 multicell 做 `cursor_x2 += mcd_x_limit-1`，
  光标要盖满整个宽字符。现在按 `F_WIDE` 伸展到两格；
- **失焦后光标还在闪**：kitty 的判据是 `!non_blinking && os_window->is_focused`，
  失焦应当常亮（形状换成 `cursor_shape_unfocused`）。现在失焦停表、聚焦重新起表；
- **空心光标横竖不等宽**：`add_hollow_cursor` 是四条绝对线宽的 box-drawing 细线，
  早先用 `0.08 格` 近似，在窄格子上竖边只有 0.56px；beam/underline 默认粗细也一并
  对齐 kitty 的 1.5pt / 2.0pt（96dpi 下 2px / 2.67px）；
- **DIM/FAINT 在浅色主题上没有效果**：kitty 是 `lerp(cell_bg, fg, dim_opacity=0.4)`
  ——把前景往底色上兑；我们写的是"fg × 0.62"，黑字乘完还是黑。

### 修复（鼠标选择）

- **一按下就出现选区且消不掉**：按下时只起锚点（anchor == cursor，同一格同一半格
  即空选区，屏幕上什么都不画），超过 5px 拖拽阈值才扩展；单击清空选区
  ——kitty 的 `left click → mouse_handle_click selection link prompt` 在已有选区时
  什么都不做，那是给带 shell 集成的场景用的，我们没有集成，照搬会导致选区永远消不掉；
- **选区边界差半格**：选区规则抽成 `selectionSpans.ts`，逐条对齐 `iteration_data()`：
  起点在右半格则 +1、终点在左半格则 −1，12 例单测覆盖正反向、跨行、矩形、越界；
- **双击/三击后拖动会降级成按格**：补上 kitty 的 `SelectionExtendMode`
  （`EXTEND_WORD` / `EXTEND_LINE`），拖动时按词/按行伸缩，方向由指针与锚点的先后决定。

### 修复（全屏程序里的鼠标）

- **vim/htop 里拖不动、像卡死**：程序抓取鼠标后，按下就 `return` 导致 move/up 监听
  根本没挂上——程序只收到 press，永远等不到 release，就认为鼠标一直被按着。
  现在按下照常挂监听，move 发 DRAG（`32;x;y M`）、up 发 release；
- Shift+拖动绕过程序做本地选择（`shift+left press grabbed mouse_selection normal`）；
- 备用屏/未抓取时滚轮按 `fake_scroll` 翻译成 ↑/↓ 的按下+释放，而不是滚回看。

## [0.2.4] - 2026-11-22

### 修复

- **小字号字形「边缘毛糙、像被抠过」**：根因不是抗锯齿，而是**格子裁切**——12px 等宽字体
  的自然步进是 7.22px，取整成 7px 后 `fillText` 仍按 7.22px 画，右边 0.22px 被切掉一条
  （图集转储可见 `m` 的右边界 7 列全有墨、`g` 是 8 列）。现在按自然宽度横向缩放贴合格子，
  幅度 ≤3% 肉眼不可见，裁切与相邻格子间的细缝同时消失；
- **制表符/块元素跨格不接缝**：`─│┌┐└┘├┤┬┴┼`（含粗线与双线）、`█▀▄▌▐` 与 1/8 分块、
  `░▒▓` 不再查字体，改为按格子坐标几何绘制，相邻格子严丝合缝、任何字号下都不糊不断；
- **小字笔画发灰**：canvas 的 `fillText` 没有 hinting，12px 一条竖线的覆盖率常只有 60%，
  落在两个像素上就是两条灰边。图集光栅化后按覆盖度曲线（`a' = 1-(1-a)^k`，≤14px 取 k=1.3）
  抬中段，笔画变实而字重不变（k 过大则像加了假粗体，1.85 已试过并回退）；
- **光标移动时反而看不见**：闪烁定时器只翻相位、不看活动时刻，按键/输出/光标跳转若正好
  落在「灭」的半个周期，光标会就地消失 0.5 秒。现在有活动就立刻点亮并**重新计时**，
  静止 15 秒后按 kitty 语义转常亮；
- **「光标闪烁」开关形同虚设（真 bug）**：`applySettings` 无条件重启闪烁定时器，而窗格会
  频繁调用它，500ms 计时被反复清零、永远走不到触发点——表现就是"永远常亮、开关无反应"。
  改为状态真的变化时才启停定时器；关掉即常亮、完全停表；
- **设置面板与工具条的下边框错开 2px**：左侧面板标题栏固定 44px，右侧工具条是
  `min-height:46px` + 上下 8px 内边距；备注页更糟——里面的 32px 搜索框把 `min-height`
  撑到 49px。两者统一到 44px，工具条改为固定高度 + 垂直居中，8 个视图逐一量过差值全为 0；
- **设置页滚动条悬在半空**：`.settings-body` 既是滚动容器又带 `max-width:940px`，
  滚动条就画在这个限宽盒子上（1440 宽窗口里停在 x=1246）。容器改为全宽，滚动条回到窗口
  右边缘；同时发现全局 `scrollbar-width: thin` 会让 Chromium **整条忽略** `::-webkit-scrollbar`，
  自定义样式其实从未生效（一直显示系统默认的带箭头滚动条），删掉标准属性后生效。

### 变更

- **设置面板按本软件的窗口与元素重新分组**：背景 / 窗口区域（主区域、侧边栏）/
  浮层（弹窗与设置、菜单与补全、输入框、代码块）/ 质感 / 光标，文案改为描述界面上
  真实存在的那块区域，不再沿用通用模板的命名；
- 终端画布的透明度与「主区域」读同一个值，终端与两侧从机制上不会再脱节。

## [0.2.3] - 2026-11-22

### 变更

- **外观模型按组件组重写**：背景三件套（不透明度 / 高斯模糊 / 遮罩）+ 六组界面独立透明度
  + 毛玻璃强度 + 强调色浓度，替代原先单一的"整体可见度"；
- 建立**单层底色**规则：底色只画在图标栏 / 侧栏 / 内容区三个容器上，区域内部再满幅的容器
  一律透明、靠 1px 边框分层（两层 72% 叠加会变成 92%，屏幕上就是"有的地方透、有的发白"）；
- 外观配置带显式版本戳迁移，老配置不会被新字段误判而重置。

### 修复

- 全新建档时外观配置不落库（面板读出来全是 0%）；滑杆读数补上单位（比率显示百分比、
  模糊显示 px）。

## [0.2.2] - 2026-11-21

### 新增

- **动态背景系统**：任意界面可播放**纯色 / 图片 / 视频 / TS 脚本**背景
  （设置 → 外观与通用）。自带可见度、帧率上限（默认 30fps）与错误围栏
  （单帧异常只跳帧、连续失败 30 次停机，绝不影响主界面）；
- **三个内置背景脚本**：`matrix` 代码雨、`donut` 旋转甜甜圈、`snow` 下雪，
  随包分发于 `resources/background-scripts/`，设置下拉即选即用；
- **背景脚本开发能力**：主进程用 TypeScript 编译器对用户脚本做类型剥离
  （`transpileModule`，按需加载、按 mtime 缓存），渲染层 `new Function` 执行；
  契约与示例见新增文档 `docs/background-scripts.md`（README 已引用）；
- **kitty 图形协议图片渲染**：此前内核上报的图形命令被渲染端直接丢弃（图片不显示）。
  现已实现完整链路——PNG（f=100/200）与 RGB/RGBA 原始像素（f=24/32）解码、
  分块传输重组、zlib 压缩解压、按光标位置摆放、z<0 画文字下 / z≥0 画文字上、
  随内容滚动、`a=d` 删除（全部/按图片号/按摆放号）；受「Kitty 图形协议」设置开关约束。
  2D 回退渲染器同形实现；
- **SGR 58 下划线颜色**：单元格 ABI 的第 5 个字（下划线/删除线颜色）此前从未被渲染端
  消费，WebGL 与 2D 渲染器均已接入（缺省仍跟随前景色）；
- **光标闪烁保真**：对齐 kitty 原版——闪烁灭相**完全不画**光标（此前画 35% 弱显）；
- **设置滑动条**：设置里所有可调数字且有上下限的条目（字号/行高/字重/透明度/回看行数/
  并发上限等）全部改为滑动条 + 数值显示；路径类条目新增文件选择按钮（图片/视频/脚本
  过滤器），不再需要手敲绝对路径；
- **终端美化页图标**：「终端美化」导航图标此前引用了自研图标集里不存在的 `palette`
  字形而渲染成空白，现补齐调色板/图片/视频三个字形并重画「工具」为开口扳手，
  风格与其余图标统一（24 视框 / 1.7 描边 / 圆头）；
- **托盘图标改版**：托盘与窗口内品牌标同形导致桌面面板上出现两个一样的图标；
  托盘改为青色实心圆角方块 + 镂空 `>_`（应用图标的反色版），深浅面板都清晰可辨。

### 修复

- **重启后保存的连接凭据失效（privateKey 解析失败）**：现象是重启后重连报
  `Cannot parse privateKey`（bad passphrase / Unsupported key format），只能删连接重来。
  根因链：锁定态列表用 `__LOCKED__` 掩码缓存 → 连接表单把掩码当真值回填 →
  解锁态保存会把掩码字面量加密落库永久污染。三层修复：
  ① 存储层解锁态也用 previous 密文还原掩码，掩码/空串绝不加密落库；
  ② 会话层凭据预检（掩码/非法 PEM 直接给出可读报错，不再把 ssh2 的原始错误甩给用户）；
  ③ 连接/重连/测试三入口都按连接 id 从库取最新解密凭据（withFreshSecrets）。
  另发现并修复生产代码从未接线 `resolveIdentity`（identity 类连接永远拿不到凭证私钥）；
- **切页清屏丢历史**：切换视图时卸载终端工作区 → kitty 内核会话销毁、PTY 订阅断开。
  改为常驻 + display:none 隐藏 + 停帧，历史、回看与光标原样保留；
- **WebGL 光标拖尾不灵动**：按 kitty 原版 `cursor_trail.c` 逐行重写——4 角独立指数缓动
  （衰减按角相对光标中心的方向点积在 fast/slow 间插值）、毫秒门控对比原始光标位置
  （此前对比未更新的动画目标导致门控死锁）、拖尾 quad 用独立非实例化 VAO 绘制。

## [0.2.1] - 2026-11-21

### 修复

- **滚屏不刷新（反复回车提示符叠在原地）**：现象是输出滚屏时画面不动、新内容挤在底部。
  根因是 kitty-vt-wasm 的 `lineDirty` 在主屏滚动时**不把被挤上移的行标脏**
  （实测写入一行只有光标行与新空行 dirty），Worker 按脏行增量发送导致上面的行永不重画。
  改为跟踪 `scrollbackLength` 变化，滚动即整屏重发；
- **回看中的诡异光标**：回看（scrollback）状态下渲染器直接拿内核的 `cursor.y` 当视口行，
  光标浮在历史内容上。改为按绝对行号换算（`scrolledBy + cursor.y`），超出视口不画（同 xterm）；
- **回看中打字像卡死**：内核回看时新输出不跳底（kitty 同款行为），但按键也不跳底就永远
  看不到新输出。对齐 kitty：按键/粘贴先跳回底部；
- **监控面板卡片被压扁**：面板 body 是 flex column，卡片默认 `flex-shrink:1` 在内容超高时
  被等比压缩而不是溢出滚动。全部钉 `flex-shrink: 0`，卡片恢复自然高度、面板正常滚动。

### 新增

- **回看滚动条 + 回看徽标（kitty 后端）**：xterm 自带滚动条，WebGL 后端自己补——
  右缘 thumb 拖动、点轨道翻页、悬停浮现；滚离底部时右下角出现「回看 N 行 · 点击回底」徽标；
- **光标拖尾动画（kitty `cursor_trail` 同款）**：光标平滑滑向新位置，跨格移动（≥2 格）时
  在途经位置留下渐隐残影；深度可配（默认 3，0 关闭）；
- **光标静止停止闪烁**：对齐 kitty `cursor_stop_blinking_after 15`；
- **失焦光标形状**：`cursorInactiveStyle` 真正生效（空心/方块/竖线/隐藏）；
- **设置项「光标拖尾」**（终端美化分区）。

### 变更

- **配色方案换为 Catppuccin**（取自用户 kitty 配置为范本）：深色 = Catppuccin **Mocha**
  （前景 #CDD6F4 / 背景 #1E1E2E / 光标·选区 rosewater #F5E0DC，16 色按 current-theme.conf 原值）；
  浅色 = 同系列 Catppuccin **Latte**；
- **终端默认值对齐用户 kitty.conf**：MesloLGS NF 12pt、beam 光标、连字开启、
  背景不透明度 0.88、内边距 12、回看 50000 行、选中即复制。

## [0.2.0] - 2026-11-21

### 新增

- **kitty 终端内核移植（v3 静态架构的四层落地）**：
  1. **渲染内核可切换**：新增「终端美化 > 渲染内核」设置，默认 `kitty 内核 + WebGL2`，
     可切回传统 xterm；kitty 引擎初始化失败（GPU 黑名单/上下文丢失）时**自动回落 xterm**
     并在窗格状态栏提示原因，绝不让终端变成白板；
  2. **kitty-vt 内核（WASM）**：终端状态机跑在渲染进程 Worker 里（`vendor/kitty-vt-wasm`），
     支持 Kitty 键盘协议（`encodeKey` 用内核原版编码）、OSC 标题、图形协议（`_G` 载荷解码、
     `kittyGraphics` 开关）、2004 括号粘贴、回看滚动；
  3. **自绘渲染器**：WebGL2 三通道实例化绘制（背景/字形/装饰线）+ 逐帧脏行上传；
     字形图集按需光栅化（系统字体栈 + emoji 彩色字形 + 连字成形）；Canvas 2D 回退渲染器；
  4. **终端美化独立设置页**：渲染内核、字体/字号/行高/字距/字重、连字、光标形状/失焦形状/
     闪烁/不透明度、配色主题、内边距、背景不透明度、选区颜色、下划线颜色、滚轮速度、
     斑马纹、图形协议——全部热更新，无需重连。

### 修复

- **「升级后配置全部丢失」（三层根因，全部修复）**：
  1. **store 单例被内存库抢占**：`settings` / `notes` 服务用无参 `getStoreService()` 拿单例，
     若它们先于连接列表执行，单例以 `:memory:` 创建——之后**所有**连接/设置的读写都落到
     内存库上，重启即丢。现在主进程启动时（数据目录钉住之后、任何 IPC 之前）显式注入
     真实文件库单例，竞态窗口不复存在；
  2. **早期版本历史数据从未迁移**：老用户的连接/密钥在 `~/.config/xterminal/sqlite/local-store.db`
     里（store_key 带 installId 前缀、字段命名不同），目录级迁移对它无能为力。新增
     **一次性行级导入**（`legacy-import.ts`）：SSH/RDP/分组字段映射后并入当前库，
     幂等（meta 标记），绝不覆盖已有数据，AI 会话等结构差异过大的实体明确跳过并写明原因；
  3. **历史 demo 数据清理**：导入真实数据时顺带清掉早期开发构建种下的 `demo-*` 假连接。
- **kitty 渲染器首帧字形整块消失**：字形在 `buildRow` 时才光栅化进图集，而纹理上传发生在
  它之前——首帧纹理必为空。改为「先建实例、再传图集」；并把「DOM 源 + 源矩形」的
  `texSubImage2D` 重载（在 SwiftShader/部分驱动下静默失效）换成 `getImageData` + 缓冲上传。
- **普通文本被误判为连字**：图集用取整后的 `cellW` 做连字判定，字号 advance 带小数时
  `0.5~几像素` 的假差把 `termin` 这类普通词压成一格、后续格子全跳过。改用未取整的
  精确步进比较；同时字形 quad 按 span 横向拉伸，修好宽字符（中文/emoji）只画半格的问题。
- **打包产物图标与界面品牌标**：hicolor 主题登记多尺寸图标集（16–512 + afterInstall
  刷新缓存），界面左上角品牌标 `T1` 替换为与 `build/icon.svg` 同源的 `BrandMark` 组件。
- **性能监控代理改静态二进制**：Go 重写（纯标准库、`CGO_ENABLED=0`、静态链接），
  按 `uname -m` 分发 linux/amd64、arm64、arm（GOARM=7）三架构产物；SFTP 直写上传
  （5 MB 二进制 base64 会超 `ARG_MAX`），`.upload` + `chmod 700` + `mv -f` 原子激活。

## [0.1.4] - 2026-11-21

### 新增

- **远端常驻监控代理（Python 3，仅标准库）+ SSH 隧道取数**。
  以前每次采样都在远端 `exec` 一段 shell：fork shell、重读 `/proc`、速率靠"两次采样 + 临时文件"凑，
  3 秒一档时光进程启动就吃掉几十毫秒。现在连接成功后会询问是否安装一个常驻代理：
  - 单文件 `~/.t1000-monitor/agent.py`，只用标准库，约 500 行；
  - **只监听服务器本机 `127.0.0.1`**，桌面端经 SSH `direct-tcpip` 通道访问
    （就是 `ssh -L` 背后的那条通道），**不开放任何入站端口、不改防火墙**；
  - 请求带 token（状态文件 `0600`），同机其他用户读不到；
  - 空闲 15 分钟自杀，随连接启动，不注册开机自启；
  - 面板里「卸载代理」一键停止并删除文件。
  服务器没有 python3、用户拒绝、或代理被杀时，**自动回退**原来的脚本模式，功能不减。
- 自制应用图标：`build/icon.svg`（深色圆角块 + 青色 `>_`）与单色托盘图标 `build/tray.svg`。
  打包时由 electron-builder 生成各平台格式，运行时从 `resources/` 读窗口与托盘图标。

### 修复

- **补全弹窗钉死在终端左下角，长命令行时正好盖住正在输入的那一行**。
  改为跟随 xterm 光标：默认贴在光标行**上方**，上方放不下才翻到下方；水平方向跟随光标并夹在面板内；
  高度按可用空间收缩。几何计算抽成纯函数 `completionAnchor.ts`，7 条边界用例单测覆盖
  （含"不压光标行""不出面板"两条硬约束）。
- **监控卡片时有时无、有时整块消失**。三个独立原因：
  1. 采集分 fast/medium/slow 三档，每一拍只带自己档位的模块，却把**本拍快照**直接推给界面 ——
     没采到的模块整块消失。改为把本拍结果**合并**进上一份快照再推。
  2. `MONITOR_ERROR` 事件把会话状态改成 `unavailable`，面板立刻闪成空态，下一拍成功又恢复。
     改为只记一条错误提示条，状态交给"连续失败才暂停"的逻辑判断。
  3. 卡片开着但确实采不到（容器里没有 `/proc/diskstats`、没有 GPU 驱动）时返回 `null`，
     界面什么都不画，用户以为开关坏了。改为占位文案 + 「无数据」徽章，并区分"等待采集"与"环境没有"。
- **代理的版本文件与脚本模式的 `VERSION` 同名，互相覆写**。
  两者都装在 `~/.t1000-monitor`：脚本模式看到代理写的 `2` 会判定自己过期，每次采集都重装一遍并写回 `1`，
  于是代理永远"版本落后"——弹窗提示升级、升级完又提示。代理改用 `agent.version`。
- **点「安装并启用」报 `sessionId: Required`**。`probeAgent` 的返回体漏了 `sessionId`，
  而弹窗里的三个按钮都要靠它继续调 IPC。现在由主进程回填，并抽成 `AgentProbeInfo` 共享类型，两边不会再漂移。
- **卸载代理后 30 秒内面板仍显示"已安装"**。`stop()` 内部为了拿 pid 会探一次，而探测会顺手写回缓存；
  停完没清，刚删掉文件的那份 `installed=true` 在缓存里活满 TTL。停完再清一次。

### 变更

- 监控面板默认只开「系统 / CPU / 内存 / 网络 / 磁盘」五张卡片，「进程 / GPU」默认关闭
  （采集成本高、多数时候用不着），面板底部一键打开。
- 面板头部新增采集通道徽章（「代理 · 隧道」/「脚本模式」）与「立即刷新」。

### 构建

- 新增 `scripts/pack-local.sh`：一条命令出六种格式（AppImage / deb / rpm / pacman / flatpak /
  Windows NSIS）。开发容器的三个限制（`fs.copyFile` 一律 EPERM、`/tmp` 只有 10MB、
  32 位 ELF 跑不起来）与 rpm/flatpak 的坑都用垫片解决，垫片由脚本自己生成，不再依赖手工准备的环境。

## [0.1.3] - 2026-11-21

### 修复

- **升级 / 覆盖安装后设置、连接、笔记全丢**。
  现象：装完新版本打开，主密码、连接列表、界面偏好都回到初始状态，像是重新安装了一个干净的应用。
  根因有两层：
  1. 数据目录取的是 `app.getPath('userData')`，而它等于「系统配置目录 / **应用名**」，
     应用名又来自 `package.json` 的 `name`/`productName`。开发态是 `@t1000/desktop`、
     打包态是 `terminal-1000`，两边本来就不是同一个库；一旦打包元数据里的名字变了
     （改包名、换 target、某个产物把 scoped name 写回去），新版本就会开一个**全新的空库**，
     旧数据却还好端端躺在旧目录里 —— 用户看到的就是「设置被抹掉了」。
  2. 若运行环境让 `userData` 落到**安装目录**（启动器把配置目录指到程序目录、便携启动、
     或装在了可写的用户级目录），那么任何一次覆盖安装都会连库一起删掉。
  改法：数据目录名**钉死**为 `terminal-1000`，不再跟随 `app.getName()`；
  解析结果若落在安装目录里，**强制**改到系统配置目录并记录原值；
  首次启动时把旧位置（Electron 默认目录、`@t1000/desktop`、`@t1000desktop`、
  安装目录里的残留）的数据**复制**过来，**只复制不删除**，并写 `migration.json` 留痕。
  迁移内容含库文件（含 `-wal`/`-shm`）、已知主机指纹、窗口位置、笔记 / 会话日志 / 监控 /
  背景图 / 备份 / 日志，以及 Chromium 的 `Local Storage`（分栏宽度、折叠状态这些界面偏好）。
- **Windows 安装器显式声明 `deleteAppDataOnUninstall: false`**：卸载（以及升级时先运行的
  旧卸载器）不得删除 `%APPDATA%\terminal-1000`。
- **设置页整页错位、文字压在控件上**（v0.1.2 引入的回归）。
  现象：「外观与通用」里每行的说明文字变成一条竖排的字，盖在输入框与开关上。
  根因：文件栏新做的开关组件（30×17 的按钮型）与 `Form.tsx` 里既有的
  **label 型开关**共用了 `.t-switch` 类名。新样式把 `.t-switch` 定成 30px 宽，
  于是设置页那种「开关 + 文字」的布局里，文字容器被压成 0 宽 ——
  中文可以在任意字之间断行，就渲染成了每行一个字、向下溢出 200 多像素。
  改法：新组件改用独立前缀 `.t-toggle`，两套开关互不影响。
- **设置页的键值对（数据库/备份/令牌等只读信息）挤成一行**：`.kv` 的样式原先只写在
  `features/monitor/monitor.css` 里，而那份样式表要打开过监控面板才会加载，
  设置页等于完全没有样式。改法：`.kv` 上移到全局 `components.css`。

### 新增

- **设置 → 应用 → 存储位置**：只读展示当前数据目录 / 库文件 / 备份目录，
  并提供「打开数据目录」。出现「设置好像没保存」时，第一件要确认的就是
  新旧版本是不是在写同一个目录，现在自己在界面上就能看到。

## [0.1.2] - 2026-11-21

### 新增

- **检查更新**：从可配置的更新源（环境变量 `T1000_UPDATE_URL`）读取版本清单并比较；
  支持稳定 / 测试 / 开发通道；「有新版本时提示 / 静默」两种提示方式；托盘菜单入口。
  ⚠️ **只做检查，不做自动下载与静默安装** —— 那需要发行通道与签名，
  没有它们而假装能装，比不做更糟。未配置更新源时会**明确说明**，不会假装检查过了。
- **自动锁屏**：按**系统级空闲**计时（`powerMonitor.getSystemIdleTime()`）到点锁定本地库，
  并广播 `SECURITY_LOCKED` 供界面弹出遮罩。锁定用 `visibility` 隐藏底层而非卸载组件，
  因此解锁后**无需重连会话**。
- **每日自动备份 + 保留策略**：默认开启，保留天数可配（默认 7 天）；
  到期判断基于**磁盘上最新备份的修改时间**，因此重启、换进程、手动删过备份都仍然正确。
- **系统配置**：开机自启、硬件加速开关（需重启生效）、关闭窗口前确认。
- **主进程当前目录跟踪**：解析 shell 的 **OSC 7**，新增 `ssh.getCwd` / `pty.getCwd`。
  放在主进程而非渲染层，是为了**渲染层重载不丢**、且主进程消费方也能取到。
- **全局搜索**（`Ctrl/Cmd+K`）：覆盖连接、分组、笔记、设置项、当前会话，分组展示 + 键盘导航 + 跳转。
- **锁屏遮罩**、**SFTP 目录书签 + 「定位到终端目录」**、**行间斑马纹**（含运行时渲染器检测）。
- **快速命令面板**：分组树、拖拽排序、拼音首字母搜索、参数占位与变量辅助面板、删除分组二次确认。
- **主密码闸门**：任何需要密钥的操作**就地弹窗**引导创建/解锁，而不是把按钮置灰让用户走进死胡同。
- **OpenSSH 配置导入**：`dryRun` 预览 → 确认导入两步；如实展示未支持的指令与语法错误（带行号）。
- 端口转发、并发广播、会话录制与回放、AI 助手、MCP 服务、服务器监控、命令补全与命令手册、
  笔记、加密存储、零知识同步客户端。
- **文件浏览器密度改造**：顶栏三行（46px）压成**单行 34px**，面包屑变弹性区并支持双击直输路径；
  列头改为按钮排序（名称/大小/权限/修改时间，**目录恒在文件前**，方向记忆到 localStorage）；
  名称过滤框；底部状态栏显示条目数 / 已选数 / 合计大小；
  `↑↓` / `Home` / `End` / `Enter` / `Backspace` / `F2` / `Delete` 全套键盘操作。
- **三栏宽度可拖**：文件栏 / 快速命令栏 / 监控栏均可鼠标拖动、双击复位、方向键微调
  （`←→` 16px，`Shift` 48px），宽度持久化。终端恒保 280px —— 窗口变窄时按比例**压缩两侧**，
  而不是把中间的命令行挤没。
- **会话栏可折叠**：折叠成 44px 图标条并带状态角标，悬停/聚焦弹出 6 条属性卡
  （类型 / 地址 / 会话 ID / 窗格 / 文件栏 / 监控），折叠状态持久化。
- **自研 `Switch` / `Splitter` 组件**：前者 `role="switch"` + `aria-checked`，
  后者带 `aria-valuenow` / `aria-valuemin` / `aria-valuemax`，键盘可操作。

### 修复

- **端口转发从未真正工作**：配置里的 `serverId` 是**连接 id**（界面下拉选的就是连接库条目），
  却被当作**会话 id** 查表，而会话 id 是随机 UUID —— `requireSession` 必然抛错，
  **一条隧道都打不开**。改法：按 `serverId` 解析出承载它的**当前就绪会话**
  （这正是"复用已有终端连接、无需重新认证"的实现点）。
  之所以长期没被发现，是因为 `services/forward/` **当时一个测试都没有**，
  而界面侧用契约桩验证时 id 恰好对得上。
- **VNC：握手认证全成功却一帧都收不到**。真实 TigerVNC 把 `FramebufferUpdate` 的
  `numRects` 写成 `0xFFFF`，含义是「矩形个数未知，以 LastRect 伪编码结束」——
  我们当异常值直接关了连接。解析器本来**实现了** LastRect 的处理，
  但健全性检查在循环之前就把它拦掉了，那段代码永远走不到。
- **RDP：缺凭据时 `xfreerdp` 转去命令行交互提问**，而进程以管道启动（stdin 非 tty），
  于是报 ioctl 错误立即退出 —— 表现为**没有窗口、只留一个退出码**。
  改为**总是传 `/p:`（空值也传）**，它便直接连上、由远端弹出登录界面。
- **外部客户端以 `stdio:'ignore'` 启动**，把最有价值的报错全丢了。改为捕获 stderr。
- **密码生成器的「排除易混淆字符」是摆设**：字符集字面量本身就已剔除那些字符，
  于是开关的开与关产出**完全相同**的字符集。顺带修掉熵值按未夹取长度计算的虚高。
- **`quickcmd` 域漏加进契约**：界面全部做完却调不通 —— `ipcRequestSchema` 的域枚举里没有它，
  路由在进入处理器之前就拒绝了。
- **同步不尊重 `sync.scopes.*`**：`push` 忽略全部范围开关、整体导出数据库，
  于是用户关掉"凭据"后**凭据仍被上传**。属隐私正确性缺陷。
- **隧道连接无法保存**：共享的连接校验要求所有类型都有 `host`/`port`，
  而隧道用的是 `localHost`/`localPort`/`remoteHost`/`remotePort`。
- **从 Telnet / RDP / VNC / 隧道标签页新建连接会存成 SSH 连接**：表单只看了已有连接的 `kind`。
- **快捷键此前只落库不注册**到 Electron，拨了等于没拨。
- **跨设备凭据静默失效**：备份/同步曾用本机主密钥加密字段，而主密钥由各库随机 salt 派生，
  换机后同一口令也解不开。改为用备份口令派生的字段密钥做**跨设备重加密**。
- **无头环境下窗口不出现**：Electron 45 默认走 Wayland，需显式 `--ozone-platform=x11`。
- 单实例锁未生效；托盘与窗口位置记忆接入（消除两个孤儿设置项）。
- **文件栏「两个下载」**：第二个按钮的图标是导出箭头，实际功能却是「用系统编辑器打开」，
  图标误导了视线。改为专用 `external` 图标 +「用系统程序打开」文案，并收进「⋯」浮层。
- **窄面板下文件名列被压成 0px**：两个根因叠加 —— ①CSS 容器查询**不作用于容器自身**，
  所以不能在根节点上设列模板变量；②`@container` 块原先写在基础规则**之前**，
  同特异性下被后出现的规则反超。改为直接命中 `.sftp-head` / `.sftp-row` 并把容器查询
  整体移到样式表末尾；列模板也从 `minmax(52px, 84px)` 区间列改回固定 px ——
  区间列与 `fr` 同排时会先长到上限，把名称列挤成 0。

### 性能

- **TCP_NODELAY**：ssh2 默认不设，而交互式 SSH 与文件传输都是"一问一答"的小包模式，
  每个往返都吃一次 Nagle + delayed-ACK。**实测 3MB 上传 57ms vs 6117ms（107 倍）**。
  已在 SFTP 通道、SSH 主会话与跳板机每一跳上设置。
- **IPC 域懒加载**：仅 `app` 域在启动时立即注册，其余 20 个域按首次调用加载。
- **输出合批**：SSH / PTY / Telnet / VNC 共用 16ms / 256KB 的合批器。
- **补全引擎**：语料不首屏加载（索引 15.4KB，明细按分类惰性 import）；命令名走前缀树；
  实测 5000 条合成语料下单次补全 0.396ms。

### 文档

- 新增本变更日志、`SECURITY.md`（漏洞报告方式与安全边界）、`CODE_OF_CONDUCT.md`。
- `docs/PERFORMANCE-GOALS.md` 记录实测口径与**已纠正的错误目标**（曾把宿主的固定开销当成自己的预算）。

### 关于"目标未达标"的一项更正

早期把「主进程空闲内存 ≤150MB」写成目标，优化到 162MB 仍不达标。
对照实验发现：**裸 Electron 45.2.3 只开一个空白窗口，主进程 RSS 就是 150MB** ——
那是宿主自身的地板。该版本应用的合理口径是看**差值**：本项目全部功能只占约 12MB。
