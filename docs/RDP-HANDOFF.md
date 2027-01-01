# RDP 子系统交接（自研协议栈）

面向接手 `apps/desktop/src/main/services/rdp/` 的下一个 agent 会话。
读完这一份即可继续，不需要回溯历史对话。
最后更新：2026-11-28

> 仓库提交：`51076f1 fix(rdp): 虚拟通道缺 CHANNEL_PDU_HEADER、DVC 能力集多写 4 字节…`
> 本文件只讲 RDP 协议栈；项目全貌见 [README](../README.md)。

---

## 1. 一句话现状

**协议栈已经能连上真 Windows / xrdp 并操作桌面**（NLA 登录 → MCS → 激活 → 位图 →
键盘鼠标 → 动态分辨率）。剪贴板两个方向在 xrdp 0.10.1 真服务端上已实测双向通过；
2027-01-01 复盘发现原“本地→远端卡死”报告是**测试脚本同步 execFileSync 阻塞事件循环**
造成的死锁，见 §5.6。

| 能力 | 真 Windows | 说明 |
|---|---|---|
| NLA / CredSSP 登录 | ✅ | 密码错会明确报错，不再静默断连 |
| MCS + 激活 + 位图 | ✅ | 1280x800，shadow 侧 160fps 基准 |
| 键盘 / 鼠标 | ✅ | 快速路径，含粘滞修饰键 |
| DisplayControl 动态分辨率 | ✅ | 1280x800 → 1024x768 实测通过 |
| CLIPRDR 剪贴板 远端→本地 | ✅ | FORMAT_LIST → LOCK → RESPONSE → DATA_REQUEST → DATA_RESPONSE 全链路实测通过 |
| CLIPRDR 剪贴板 本地→远端 | ✅ | xrdp 0.10.1 双向实测通过；Windows 测试改异步后待真机复验（见 §5.6） |
| 安卓侧复用 | ⚠️ | 代码同源（`node-host` 直接打 `apps/desktop` 主进程），但没在真机复验 |

测试现状：`src/main/services/rdp` 下 **110 passed / 9 skipped**（跳过的都是需要
真机环境变量的 e2e）。typecheck 双端 0 错误。

> 2026-11-28 更新（提交 `90c64a2`）：两个根因已修 —— ① `drainStream` 的 fastpath
> 解析异常会把读循环永久卡死（这才是"服务端不说话"的真相）；② CLIPRDR 长格式名
> 编码错成 UTF-8 + 单字节 NUL（远端注册出名为 `Ā` 的垃圾格式）。见 §5.5。

---

## 2. 代码地图

```
apps/desktop/src/main/services/rdp/
├── client.ts                  # 状态机 + 收发主循环（唯一有副作用的地方）
├── index.ts                   # 对上层（IPC/manager）的门面
├── scancode.ts                # 字符 → PS/2 扫描码
├── protocol/
│   ├── buffer.ts              # ByteReader / ByteWriter / BER 长度
│   ├── mcs.ts                 # X.224 + MCS + GCC（CS_CORE/CS_SECURITY/CS_NET）
│   ├── security/
│   │   ├── md4.ts             # MD4 + NTOWFv1
│   │   ├── ntlm.ts            # NTLMv2 消息构造 + RC4
│   │   └── credssp.ts         # TSRequest / 通道绑定 / TSCredentials / seal
│   ├── caps.ts                # 服务端能力集解析
│   ├── activation.ts          # Share Control/Data、Confirm Active、finalization
│   ├── fastpath.ts            # 快速路径（位图 + 输入）
│   ├── slowpath.ts            # 慢速路径分发
│   ├── bitmap.ts / rle.test.ts / planar.test.ts / orders.ts
│   └── channels/
│       ├── cliprdr.ts         # 剪贴板
│       ├── drdynvc.ts         # 动态通道复用
│       └── displaycontrol.ts  # 分辨率
└── rdp.windows.e2e.test.ts    # 真 Windows 验收（4 例）
```

`client.ts` 的读循环只有两种模式，混用会死锁：
- `pull`：上层主动要"下一条消息"（X.224 应答 / MCS 应答 / CredSSP 的 TSRequest）
- `stream`：进来什么就解析什么（激活之后）

---

## 3. 怎么验

### 3.1 不带真机的部分（随时可跑）

```sh
cd apps/desktop
TMPDIR=/home/mosfet/dsh1/_tools/tmp npx vitest run src/main/services/rdp
```

