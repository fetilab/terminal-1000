# 自建同步后端部署指南

同步是**可选功能**：不部署任何后端，terminal-1000 就是纯本地应用。
自建后端后，**服务端只存密文**（零知识加密），解密密钥由你的「同步口令」派生、只存在于客户端。

后端是 `server/` 下的**零 npm 依赖**纯 JS 程序：只需一个 Node ≥ 22 和一个数据目录，
没有数据库、没有编译步骤。推荐路线是 **TLS 加密端口公网直连**（无需域名与 CA 证书），
反向代理只是可选支线。

> 历史说明：早期的自研 TSC/1 加密通道已废弃并移除，当前实现是标准 TLS 1.2/1.3
> （Node 内置 `node:https` / `node:tls`）。旧客户端设置会自动按 TLS 处理，但旧通道端口与新客户端不兼容。

---

## 1. 架构与端口

| 端口 | 用途 | 暴露策略 |
|---|---|---|
| **8787**（HTTP 明文） | 给反向代理 / 本机调试用 | **仅回环**。绝不直接暴露公网 —— 登录口令在登录瞬间明文过网 |
| **8788**（TLS） | 加密通道，公网直连，**推荐路线** | 需 `T1000_TLS_ENABLE=1`；防火墙放行 8788 即可，**前面不需要也不建议加反代** |

两个端口跑的是**同一套路由、鉴权与限流逻辑**（TLS 监听复用同一个 `dispatch`），
区别只在传输层。客户端默认使用 TLS 通道（`transport: 'tls'`）。

数据目录（`T1000_DATA_DIR`，默认 `./data`）存：

```
<dataDir>/                  # 账号、令牌摘要、密文 blob
<dataDir>/tls/cert.pem      # 自签 TLS 证书（0644，可公开），首次启用 TLS 启动时自动生成
<dataDir>/tls/key.pem       # 证书私钥（0600，目录 0700），绝不进日志
```

## 2. 部署步骤

以下以参考部署的布局为例（服务器 `192.168.1.187`，数据在独立机械盘），
路径、用户名按你的环境替换。

### 2.1 前置条件

- **Node ≥ 22**（`node --version` 确认；零 npm 依赖，不需要 `npm install`）
- **openssl** CLI（首次启用 TLS 时用来生成自签证书，之后只在启动时读取）

### 2.2 目录规划

```bash
sudo useradd -r -s /usr/sbin/nologin t1000-sync     # 专用低权限用户
sudo mkdir -p /mnt/hdd-btrfs/terminal-1000/app       # 程序目录（server/ 源码）
sudo mkdir -p /mnt/hdd-btrfs/terminal-1000/data      # 数据目录（建议独立盘/分区）
sudo chown -R t1000-sync:t1000-sync /mnt/hdd-btrfs/terminal-1000
```

建议数据目录放在独立盘/分区：同步 blob 会持续增长，且便于单独备份、限额。

### 2.3 放置程序

把仓库里的 `server/` 目录同步到服务器（用 git 或 rsync 都行）：

```bash
# 在开发机上执行：只同步 server/ 源码，排除测试
rsync -av --delete \
  --include='server/***' --exclude='*' \
  /path/to/terminal-1000/ deploy@192.168.1.187:/mnt/hdd-btrfs/terminal-1000/app/
```

> **纪律**：同步前先 `git commit`。出过「远端同步手段把旧版本拉回、静默覆盖本地编辑」的事故；
> 直接改线上文件而没有版本记录时无法回滚。

### 2.4 环境变量

全部通过 systemd 的 `Environment=` 提供（见第 3 节），常用项：

