# 同步通道的安全模型（TLS）

> 多端同步默认走**标准 TLS 1.2/1.3**：服务端用 Node 内置的 `node:https` / `node:tls`，
> 客户端用内置的 `https.request` / `tls.connect`，**零 npm 依赖**，不引入任何自研密码协议。
>
> 后端要能直连公网（域名 80 被封、不想动 DNS、不想买证书也可以），所以身份信任沿用
> **SSH 式 TOFU（首次使用信任）**：服务端首次启用 TLS 时用 `openssl` 生成自签 X.509 证书，
> 客户端只钉扎**证书的 SHA-256 指纹**，不依赖 CA / DNS / 公网证书。
>
> 数据本身已是零知识密文；这一层保护的是**认证链路**（登录口令与会话令牌不被窃听/篡改）。
>
> **历史说明**：早期版本用过自研的 TSC/1 加密协议（X25519 / Ed25519 / HKDF-SHA256 /
> AES-256-GCM）及其冻结测试向量，现已**整体废弃并移除**（服务端实现、测试与
> `docs/fixtures/tsc1-*` 均已删除）。本文只描述当前 TLS 方案，并在末节保留旧方案的教训与边界。

---

## 1. 目标与非目标

**目标**
- 传输加密：TLS 1.2 / 1.3 保护登录口令、Bearer 令牌与同步请求；链路窃听者拿不到明文
- 服务端身份：客户端能确认"对面确实是我的服务器"——钉扎**证书 SHA-256 指纹**，无需 CA / DNS
- 使用标准实现：协议与握手由 Node 内置的 `node:https` / `node:tls`（OpenSSL）提供，
  不自研握手、记录层或密码学原语；本仓库没有自写的加密协议
- 防护降级：TLS 失败**绝不回退明文 HTTP**；明文 HTTP 只允许回环地址

**非目标（明确不做，不要误以为有）**
- 不隐藏"谁在连这台服务器"（流量分析）：链路观察者仍能看出同步频率、字节量等元数据
- 不防"首次连接就是中间人"——**首次连接是 TOFU**，必须靠**带外核对指纹**
- 不用 CA、不用 ACME/Let's Encrypt、不做证书吊销 / CT 审计；恢复钉扎的唯一方式是用户手动重信任
- 不做客户端证书认证；**TLS 不替代应用层登录**，连接后仍要 `login` 拿 Bearer 令牌
- 不做 NAT 穿透 / 代理协商（那是上层的事）

---

## 2. 部署形态与端口

| 端口 | 用途 | 暴露面 |
|---|---|---|
| `8787`（`T1000_PORT`） | HTTP，给反向代理 / 本机兼容用（默认绑定 `127.0.0.1`） | **仅回环**；公网经反代 TLS 暴露 |
| `8788`（`T1000_TLS_PORT`） | TLS 同步通道（HTTP/HTTPS 同一套 `/api/v1/*` 路由） | **可公网直连**，无反代 |

TLS 通道用独立端口，与 HTTP 不同链路：

- 8787 只允许回环访问（见 `docs/SELF-HOSTING.md` 的端口隔离），
  因此 `T1000_TRUST_PROXY=1`（采信 `X-Forwarded-For`）才是安全的；
- TLS 端口本来就要公网直连，**绝不采信 `X-Forwarded-For` / `X-Real-IP` / `Forwarded`**：
  TLS 请求进入共享路由前会剥掉这些头，限流与审计始终按真实 socket 地址计，
  即使服务端设置了 `T1000_TRUST_PROXY=1` 也一样。

环境变量（新旧名都支持，新名优先）：

| 变量 | 默认值 | 说明 |
|---|---|---|
| `T1000_TLS_ENABLE` | 未开启 | 设为 `1` 启用 TLS 监听；兼容旧名 `T1000_TSC1_ENABLE` |
| `T1000_TLS_PORT` | `8788` | TLS 端口；兼容旧名 `T1000_TSC1_PORT` |
| `T1000_TLS_HOST` | `127.0.0.1` | TLS 监听地址；公网直连需显式设 `::`（双栈）；兼容旧名 `T1000_TSC1_HOST` |
| `T1000_TLS_MAX_CONN_PER_IP` | `8` | 单 IP 并发 TLS 连接上限 |
| `T1000_TLS_HANDSHAKE_TIMEOUT_MS` | `10000` | TLS 握手超时（毫秒） |
| `T1000_DATA_DIR` | 见 `server/src/util.js` | 数据目录；TLS 证书位于 `<dataDir>/tls/` |

连接保护：在 accept 处按真实 IP 计数，超过单 IP 并发上限或握手超时会断开连接，
并记审计日志（**只记 IP 与原因，不记敏感数据 / 请求体 / 私钥**）。

---

## 3. 服务端证书与身份

首次以 `T1000_TLS_ENABLE=1` 启动时，服务端在 `<dataDir>/tls/` 生成自签 X.509 证书
（调用系统 `openssl` CLI，零 npm 依赖）：