沙箱里 `ulimit -v` 只有 4GB，vitest 会 `WebAssembly.instantiate: Out of memory`，
必须走宿主通道：

```sh
cat > /tmp/rdp-tests.sh <<'EOF'
#!/bin/bash
cd /home/mosfet/dsh1/terminal-1000/apps/desktop || exit 1
export TMPDIR=/home/mosfet/dsh1/_tools/tmp
export PATH=/home/mosfet/.workbuddy/binaries/node/versions/22.22.2/bin:$PATH
./node_modules/.bin/vitest run src/main/services/rdp --reporter=dot --no-color
EOF
bash /home/mosfet/dsh1/_tools/run-on-host.sh /tmp/rdp-tests.sh 280
```

### 3.2 真 Windows（4 例）

```sh
cat > /tmp/rdp-win.sh <<'EOF'
#!/bin/bash
set -u
cd /home/mosfet/dsh1/terminal-1000/apps/desktop || exit 1
export TMPDIR=/home/mosfet/dsh1/_tools/tmp
export PATH=/home/mosfet/.workbuddy/binaries/node/versions/22.22.2/bin:$PATH
export T1000_RDP_WIN=<windows-host>:3389
export T1000_RDP_USER=<账号> T1000_RDP_PASSWORD=<口令>
export T1000_RDP_WIDTH=1280 T1000_RDP_HEIGHT=800
export T1000_RDP_WIN_PS=/home/mosfet/dsh1/_tmp/win.cjs      # ssh2 小工具：--ps / --put / --get
export T1000_RDP_WIRE=1                                       # 逐字节打线路
./node_modules/.bin/vitest run src/main/services/rdp/rdp.windows.e2e.test.ts \
  --reporter=verbose --no-color
EOF
bash /home/mosfet/dsh1/_tools/run-on-host.sh /tmp/rdp-win.sh 480 > /tmp/win.log 2>&1
```

`T1000_RDP_WIRE=1` 时 stderr 会有三类行，排障全靠它们：

| 前缀 | 含义 |
|---|---|
| `>>` / `<<` | 完整 TPKT / TLS 明文段（含 CredSSP 的 DER） |
| `[vchan]` | 虚拟通道入口：通道号、映射到哪个通道名、原始 24 字节头 **+ 剥壳后的 payload** |
| `[clip]` | CLIPRDR 每条消息的 msgType / flags / dataLen / 当前 ready |

`T1000_RDP_CREDSSP_DUMP=<path>` 会把 CredSSP 首包原文落盘，用来和真客户端逐字节比。

---

## 4. 已经打通的：真机验证过的关键点

### 4.1 CredSSP 的完整五步（最容易只做一半）

```
1. client → TSRequest{ negoTokens: NTLM NEGOTIATE }            93B
2. server → TSRequest{ negoTokens: NTLM CHALLENGE }           262B
3. client → TSRequest{ negoTokens: AUTHENTICATE, pubKeyAuth, clientNonce }
4. server → TSRequest{ pubKeyAuth: <seal 过的公钥回声> }       59B  ← 不是"认证成功"！
5. client → TSRequest{ authInfo: <seal 过的 TSCredentials> }
   （HYBRID_EX 再加一条 4 字节 AUTHZ 结果，普通 HYBRID 没有）
```

第 4 步最坑：它看起来像"认证通过"，实际是**服务端公钥回声**，必须
`seal.unseal()` 解开、比对 `SHA256("CredSSP Server-To-Client Binding Hash\0" || nonce || 公钥)`，
然后**再发第 5 步的凭据**。漏掉第 5 步时 Windows 不给任何错误码，直接在接下来的
MCS Connect Initial 上断连 —— 现象极像"我们的 MCS 包被拒"，实测把 xfreerdp 的
451 字节 MCS 原包重放过去也一样断，浪费了大半天。

NTLM seal 的四个易错点（[MS-NLMP] 3.4.4，已对齐 FreeRDP `ntlm_EncryptMessage`）：
1. `digest = HMAC_MD5(signingKey, seq(4,LE) || data)`
2. **先**用 RC4 流加密 data，**再**用同一条流加密 `digest[0..8]`（顺序反了长度一样但解出来是乱码）
3. 签名 = `version(4,LE=1) || checksum(8) || seq(4)`
4. 收发两套密钥（client-to-server / server-to-client 魔术串）+ 两条独立 RC4 流 + 两个独立序号

### 4.2 MCS / 通道