| 变量 | 默认 | 说明 |
|---|---|---|
| `T1000_DATA_DIR` | `./data` | 数据目录，**部署时必须显式指定**（否则落在进程 cwd 下） |
| `T1000_HOST` | `127.0.0.1` | HTTP 监听地址；反代场景保持回环即可 |
| `T1000_PORT` | `8787` | HTTP 端口 |
| `T1000_TLS_ENABLE` | 关 | `1` 开启 TLS 加密通道 |
| `T1000_TLS_PORT` | `8788` | TLS 端口 |
| `T1000_TLS_HOST` | `127.0.0.1` | TLS 监听地址；**公网直连必须设 `::`** |
| `T1000_TLS_MAX_CONN_PER_IP` | `8` | 单 IP 并发连接上限（在 TCP accept 处计数） |
| `T1000_TLS_HANDSHAKE_TIMEOUT_MS` | `10000` | TLS 握手超时，防慢握手占满连接 |
| `T1000_TRUST_PROXY` | 关 | `1` = 采信 `X-Forwarded-For`；**仅在 8787 确认仅回环可达时才可开**（见第 5 节） |
| `T1000_MAX_BODY_BYTES` | 256MB | 请求体上限（反代侧也要放宽到 ≥ 256MB） |

> IPv6 细节：`::` 是双栈全接口（Node 同时接受 IPv4 与 IPv6 连接）；
> 只解析到 IPv6 的主机绑 `0.0.0.0` 会「服务起来了但 v6 完全不可达」。TLS 公网直连一律用 `T1000_TLS_HOST=::`。

### 2.5 首次启动与证书

第一次以 `T1000_TLS_ENABLE=1` 启动时，服务端会自动：

1. 创建 `<dataDir>/tls/`（0700）
2. 用 openssl 生成自签 X.509 证书（EC P-256，CN `terminal-1000-sync`，有效期 3650 天，
   SAN 含 `localhost` / `127.0.0.1` / `::1`），经临时目录原子写入
   `cert.pem`（0644）与 `key.pem`（**0600**）
3. 把证书 **SHA-256 指纹**打印到启动日志

随后随时可用只读命令复查指纹（文件不存在时**不会**自动生成）：

```bash
cd /mnt/hdd-btrfs/terminal-1000/app
T1000_DATA_DIR=/mnt/hdd-btrfs/terminal-1000/data node server/src/tls/identity.js --fingerprint
# 输出形如：c58d 4e14 3a00 3710 b57d 0438 b95a 779a（8 组 4 字符）
```

**现在就把这个指纹抄下来**（或在部署时从启动日志复制）——第 6 节客户端钉扎时要与它带外核对。

## 3. systemd 常驻

### 3.1 主单元

`/etc/systemd/system/terminal-1000-sync.service`：

```ini
[Unit]
Description=terminal-1000 sync backend (zero-dependency Node)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=t1000-sync
Group=t1000-sync
WorkingDirectory=/mnt/hdd-btrfs/terminal-1000/app
Environment=T1000_DATA_DIR=/mnt/hdd-btrfs/terminal-1000/data
ExecStart=/usr/bin/node server/src/index.js
Restart=on-failure
RestartSec=5

# —— 文件系统 / 权限加固 ——
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=/mnt/hdd-btrfs/terminal-1000/data
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectControlGroups=true
RestrictSUIDSGID=true

[Install]
WantedBy=multi-user.target
```

要点：

- `Restart=on-failure` + `RestartSec=5`：崩溃自动拉起（`kill -9` 也应能恢复）。
- `ProtectSystem=strict` 让整个文件系统只读，`ReadWritePaths` 只放行数据目录 ——
  即使进程被攻破也写不到系统路径。TLS 证书生成写的就是 `ReadWritePaths` 覆盖的 `<dataDir>/tls/`。
- `node` 用绝对路径（nvm 安装的 Node 填 nvm 的实际路径）。

### 3.2 TLS drop-in（推荐做法）

**不要**把 TLS 变量直接写进主单元；用 drop-in，回滚只需删一个文件：

`/etc/systemd/system/terminal-1000-sync.service.d/tls.conf`（参考部署即此配置）：

```ini
[Service]
Environment=T1000_TLS_ENABLE=1
Environment=T1000_TLS_PORT=8788
Environment=T1000_TLS_HOST=::
```

启用与回滚：

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now terminal-1000-sync
journalctl -u terminal-1000-sync -f          # 首次启动日志含证书指纹