| 文件 | 权限 | 说明 |
|---|---|---|
| `<dataDir>/tls/cert.pem` | `0644` | 证书（可公开） |
| `<dataDir>/tls/key.pem` | `0600`（目录 `0700`） | 私钥，**禁止出现在日志、响应或错误信息里** |

- 算法：EC P-256（openssl 生成）；CN `terminal-1000-sync`；
  SAN 至少包含 `DNS:localhost`、`IP:127.0.0.1`、`IP:::1`；有效期 3650 天
- 启动日志会打印证书指纹，供用户在服务器本机带外核对
- 只读查看当前指纹（**不自动生成、只读、不打印私钥**；证书不存在时报错提示）：

```bash
node server/src/tls/identity.js --fingerprint
```

**指纹定义**：`SHA-256(DER(cert))` 的十六进制前 16 字节，即 **32 个小写 hex 字符、无空格**
（下文称 raw fingerprint）。给用户看时按每 4 字符一组显示为 **8 组 4 字符**，便于口述/抄写核对：

```
abcd ef01 2345 6789 9abc def0 1234 5678
```

客户端 `fingerprintOfCert(certPem)` 与服务端 `identity.js` 必须使用同一算法
（先解析 PEM 得到 DER，再 `sha256(DER)` 取前 16 字节）。

**证书轮换的后果**：`cert.pem` / `key.pem` 丢失、损坏或重新生成后，所有已钉扎客户端都会
校验失败，只能由用户在另一条可信渠道核对新指纹后手动重新信任；服务端没有自动恢复流程。
请像保管主机密钥一样备份 `<dataDir>/tls/`，并严格限制 `key.pem` 的读权限。

---

## 4. 客户端信任（TOFU）与钉扎

客户端钉扎的是**具体证书**：设置项 `sync.pin = { fingerprint, cert }`（`cert` 为 PEM）。
`sync.transport` 默认 `'tls'`。

### 4.1 首次连接：核对指纹后钉扎

1. 用户点「探测服务端身份」→ 主进程 `sync.inspectServer`（客户端 `probeServer`）只建立
   **TLS 握手并读取对端证书，不发送任何应用数据**；返回 `{ fingerprint, cert }`
2. 界面展示指纹（8 组 4 字符）并提示：请对照**服务器本机日志**或
   `node server/src/tls/identity.js --fingerprint` 的输出，确认两处一致
3. 用户确认后 `sync.trustServer({ fingerprint, cert })`：主进程先校验
   `fingerprintOfCert(cert) === fingerprint`，再写入钉扎 `{ fingerprint, cert }`
4. `sync.forgetServer` 清除钉扎（写 `pin: null`）并关闭已建连接；清除后需要重新确认

未钉扎时不会静默信任：直接登录/同步会得到 `UNTRUSTED_SERVER`
（`UNAUTHORIZED`，`detail.fingerprint` 带本次探测到的指纹），界面据此直接进入确认流程。

### 4.2 已钉扎连接：校验证书，不符即拒绝

连接时用 `node:https` 发请求：

- `ca: [pin.cert]`、`rejectUnauthorized: true`（自签证书只信任已钉扎的那一张）
- 自定义 `checkServerIdentity`：比较对端证书**完整 SHA-256** 与 `pin.cert` 的 SHA-256，
  不一致立刻 `throw`。该检查发生在 TLS 握手阶段、**请求数据写入之前**，
  因此伪造服务端拿不到任何应用层数据（令牌、口令、同步内容）
- 钉扎不一致 → `SERVER_IDENTITY_CHANGED`（`FORBIDDEN`，`detail.expected` / `detail.actual`
  带两个指纹），界面显示**常驻的中间人告警**，而不是"请核对后信任"

### 4.3 绝不回退明文

任何 TLS 失败（握手失败、证书不符、超时）都**不退回明文 HTTP**：有退路就有降级攻击。
`http` 传输方式仅允许回环地址（`127.0.0.1` / `localhost` / `::1`）；指向非回环地址会被主进程
直接拒绝：`FORBIDDEN` + `detail.code = 'PLAINTEXT_NOT_ALLOWED'`。

### 4.4 端点与设置兼容

- 端点写法：`tls://host:port`；也接受 `https://host:port`，以及用户填
  `http://host:port` 指向 TLS 端口（按传输方式走 TLS）。**必须显式带端口**；
  TLS 端口与服务端 HTTP 端口相互独立
- 旧设置迁移：旧 `sync.transport = 'tsc1'` 视作 `'tls'`；
  旧 `pin.publicKey`（TSC/1 遗留）不兼容，按未钉扎处理（忽略/清空），
  不能拿旧 pin 去比对证书而误报"中间人"

---

## 5. 应用层（与 HTTP 共用）

TLS 只改变传输，应用层与 HTTP **完全同一套**：

- 请求/响应仍是 `/api/v1/*` JSON（`health` / `register` / `login` / `blobs` 等），
  认证仍是 `Authorization: Bearer <token>`；**TLS 不替代登录**