- `CS_CORE.serverSelectedProtocol` 必须填 X.224 真实协商结果（请求 `SSL|HYBRID|HYBRID_EX`
  = `0x0b`，Windows 选 `0x08`）。写死会让 Windows 直接丢 MCS Connect Initial，且**完全静默**。
- `CHANNEL_DEF.options` 里的 `CHANNEL_OPTION_INITIALIZED(0x80000000)` **必填**。
  不填时服务端照样回 `ChannelJoinConfirm` 成功，但之后一个字节都不发。
  对齐真客户端：cliprdr `0xc0a00000`、drdynvc `0xc0800000`。
- 加入顺序被服务端状态机强制：user 通道 → 全局通道 → 各虚拟通道。
- **静态虚拟通道的 userData 一定以 8 字节 `CHANNEL_PDU_HEADER` 开头**
  （`length(u32) | flags(u32)`，FIRST=0x1 / LAST=0x2 / SHOW_PROTOCOL=0x10）。
  收发都要处理；`client.ts` 里是 `wrapChannelPdu()` / `takeChannelPayload()`。
  漏了它时：收到的 DVC/CLIPRDR 报文被当成垃圾丢掉，发出去的东西服务端一直等一个
  不会来的数据块 —— 全程零报错。
- `DYNVC_CAPS_RSP` **只有 4 字节**（`0x50 | pad | version(u16)`）。
  `CAPS_REQ` 在 version ≥ 2 时才追加 4 个 `PriorityCharge` 配额，**响应里没有**。
  多写 8 字节会让 drdynvc 流整体错位（现象：DVC 协商成功但永远收不到 CREATE）。
- `DYNVC_DATA` 没有长度字段，只有 `DATA_FIRST` 有。

### 4.3 反应激活

`Deactivate-All` 会先把 state 退回 `'activation'`，所以判断"是否反应激活"必须用
`everActive` 这类历史标志，**不能**用 `state === 'active'` —— 否则永远回不到 active，
输入和刷新全被拦（`activationSettlingUntil` 那段注释也提到过相关时序）。

---

## 5. 剪贴板问题记录（含 2027-01-01 更新，见 §5.6）

### 5.1 现在的行为

- 通道能就绪：`[clip] msg=0x7 (CLIP_CAPS)` → `0x1 (MONITOR_READY)` → 我们回 caps + 格式列表
- 服务端会 ACK：`[clip] msg=0x3 flags=0x1 (FORMAT_LIST_RESPONSE OK)`
- 甚至收到 `msg=0xa (TEMP_DIRECTORY)`，说明它认可我们的能力集（开了文件剪贴板）
- **但此后什么都不来**：会话里复制东西不转发 `FORMAT_LIST`，远端粘贴也不发
  `FORMAT_DATA_REQUEST`。两个方向都哑。

### 5.2 已经排除的

| 假设 | 排除方式 |
|---|---|
| 是我们通道没加入 / 加入参数错 | `[vchan]` 显示 clip=1004 映射正确，`ChannelJoinConfirm` 全 0 |
| FORMAT_LIST 格式写错 | 服务端回 `RESPONSE_OK`；长格式名开/关两种编码都试过 |
| 能力集不匹配 | 已按服务端声明的 `generalFlags` 原样回（0x3e），服务端因此打开了文件剪贴板 |
| 时序（caps 该在 MONITOR_READY 前还是后） | 两种都试过；FreeRDP 是后者，我们现在也是后者 |
| 会话陈旧 / rdpclip 卡死 | 加过 `logoffDesktopSession()` 每次新建会话，无效 |
| 需要先有输入 | 加过 mouseMove，无效 |
| 环境坏了 | **同一台 Windows 上 xfreerdp 双向都正常**（脚本见 §6.2） |

### 5.3 下一步最该试的一件事

用 `WITH_DEBUG_CLIPRDR=ON` 重新构建的 xfreerdp（构建方法见 §6.3）抓到的真客户端序列：

```
recv CB_CLIP_CAPS (dataLen 16, version 2, flags 0x3E)
recv CB_MONITOR_READY
send CB_CLIP_CAPS        Cliprdr Sending (24 bytes)   ← 8 头 + 16 数据
send CB_FORMAT_LIST      Cliprdr Sending (8 bytes)    ← numFormats: 0（空表！）
recv CB_FORMAT_LIST_RESPONSE OK
… 之后 rdpclip 才开始正常转发 …
```

**我们在 `MONITOR_READY` 之后发的是带 `CF_UNICODETEXT(13) + CF_TEXT(1)` 两项的非空表**
（整包 16/18 字节）。差异很明确：真客户端在没有本地文本时发的是**空格式列表**
（`dataLen = 0`，整包 8 字节）。