# 回滚 TLS（保留 HTTP/反代路线）：
sudo rm /etc/systemd/system/terminal-1000-sync.service.d/tls.conf
sudo systemctl daemon-reload && sudo systemctl restart terminal-1000-sync
```

> **注意**：改任何 `Environment=` / drop-in 后必须 `daemon-reload` + `restart` ——
> systemd 不会因 enable 而重载已运行服务的配置。

## 4. 防火墙与端口隔离

目标状态：**公网/局域网只放行 8788（TLS）**；8787 只有回环可达。

### 4.1 放行 8788

```bash
# nftables
sudo nft add rule inet filter input tcp dport 8788 accept
# ufw
sudo ufw allow 8788/tcp
# firewalld
sudo firewall-cmd --permanent --add-port=8788/tcp && sudo firewall-cmd --reload
```

### 4.2 把 8787 钉死在回环（反代部署必做）

反代场景后端必须绑 `127.0.0.1`（`T1000_HOST` 默认即回环；如绑了 `::` 需收紧）。
若历史原因绑过非回环地址，用一张独立 nft 表兜底，**不动宿主已有规则集**：

```bash
sudo nft -f - <<'EOF'
table inet t1000_guard {
  chain input {
    type filter hook input priority -10; policy accept;
    tcp dport 8787 ip  saddr != 127.0.0.1 drop
    tcp dport 8787 ip6 saddr != ::1     drop
  }
}
EOF
# 验证：外部访问 :8787 应被丢包；回环正常
# 回滚一条命令：sudo nft delete table inet t1000_guard
```

规则只匹配 8787，不影响同机 443 上的反代等服务。

## 5. 反向代理（可选路线）

什么时候需要反代：你想用自己的**域名 + 公网 CA 证书**走标准 443，而不是 8788 自签直连。
**TLS 8788 直连不需要反代** —— 两条路线二选一，也可以并存（客户端各自选 endpoint）。

Nginx 最小示例（前端 443 TLS → 后端回环 8787）：

```nginx
server {
    listen 443 ssl;
    server_name sync.example.com;
    # ssl_certificate / ssl_certificate_key 按你的证书配置

    client_max_body_size 256m;          # 同步快照可能较大，必须 ≥ 后端上限
    location / {
        proxy_pass http://127.0.0.1:8787;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto https;
    }
}
```

### `T1000_TRUST_PROXY` 什么时候能开

反代之后后端看到的连接都来自 `127.0.0.1`。不采信 `X-Forwarded-For` 的话，
限流按**同一个 IP** 计数 —— 一个攻击者打几次失败就能把全体用户锁死。

但只有**确认 8787 仅回环可达**（第 4.2 节到位）时才能开 `T1000_TRUST_PROXY=1`：

- ✅ 端口仅回环 → 外部无法直连，也就无法伪造 `X-Forwarded-For`
- ❌ 端口可直连 → 伪造 `X-Forwarded-For` 即可绕过限流，**比不开更糟**

**TLS 8788 端口绝不采信代理头**：监听器在分发前剥离 `X-Forwarded-For` /
`X-Real-IP` / `Forwarded`，即使全局开了 `T1000_TRUST_PROXY=1`，TLS 端口限流仍按真实
socket 地址计。该端口前面没有反代，也不应该有。

## 6. 客户端配置与指纹钉扎

应用内「**设置 → 同步**」：

1. **传输方式**：保持默认「TLS 加密通道」（`transport: 'tls'`）。明文 HTTP 仅允许回环地址，
   指向非回环地址会被直接拒绝（`PLAINTEXT_NOT_ALLOWED`），没有自动回退。
2. **服务地址**：写 `tls://<服务器地址>:8788`（如 `tls://192.168.1.187:8788`，
   也接受 `https://<服务器地址>:8788`；必须显式写端口）。经反代则写 `https://<你的域名>:443`。
3. **首次信任（TOFU 钉扎）**：点「探测服务端身份」—— 只做 TLS 握手、不发送任何数据 ——
   界面显示证书 **SHA-256 指纹**（8 组 4 字符）。与服务器启动日志或
   `node server/src/tls/identity.js --fingerprint` 的输出**逐组核对一致**后，
   点「信任此服务器」写入钉扎（`{ fingerprint, cert }`）。此后每次连接都校验证书，
   不符即报 `SERVER_IDENTITY_CHANGED`（带 expected / actual）并显著告警。