- HTTP 与 HTTPS 共用同一个请求处理 handler：路由、鉴权、限流、错误码、响应头不复制第二份，
  避免两套行为漂移
- 限流语义不变：认证接口触发限流仍回 `429` + `retry-after`；失败锁定不因一次成功而解除
- TLS 端口在进入 handler 前移除 `x-forwarded-for` / `x-real-ip` / `forwarded`，
  限流按真实 socket IP 计（见 §2）

---

## 6. 保留自旧 TSC/1 的教训与边界（均已被 TLS 方案继承）

早期自研 TSC/1 已移除，但评审与实战中留下的教训仍然适用，写在这里防止重犯：

1. **TOFU 窗口期无法消除**：首次连接可能已经是中间人。必须让用户有机会带外核对指纹，
   严禁"未钉扎就自动信任且不提示"。
2. **身份变化 ≠ 首次连接**：已钉扎服务端换证书时，必须显示**常驻的中间人告警**并带
   expected / actual；不能退化成"请核对后信任"。此路径有端到端验收
   （`scripts/acceptance.mjs` 的 S21，基于真实 `startTlsServer` 与 `tls://127.0.0.1:<port>`）。
3. **硬性禁止回退明文**：曾经把"握手失败退回 HTTP"列为独立不变量；换成 TLS 后同样成立。
4. **TLS 端口不采信 `X-Forwarded-For`**：TLS 端口前面没有反代；共享路由时必须显式剥离
   代理头，否则限流可被绕过。
5. **错误必须结构化**：不要从错误文案里用正则抠指纹；`UNTRUSTED_SERVER`、
   `SERVER_IDENTITY_CHANGED`、`PLAINTEXT_NOT_ALLOWED` 都通过 `detail` 传机器字段。
6. **旧设置要迁移而非报错**：旧 `transport: 'tsc1'` 迁移为 `'tls'`；旧 `pin.publicKey`
   要忽略/清空，不能让旧钉扎触发误报。
7. **私钥/证书保护**：私钥 `key.pem` 仅 `0600`，绝不写日志/响应；启动日志只打印公开指纹。
8. **没有流量分析防护**：TLS 隐藏内容，但链路观察者仍能看出连接时间、频率与大致字节量。
   不要声称有 padding 或抗流量分析能力。
9. **连接/握手资源保护**：公网暴露需要单 IP 并发上限与握手超时；超限/超时只记 IP 与原因。

---

## 7. 已知薄弱处（如实记录）

- **首次连接 TOFU**：见 §4.1 与 §6.1；指纹必须通过另一条可信渠道核对
  （服务器本机日志 / `--fingerprint`）。
- **无 CA / 无吊销 / 无 CT**：证书是自签的，信任完全来自客户端钉扎；
  恢复只有手动重新核对与重信任。证书有效期 3650 天，过期后握手失败，需要重签并重新钉扎。
- **服务端保存长期私钥**：`key.pem` 泄露意味着攻击者可以冒充服务器
  （但它不能解密更早录下的 TLS 会话——TLS 1.2/1.3 使用临时密钥交换时具备前向保密；
  这依赖 Node/OpenSSL 的默认配置，不是本方案的额外保证）。
- **未做形式化验证**：TLS 协议栈来自 Node/OpenSSL；本仓库只验证集成方式
  （钉扎比较、禁止回退、代理头剥离、连接限制等），不声称对协议实现做过审计。
- **依赖系统 `openssl`**：服务端首次生成证书需要 `openssl` CLI；无 `openssl` 时无法自动建证，
  应改用预先准备好的证书文件并确保指纹核对流程照常执行。

---

## 8. 验证与验收

服务端启用 TLS（首次启动会建 `<dataDir>/tls/` 并打印指纹）：

```bash
cd server
T1000_TLS_ENABLE=1 T1000_TLS_HOST=:: node src/index.js
node src/tls/identity.js --fingerprint     # 只读打印当前证书指纹
```

真机门控验收（需部署好的 TLS 后端）：

```bash
cd apps/desktop
T1000_TLS_E2E=<你的域名或IP>:8788 pnpm vitest run src/main/services/sync/tls.remote.test.ts
# 兼容旧环境变量名：T1000_TSC1_E2E
```

覆盖：探测证书指纹与服务端日志一致 → 注册 → 推送 → 拉回逐字节一致 →
无令牌仍 401（加密不替代认证）→ 未钉扎被拒 `UNTRUSTED_SERVER`（带指纹）→
证书不符被拒 `SERVER_IDENTITY_CHANGED`（带 expected / actual，且不发送数据）→
明文 HTTP 打 TLS 端口失败且不挂死。

服务端单元测试（`cd server && npm test`）还应覆盖：证书指纹与 `identity.js` 一致、
`T1000_TRUST_PROXY=1` 下 TLS 端口伪造 `X-Forwarded-For` 仍按 socket IP 计、
单 IP 并发上限与握手超时、以及既有 HTTP 测试无回归。