第一个实验就做这个：`CliprdrChannel.formatListPdu()` 在 `localText === ''` 时返回
`encodeFormatList([], longNames)`（即 8 字节空包），看远端→本地是否立刻活过来。
注意要**发空表**，不是"不发" —— 之前把整条消息省掉的做法（clip5 那次）是错的。

第二个候选（如果空表还不够）：真客户端在收到服务端 `FORMAT_LIST` 时会先发
`CB_LOCK_CLIPDATA`（12 字节整包，clipDataId 递增）再发 `FORMAT_LIST_RESPONSE`。
我们现在直接回 RESPONSE。等能收到 FORMAT_LIST 后照做。

第三个候选：`CB_FORMAT_DATA_REQUEST` 发出前是否要先 LOCK 服务端数据。同理。

### 5.5 本轮已解决 / 剩余问题（2026-11-28）

**已解决的两个根因**

1. **读循环被坏帧卡死**（`client.ts` `drainStream`）。真 Windows 的某个位图 PDU 让
   `parseBitmapUpdate` 抛 `RDP 数据不足`，异常逃出 `drainStream` 后 `inbox` 不前进，
   之后每个数据块都在同一段字节上重试再抛（日志里能看到 666 次 unhandled），
   排在后面的**所有慢速路径消息**（CLIPRDR、DynamicVC）永远轮不到。
   现在 catch 后丢弃该批字节 + `logUnknown('fastpath-parse-failed')` +
   `lastParseError` 留痕，帧边界不破坏、下一帧重绘。
   → 远端→本地剪贴板**立刻全链路打通**，这也是之前所有"服务端 ACK 后沉默"的真相。

2. **CLIPRDR 长格式名编码**（`encodeFormatList` / `parseFormatList`）。
   [MS-RDPECLIP] 2.2.2.1.1.1 规定名字是 **UTF-16LE + 0x0000**；我们写成 UTF-8 +
   单字节 NUL，服务端按 UTF-16 读时把空名第二个 0x00 与下一条 formatId 首字节
   拼成 U+0100 —— 实测远端剪贴板出现名为 `Ā` 的垃圾格式，整表错位。
   修好后远端注册的格式恢复为 `[UnicodeText, Text, CanIncludeInClipboardHistory, CanUploadToCloudClipboard]`，
   rdpclip 开始对我们发 `CB_FORMAT_DATA_REQUEST`。
   验证手法：交互会话里 `[System.Windows.Forms.Clipboard]::GetDataObject().GetFormats($false)`。

顺带把时序对齐了真客户端（FreeRDP 源码 + WITH_DEBUG_CLIPDRR 抓包）：
- 本地无文本时 MONITOR_READY 后发**空表**（8 字节整包），不是非空表；
- 收到服务端 FORMAT_LIST：`UNLOCK(旧) → LOCK(新) → RESPONSE → DATA_REQUEST(13)`；
- 取到数据后 `UNLOCK`；
- CLIENT_CAPS 只声明 `USE_LONG_FORMAT_NAMES(0x02)`，**不要回显**服务端的 0x3E
  （回显会让 rdpclip 按"文件剪贴板客户端"对待、回 TEMP_DIRECTORY）。

**剩余问题：本地→远端卡在 Windows 延迟渲染完成**

现状证据（都在真机复现过）：
- rdpclip 收到我们的非空 FORMAT_LIST 后回 `FORMAT_LIST_RESPONSE OK`；
- 远端 `Get-Clipboard`/`GetData('UnicodeText')` 时 rdpclip 发来
  `CB_FORMAT_DATA_REQUEST(formatId=0x0d)`；
- 我们回的 `CB_FORMAT_DATA_RESPONSE` 字节级正确：`msgType=5, flags=0x0001,
  dataLen=48`，载荷 UTF-16LE + 0x0000，CHANNEL_PDU_HEADER `len=56 | flags=0x13`；
- 但远端读取线程**一直挂起**，直到客户端断开才返回空串（rdpclip 明显没把数据交出去）。

已排除的变量：空表时机、caps flags（0x02/0x2E/0x3E）、SHOW_PROTOCOL 标志、
只声明 CF_UNICODETEXT、回包不带结尾 NUL、200ms 后重发一次回包、
修复 `logoffDesktopSession()` 的会话号（本机是 3 不是 1）、换新会话重建 rdpclip。