4. **登录口令**：访问同步服务用（与数据加密无关）。
5. **同步口令（仓库密码）**：加解密云端数据。**新设备只需这一个口令**即可解密云端数据；
   忘记它 = 云端数据无法恢复（服务端也帮不了你，这是零知识的代价）。

> 从旧版本升级：旧的 TSC/1 传输设置会被自动视作 TLS 通道；旧格式钉扎（`publicKey`）
> 视为未钉扎 —— **首次连接需按上面第 3 步重新核对并信任新证书指纹**。
> 旧通道服务端与新客户端的 8788 不兼容，升级需服务端与客户端一起换。

## 7. 备份 / 升级 / 回滚

### 备份

```bash
# 证书与私钥（换机器/重装服务器时必带；丢失 = 所有已钉扎客户端都要重新信任）
sudo tar -czf ~/backup-t1000-tls-$(date +%F).tgz -C /mnt/hdd-btrfs/terminal-1000/data tls

# 数据目录（账号、令牌摘要、密文 blob）
sudo tar -czf ~/backup-t1000-data-$(date +%F).tgz -C /mnt/hdd-btrfs/terminal-1000 data
```

恢复 `tls/` 后权限保持：目录 0700、`key.pem` 0600、`cert.pem` 0644。

### 升级

1. 开发机上 commit、测试通过后，按第 2.3 节 rsync 新的 `server/`（先做一份
   `cp -a app/server app/server.bak-$(date +%F)` 以便快速回退）
2. `sudo systemctl restart terminal-1000-sync`
3. 看日志确认监听与证书指纹无变化；客户端重连验证推送/拉取

服务端升级**不需要**动客户端钉扎 —— 只要证书没换，指纹不变。

### 回滚

- 配置回滚：删 drop-in（见第 3.2 节）或改回 `Environment=` 后 `daemon-reload` + `restart`
- 代码回滚：恢复备份目录 / 备份包（如 `app-src-before-*.tgz`），restart。
  注意跨通道版本回滚（如回到旧加密通道）需**同时回滚客户端**，端口协议不互通
- 数据回滚：停服 → 恢复数据目录备份 → 起服

### 限流参数（按需在 unit 里覆盖；默认已够严格）

```ini
# Environment=T1000_RATE_WINDOW_MS=60000     # 滑动窗口
# Environment=T1000_RATE_MAX_ATTEMPTS=10     # 窗口内最大尝试
# Environment=T1000_LOCK_THRESHOLD=5         # 连续失败达几次开始锁定
# Environment=T1000_LOCK_BASE_MS=60000       # 首次锁定时长（之后翻倍）
# Environment=T1000_LOCK_MAX_MS=3600000      # 锁定上限 1 小时
```

## 8. 故障排查

| 现象 | 可能原因 | 处理 |
|---|---|---|
| 客户端报 **`SERVER_IDENTITY_CHANGED`**（中间人告警） | 服务器证书与已钉扎指纹不符：证书被重新生成，或链路被劫持 | **先带外核对**：登服务器跑 `identity.js --fingerprint`，与你手里的部署记录比对。确实是你自己换了证书 → 在客户端清除钉扎后按第 6 节重新信任；对不上 → 按安全事件处理 |
| 客户端报 **`UNTRUSTED_SERVER`**（带指纹） | 尚未钉扎过该服务器 | 探测 → 核对指纹 → 信任 |
| 连不上 8788 | 服务没起 / TLS 未启用 / 监听地址不对 / 防火墙没放行 | `systemctl status terminal-1000-sync`；确认 drop-in 存在且 `T1000_TLS_HOST=::`；`ss -tlnp | grep 8788` 应显示 `*:8788`；`ufw allow 8788/tcp` |
| 服务「起来了」但 IPv6 不可达 | TLS 绑了 `127.0.0.1` 或 `0.0.0.0` | 公网直连必须 `T1000_TLS_HOST=::`（双栈） |
| 登录返回 **429**（带 `retry-after`） | 限流 / 连续失败锁定（默认 5 次失败开始锁定，上限 1 小时） | 等待 `retry-after`；确认客户端 IP 是否与他人共享出口；不要为了绕过限流关闭它 |
| 客户端报 **`PLAINTEXT_NOT_ALLOWED`** | endpoint 用了 `http://` 且指向非回环地址 | 明文 HTTP 仅允许回环；公网走 `tls://...:8788` 或反代 `https://` |
| 请求被拒，日志见 body 超限 | 同步快照超过 256MB | 调大 `T1000_MAX_BODY_BYTES` 与反代 `client_max_body_size` |
| 改了 drop-in / 环境变量不生效 | systemd 未重载 | `sudo systemctl daemon-reload && sudo systemctl restart terminal-1000-sync` |
| 重启后所有客户端报指纹不符 | 数据目录里 `tls/` 丢了或被重新生成 | 用 `tls/` 备份恢复原证书；否则所有客户端需重新核对+信任 |