**下一步建议**：拿一份"真客户端本地→远端成功"的 CLIPRDR 逐字节流水做对照。
本机 `xfreerdp`（WITH_DEBUG_CLIPDRR）**在裸 Xvfb 下不会发非空 FORMAT_LIST**
（XFIXES 有了、xsel 也成功设置选择，但它的 `clipboard->owner` 变化路径不触发，
日志里只有握手那条空表），所以拿不到对照 —— 需要一个能真正公告剪贴板的 X/桌面环境
（带窗口管理器的 X 会话、或 weston headless + wl-copy），或者一台跑 mstsc 的 Windows
对着我们的 `freerdp-shadow-cli`（shadow 侧没有剪贴板，此路不通）。
另一个可查方向：Windows 端 `rdpclip.exe` 是否要求客户端在每次 DATA_RESPONSE 前
先收到并回 `CB_LOCK_CLIPDATA`（本机实测它并不发 LOCK）。

### 5.4 环境噪声（别被它误导）

`rdpclip.exe` 只在**会话第一次被建立**时发 `CLIP_CAPS + MONITOR_READY`。
反复重连到同一个已断开的会话时，它一个字节都不发 —— 看起来像"客户端坏了"，
其实 xfreerdp 重连第二次也一样哑。所以：**跑剪贴板用例前先 logoff 掉旧会话**
（测试里已经有 `logoffDesktopSession()`）。

⚠️ **会话号未必是 1**：这台测试机 console=2、RDP 会话实测落在 3，
`logoffDesktopSession()` 默认 `T1000_RDP_WIN_SESSION=1` 是个空操作。
跑剪贴板用例时用 `query session` 看真实会话号并
`export T1000_RDP_WIN_SESSION=<真实号>`，否则 rdpclip 不会重建。

### 5.6 2027-01-01 更新：本地→远端其实已经通了，旧结论是测试死锁

在一台 Debian 13 + xrdp 0.10.1 + LXQt（只监听 IPv4 3389）测试环境上复测：

- 用**异步**子进程运行远端 `xsel -b -o` / `xclip`：
  - 本地 `client.setClipboardText(token)` → 远端 xsel 读到同一 token，`rc=0`；
  - 远端 `xclip -i` 设置剪贴板 → 客户端 `clipboard` 事件收到同一 token。
- 根因复盘：原 Windows e2e 的 `ps()` / `put()` / `runInteractive()` 都用
  `execFileSync` 调远端 PowerShell/SSH。远端 `Get-Clipboard` 等待 rdpclip 向客户端发
  `CB_FORMAT_DATA_REQUEST` 时，测试进程的 Node 事件循环被同步调用完全占住，
  RdpClient 的 socket `data` 回调根本轮不到，自然无法回 `CB_FORMAT_DATA_RESPONSE`；
  直到远端命令超时或客户端断开才恢复——这与“rdpclip 挂起、断开才返回空串”的现象
  完全吻合，并不是协议栈本身的问题。
- 已把 `rdp.windows.e2e.test.ts` 的远端调用全部改成异步 `execFile` + `await`
  （`runInteractive` / `ps` / `put` / `logoffDesktopSession`）。Windows 真机复验仍需
  在有 **T1000_RDP_WIN / T1000_RDP_WIN_PS** 环境时执行；xrdp 侧已经验证协议连线正确。
- 同时落地：渲染层全局剪贴板轮询桥（`lib/clipboardSync.ts` + `lib/sessionClipboard.ts`），
  RDP/VNC 双向自动同步本地→远端和远端→本地；VNC 域补 `sendClipboard` IPC、
  `clipboardShare` 连接开关，并默认按 RGBA 字节序请求像素格式（去掉渲染层整屏 B/R 换位）。

---

## 6. 工具与环境

### 6.1 宿主机执行通道

沙箱 `ulimit -v` 硬限 4GB 改不动，任何 vitest / electron 都要在宿主跑：

```sh
bash /home/mosfet/dsh1/_tools/run-on-host.sh <脚本> [超时秒数]
```
脚本 stdout/stderr 自动重定向到 `<脚本>.<runid>.log`，退出码写到 `.code`，
本脚本等它出现再返回。日志想马上看就自己在脚本里 `tail` 出来。

### 6.2 用 xfreerdp 做对照实验（判断"是客户端错还是环境错"）