日志与审计：

```bash
journalctl -u terminal-1000-sync -f        # 实时日志，含 AUTH 审计行（只记 IP + 用户名）
journalctl -u terminal-1000-sync --since today
```

访问日志**不记请求体**（避免密文或口令落盘）；私钥绝不出现在日志里。

## 9. 安全边界

- **TOFU（首次信任）**：第一次连接的指纹靠**带外核对**保证 —— 这是你防中间人的唯一机会。
  部署时把 `--fingerprint` 输出抄下来，客户端首次信任时逐组比对。
  之后证书任何变化客户端都会显著告警，**不要**不经核对就点重新信任。
- **零知识边界**：服务端只存密文，不持有解密密钥。服务器被完全攻破：
  数据内容不泄露（拿到的是无法解开的密文）；但令牌被窃者可**篡改/删除**密文（数据丢失风险，非泄密）。
  登录口令在登录瞬间经过传输链路 → **认证流量必须走 TLS**。
- **不要暴露 8787**：明文 HTTP 只服务反代/本机调试。暴露它 = 登录口令明文过网。
- **TLS 8788 直连 vs 反代**：直连路线没有反代、不采信任何代理头（代码层面强制剥离）；
  反代路线的前提是 8787 仅回环 + `T1000_TRUST_PROXY=1`。两者别混着配。
- **私钥保护**：`<dataDir>/tls/key.pem` 0600、目录 0700；永不进日志/响应/备份到公开位置。
  泄露私钥 = 有人可以冒充你的服务器等合法指纹换证书的场景之外再添一层证书层面的仿冒，
  立即重新生成证书并让所有客户端重新核对钉扎。
- **证书内容不敏感**：`cert.pem` 0644 可公开，指纹本身就是可公开比对的身份证。

## 10. 上线自检清单

| 检查项 | 期望 |
|---|---|
| 服务状态 | `systemctl is-active` = active；`kill -9` 主进程后 5 秒内自动拉起 |
| 监听 | `ss -tlnp`：`*:8788`（双栈）+ `127.0.0.1:8787` |
| TLS 指纹 | `identity.js --fingerprint` 输出 = 启动日志指纹，已抄录存档 |
| 客户端探测 | 探测到的指纹与服务器一致；信任后推送/拉取往返逐字节一致 |
| 明文防护 | 客户端指向 `http://<非回环>` 被拒（`PLAINTEXT_NOT_ALLOWED`） |
| 限流 | 连续失败后返回 429 + `retry-after`；换客户端 IP 不受影响（未被误锁） |
| 端口隔离 | 从外部访问 `:8787` 被丢包（nft guard 生效）；回环反代正常 |
| 权限 | `ls -la <dataDir>/tls`：目录 0700、`key.pem` 0600、`cert.pem` 0644 |
| 开机自启 | `systemctl is-enabled terminal-1000-sync` = enabled |
| 数据落盘 | 重启后 blob 仍在（原子写：断电不留半个文件） |

---

安全模型、指纹算法与威胁边界的完整讨论见
[`SYNC-SECURE-CHANNEL.md`](SYNC-SECURE-CHANNEL.md)；安全策略与漏洞报告流程见
[`SECURITY.md`](SECURITY.md)。