```sh
# 本机需要一个 X：Xvfb :99
Xvfb :99 -screen 0 1280x800x24 &
DISPLAY=:99 xfreerdp3 /v:<windows-host> /u:<账号> /p:<口令> /cert:ignore \
  /size:1280x800 /bpp:32 -gfx +clipboard &
# 本地→远端：往 X 剪贴板写，然后在**交互会话**里 Get-Clipboard
printf 'PROBE-L2R' | xsel -b -i
# 远端→本地：交互会话 Set-Clipboard，然后读 X
xsel -b -o
```

**必须**在交互会话（session 1）里读写，SSH 落在 session 0、剪贴板永远是空的。
现成的交互会话跑法：上传 payload 到 `C:/t1000/xxx.payload.ps1`，再
`powershell -File C:\t1000\run-interactive.ps1 -Script <payload> -WaitSeconds 30`
（`New-ScheduledTaskPrincipal -LogonType Interactive`），读回 `C:/t1000/xxx.out.txt`。
完整脚本见 `_tools/tmp/xf-clip-dbg.sh`（本轮留下的，可复用）。

### 6.3 带剪贴板调试的 xfreerdp（已构建好）

源码在 `_tools/freerdp-src`（v3.32.2），带 `WITH_DEBUG_CLIPRDR` 的构建：

```sh
_tools/freerdp-src/build-clipdbg/client/X11/xfreerdp
```

重编（约 40 秒）：

```sh
cd _tools/freerdp-src && cmake --build build-clipdbg --target xfreerdp -j 12
```

配置时踩过两个坑：默认 `find_package(ICU REQUIRED)` 会失败，
要 `-DWITH_UNICODE_BUILTIN=ON`；`/gfx:off` 是新版语法，旧版用 `-gfx`。

它的日志里 `com.freerdp.channels.cliprdr.client` 会逐条打出 msgType / dataLen /
numFormats / format id，是现在唯一能拿到的"真客户端在剪贴板上到底做了什么"。

### 6.4 Windows 测试机

一台 VirtualBox 上的 Windows 11（`Administrator` / 见用户提供的口令），
只开 22 + 3389。运维要点：

- **开机后可能黑屏卡死**：`VBoxManage controlvm <vm> reset` 复位，再用控制台键盘注入登录
  （`keyboardputscancode 1c 9c` 回车 → `keyboardputstring <口令>` → 回车），
  脚本见 `_tools/tmp/win-recover.sh`
- 防火墙/服务被冲掉时（22 与 3389 都不通）：登录后跑
  `Set-NetFirewallProfile -All -Enabled False; Start-Service TermService; Start-Service sshd`
- **探测端口不要用 `cat < /dev/tcp/host/port`** —— RDP 服务端不主动发数据，
  这个写法永远"不通"，会误判成机器没起来。用
  `exec 3<>/dev/tcp/host/port` 或 `nmap -p3389`
- 计划任务跑 `.ps1` 必须 **UTF-8 with BOM**，否则 PowerShell 5.1 按 ANSI 读，中文注释会把括号对搞坏

---

## 7. 待办（按优先级）

1. **Windows 真机复验剪贴板双向**：测试 harness 已改异步（§5.6），有测试机后
   把 `rdp.windows.e2e.test.ts` 里两个 `剪贴板 …` 用例跑绿；xrdp 侧已实测通过。
2. 剪贴板跑通后，把纯文本扩到图片/文件（`CB_STREAM_FILECLIP` 那套），
   或者明确在 UI 上说明只支持文本。
3. 安卓侧复验：`apps/android/node-host` 是把 `apps/desktop` 主进程打成 bundle，
   代码自动继承，但**没在真机跑过 RDP**。建议先在 Waydroid 上验一次
   （`_tools/host-android-build.sh`，注意先 `electron-vite build`）。
4. 跑一遍全量单测 + 帧数基准（`rdp.e2e.test.ts` 里的 shadow 侧用例），
   确认这轮改动没回退吞吐。

## 8. 别踩的坑（本子系统专有）

- **不要相信"服务端没报错就是成功"**：Windows 在 CredSSP 半途、MCS 阶段、
  虚拟通道参数不对时都是静默断连。要么有 ACK，要么就没有。
- **不要相信 `cat < /dev/tcp`**（见 §6.4）。
- 虚拟通道的字节布局要看 `[vchan]` 打出来的 **payload**（剥壳后），不是原始 TLV。
- 改 `client.ts` 的几何/时序后，先量 `this.desktopWidth/Height` 与
  `parseServerCapabilities` 的结果，再怀疑渲染层。
- `logUnknown()` 会把异常吞成一条 `state` 事件（`收到未处理的更新 …`），
  测试里 `h.states` 才看得到 —— 排障时记得把它打出来。
