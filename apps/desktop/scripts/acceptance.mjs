#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors
//
// 整机验收运行：对**真实运行的应用**逐条核对 spec 的验收标准。
//
// 为什么要它：单元测试只能证明"各模块自己没问题"，证明不了"整机接起来是对的"。
// 本轮已经三次出现"单测全绿、真实环境全挂"（VNC numRects、RDP 缺 /p:、forward 的 id 错配），
// 所以需要一层"对着真实 app 的验收"。
//
// 用法：
//   1) 先起显示（无头环境）：Xvfb :97 -screen 0 1440x900x24 &
//   2) DISPLAY=:97 node scripts/acceptance.mjs
//   脚本自己会拉起 electron（CDP 端口 9226）、跑完验收、打印逐条结论、然后退出。
//
// 驱动方式：通过 CDP 调 `window.t1000.invoke(domain, action, payload)` ——
// 这是**真实的 IPC 链路**（真 preload → 真主进程 → 真服务），不是直接调内部函数。
// 比盲点 DOM 可靠得多，且能覆盖到 UI 之外的契约行为。
//
// 需要真实 SSH 主机的条目（终端/跳板机/SFTP/转发/监控/广播）在本脚本里标为
// SKIP 并给出原因，等 `scripts/ssh-test-host.mjs` 就绪后可补上。

import { spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer, connect as netConnect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const DESKTOP = new URL('..', import.meta.url).pathname
const REPO_ROOT = new URL('../../..', import.meta.url).pathname
const CDP_PORT = Number(process.env.T1000_CDP_PORT ?? 9226)
const PROFILE = mkdtempSync(join(tmpdir(), 't1000-acceptance-'))

const results = []
function record(id, title, status, detail = '') {
  results.push({ id, title, status, detail })
  const icon = status === 'PASS' ? '✅' : status === 'FAIL' ? '❌' : '⏭️'
  console.log(`${icon} [${id}] ${title}${detail ? ` — ${detail}` : ''}`)
  return status
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** 等 CDP 起来并拿到页面 target 的 ws url */
async function waitForTarget(timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)
      const list = await res.json()
      const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl)
      if (page) return page.webSocketDebuggerUrl
    } catch {
      /* 还没起来 */
    }
    await sleep(400)
  }
  throw new Error('CDP target 未就绪')
}

/** 极简 CDP 客户端（Node 22 自带 WebSocket，零依赖） */
class Cdp {
  #ws
  #id = 0
  #pending = new Map()

  static async connect(url) {
    const c = new Cdp()
    c.#ws = new WebSocket(url)
    await new Promise((resolve, reject) => {
      c.#ws.addEventListener('open', resolve, { once: true })
      c.#ws.addEventListener('error', reject, { once: true })
    })
    c.#ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data)
      const p = c.#pending.get(msg.id)
      if (p) {
        c.#pending.delete(msg.id)
        msg.error ? p.reject(new Error(msg.error.message)) : p.resolve(msg.result)
      }
    })
    return c
  }

  send(method, params = {}) {
    const id = ++this.#id
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject })
      this.#ws.send(JSON.stringify({ id, method, params }))
    })
  }

  /** 在页面里求值，返回 JSON 化的结果 */
  async eval(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    })
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description ?? '页面内求值抛错')
    }
    return res.result?.value
  }

  close() {
    try {
      this.#ws.close()
    } catch {
      /* 忽略 */
    }
  }
}

/** 调 IPC 并解包：失败时抛出带错误码的异常，便于断言 */
const INVOKE = (domain, action, payload) =>
  `(async () => {
     const r = await window.t1000.invoke(${JSON.stringify(domain)}, ${JSON.stringify(action)}, ${JSON.stringify(payload ?? null)});
     if (!r || r.ok !== true) throw new Error('IPC 失败: ' + JSON.stringify(r && r.error));
     return r.data;
   })()`

/**
 * 启动仓库自带的 SSH 测试主机（真实 ssh2 服务端 + 真实子进程 + 真实文件系统），
 * 从它的 stdout 里解析出端口与凭据。
 */
function startSshHost() {
  return new Promise((resolve, reject) => {
    const root = mkdtempSync(join(tmpdir(), 't1000-sshroot-'))
    const child = spawn('node', ['scripts/ssh-test-host.mjs', '--root', root], {
      cwd: REPO_ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    })
    let buf = ''
    let settled = false
    const timer = setTimeout(() => reject(new Error('测试主机启动超时')), 20000)
    const onData = (chunk) => {
      buf += chunk.toString()
      const port = buf.match(/port\s*:\s*(\d+)/)?.[1]
      const password = buf.match(/password\s*:\s*(\S+)/)?.[1]
      const username = buf.match(/username\s*:\s*(\S+)/)?.[1]
      if (port && username && password) {
        settled = true
        clearTimeout(timer)
        resolve({
          host: '127.0.0.1',
          port: Number(port),
          username,
          password,
          workspace: root,
          stderrTail,
          stop: () => {
            settled = true
            try { process.kill(-child.pid, 'SIGTERM') } catch { /* 已退出 */ }
            rmSync(root, { recursive: true, force: true })
          },
        })
      }
    }
    // ⚠️ stderr **必须消费**：只挂不读时管道缓冲区会写满，子进程随即阻塞/退出 ——
    // 而那看起来像"测试主机莫名死了"（整机验收里表现为 ECONNREFUSED）。
    // 顺手留最后几行，失败时能把主机自己的报错带出来。
    const stderrTail = []
    child.stderr.on('data', (c) => {
      const s = c.toString()
      for (const line of s.split('\n')) {
        if (line.trim()) stderrTail.push(line.trim())
      }
      while (stderrTail.length > 20) stderrTail.shift()
    })
    child.on('exit', (code, signal) => {
      // 主机在验收还没结束就退出，是最需要被看见的事件
      if (!settled) {
        console.log(`\n⚠️ SSH 测试主机提前退出（code=${code} signal=${signal}）`)
        for (const l of stderrTail.slice(-8)) console.log(`   [host] ${l}`)
      }
    })
    child.stdout.on('data', onData)
    child.on('error', (e) => { clearTimeout(timer); reject(e) })
  })
}

async function main() {
  if (!process.env.DISPLAY) throw new Error('需要 DISPLAY（无头环境请先起 Xvfb）')

  const app = spawn(
    './node_modules/.bin/electron',
    [
      '.',
      '--no-sandbox',
      // 必须带：否则 Electron 45 走 Wayland，窗口不出现在 Xvfb 上
      '--ozone-platform=x11',
      `--remote-debugging-port=${CDP_PORT}`,
      `--user-data-dir=${PROFILE}`,
    ],
    {
      cwd: DESKTOP,
      stdio: 'ignore',
      detached: true,
      // 更新源通过环境变量注入（便于用本地 http 源做真实验证）；
      // 允许的协议约束仍由主进程的 isAllowedUpdateUrl 把关
      env: {
        ...process.env,
        // 验收必须走一次性数据目录：prepareDataDir() 只在 T1000_TEST_HOOK=1 时隔离，
        // 否则会读写真实的 ~/.config/terminal-1000（库里的主密码/设置不属于测试）。
        T1000_TEST_HOOK: '1',
        ...(process.env.T1000_UPDATE_URL ? {} : { T1000_UPDATE_URL: '' }),
        // AI key 只经环境变量传入，**不写进仓库**；没有就跳过真实 AI 验证
        ...(process.env.T1000_AI_KEY ? { T1000_AI_KEY: process.env.T1000_AI_KEY } : {}),
        // 本地 OpenAI 兼容替身（验证 HTTP/SSE/解析/候选全链路；模型本身是替身）
        ...(process.env.T1000_AI_STUB ? { T1000_AI_STUB: process.env.T1000_AI_STUB } : {}),
      },
    },
  )
  const stop = () => {
    try {
      process.kill(-app.pid, 'SIGTERM')
    } catch {
      /* 已退出 */
    }
    rmSync(PROFILE, { recursive: true, force: true })
  }

  try {
    const wsUrl = await waitForTarget()
    const cdp = await Cdp.connect(wsUrl)
    await cdp.send('Runtime.enable')

    // 等渲染层把 IPC 桥挂上
    for (let i = 0; i < 40; i++) {
      const ready = await cdp.eval('typeof window.t1000?.invoke === "function"').catch(() => false)
      if (ready) break
      await sleep(300)
    }
    if (!(await cdp.eval('typeof window.t1000?.invoke === "function"'))) {
      throw new Error('window.t1000 未就绪（preload 没挂上？）')
    }

    // ── 先解锁/设主密码：多数数据类条目依赖它 ──
    const unlocked = await cdp.eval(INVOKE('store', 'isUnlocked', {}))
    if (!unlocked?.unlocked) {
      // store.isUnlocked 返回 { unlocked, initialized }；首次设置主密码的参数名是 newPassword
      await cdp.eval(INVOKE('store', 'setMasterPassword', { newPassword: 'Acceptance#2026' }))
    }

    // ════════ 第 6 条：笔记创建/编辑/搜索，废纸篓可恢复 ════════
    try {
      const note = await cdp.eval(
        // 入参是**扁平**的（id/title/content），不是 {note:{...}} —— 核对过 saveSchema
        INVOKE('notes', 'save', { title: '验收笔记-可搜索关键词ZQX', content: '# 标题\n正文内容' }),
      )
      const list = await cdp.eval(INVOKE('notes', 'list', {}))
      const found = JSON.stringify(list).includes('笔记') || JSON.stringify(list).includes(note?.id ?? '@@')
      await cdp.eval(INVOKE('notes', 'delete', { id: note.id }))
      const trash = await cdp.eval(INVOKE('notes', 'list', { trashed: true }))
      const inTrash = JSON.stringify(trash).includes(note.id)
      await cdp.eval(INVOKE('notes', 'restore', { id: note.id }))
      const afterRestore = await cdp.eval(INVOKE('notes', 'list', {}))
      const restored = JSON.stringify(afterRestore).includes(note.id)
      record(
        '6',
        '笔记：创建/列表/删除入废纸篓/恢复',
        found && inTrash && restored ? 'PASS' : 'FAIL',
        `创建=${found} 废纸篓=${inTrash} 恢复=${restored}`,
      )
    } catch (err) {
      record('6', '笔记：创建/列表/删除入废纸篓/恢复', 'FAIL', String(err.message ?? err))
    }

    // ════════ 第 7 条：密码生成器 ════════
    // 生成器与熵值计算**完全在渲染层**（features/tools/ToolsView.tsx），主进程没有对应动作，
    // 因此本脚本无法经 IPC 验证它 —— 它需要的是**单元测试**（正在补），不是端到端。
    record('7', '密码生成器参数与熵值', 'SKIP', '逻辑在渲染层，应由单元测试覆盖（正在补），非本脚本范围')

    // ════════ 第 8 条：命令搜索可离线查用法 ════════
    try {
      const r = await cdp.eval(INVOKE('completion', 'search', { query: 'tar' }))
      const top = r?.results?.[0]
      const ok = Boolean(top?.name === 'tar' && top?.usage && top?.summary)
      record('8', '命令搜索：能查到用法/语法/用途', ok ? 'PASS' : 'FAIL', `命中 ${r?.results?.length ?? 0} 条，首条 ${top?.name ?? '无'}`)
      const zh = await cdp.eval(INVOKE('completion', 'search', { query: '压缩' }))
      record('8b', '命令搜索：中文描述可搜到', (zh?.results?.length ?? 0) > 0 ? 'PASS' : 'FAIL', `命中 ${zh?.results?.length ?? 0} 条`)
    } catch (err) {
      record('8', '命令搜索', 'FAIL', String(err.message ?? err))
    }

    // ════════ 第 12 条：命令补全能返回候选 ════════
    try {
      const r = await cdp.eval(INVOKE('completion', 'complete', { line: 'git ', cursor: 4 }))
      const n = r?.candidates?.length ?? r?.results?.length ?? 0
      record('12', '命令补全：返回候选', n > 0 ? 'PASS' : 'FAIL', `候选 ${n} 条`)
    } catch (err) {
      record('12', '命令补全', 'FAIL', String(err.message ?? err))
    }

    // ════════ 第 10 条（部分）：加密存储 + 备份导出/导入 ════════
    try {
      const conn = await cdp.eval(
        // 入参就是连接本身（connectionInputSchema 直接解析 payload），不是 {connection}；
        // 且 **id 必填** —— 由界面侧生成（renderer 的 newConnectionId() 用 crypto 随机 12 字节）。
        `(async () => {
           const id = Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, '0')).join('');
           const r = await window.t1000.invoke('store', 'saveConnection', {
             kind: 'ssh', id, name: '验收-加密存储', host: '192.0.2.77', port: 22,
             username: 'u', password: 'Secret#123', createdAt: '', updatedAt: '',
           });
           if (!r || r.ok !== true) throw new Error('IPC 失败: ' + JSON.stringify(r && r.error));
           return r.data;
         })()`,
      )
      // 锁定后应读不到明文口令
      await cdp.eval(INVOKE('store', 'lock', {}))
      const locked = await cdp.eval(INVOKE('store', 'getConnection', { id: conn.id }))
      const masked = JSON.stringify(locked).includes('Secret#123') === false
      // 解锁后能读回
      await cdp.eval(INVOKE('store', 'unlock', { password: 'Acceptance#2026' }))
      const back = await cdp.eval(INVOKE('store', 'getConnection', { id: conn.id }))
      const readable = JSON.stringify(back).includes('Secret#123')
      record(
        '10',
        '加密存储：锁定态不泄露明文、解锁后可读回',
        masked && readable ? 'PASS' : 'FAIL',
        `锁定屏蔽=${masked} 解锁可读=${readable}`,
      )
    } catch (err) {
      record('10', '加密存储', 'FAIL', String(err.message ?? err))
    }

    // ── 其余：设置持久化 / 同步状态 / MCP / 快捷键 / 广播 ──
    try {
      await cdp.eval(INVOKE('settings', 'set', { path: 'terminal.fontSize', value: 17 }))
      const s = await cdp.eval(INVOKE('settings', 'get', { path: 'terminal.fontSize' }))
      const v = s?.value ?? s
      record('S1', '设置读写（界面持久化基础）', v === 17 ? 'PASS' : 'FAIL', `读回 ${JSON.stringify(v)}`)
    } catch (err) {
      record('S1', '设置读写', 'FAIL', String(err.message ?? err))
    }

    // ── 系统域：备份真的产出、备份列表可读、设置分区存在 ──
    try {
      const backupDir = join(PROFILE, 'backups')
      // 捕获备份事件，失败时能把**真实原因**带出来（否则只能看到"0 个文件"）
      await cdp.eval(`(() => {
        window.__accBackup = null;
        window.t1000.on('BACKUP_RESULT', (p) => { window.__accBackup = p; });
        return true;
      })()`)
      const started = await cdp.eval(INVOKE('system', 'backupNow', { dir: backupDir }))
      // 备份是异步的（导出 + 清理），等它落盘
      let backups = []
      for (let i = 0; i < 40; i++) {
        await sleep(250)
        const r = await cdp.eval(INVOKE('system', 'listBackups', { dir: backupDir }))
        backups = r?.backups ?? []
        if (backups.length > 0) break
      }
      const first = backups[0]
      const evt = await cdp.eval('JSON.stringify(window.__accBackup || null)')
      record('S10', '每日备份：真的产出备份文件（可读回大小）',
        backups.length > 0 && (first?.size ?? 0) > 0 ? 'PASS' : 'FAIL',
        `备份 ${backups.length} 个，最新 ${first?.name?.slice(0, 40) ?? '无'} / ${first?.size ?? 0} 字节；事件=${evt}`)
    } catch (err) {
      record('S10', '每日备份', 'FAIL', String(err.message ?? err))
    }

    try {
      // 自动锁屏的阈值语义：设置可读可写（真实空闲触发需要等人离开，不适合自动化）
      await cdp.eval(INVOKE('settings', 'set', { path: 'security.autoLockMinutes', value: 5 }))
      const v = await cdp.eval(INVOKE('settings', 'get', { path: 'security.autoLockMinutes' }))
      const got = v?.value ?? v
      record('S11', '锁定设置可读写（空闲自动锁定的配置面）', got === 5 ? 'PASS' : 'FAIL', `读回 ${JSON.stringify(got)}`)
    } catch (err) {
      record('S11', '锁定设置', 'FAIL', String(err.message ?? err))
    }

    try {
      await cdp.eval(INVOKE('system', 'lockNow', {}))
      // ⚠️ `store.isUnlocked` 返回的是 **{unlocked, initialized}** 而不是布尔
      // （我第一版直接和 false 比较，于是拿到了 "[object Object]"）
      const st = await cdp.eval(INVOKE('store', 'isUnlocked', {}))
      record('S12', '立即锁定：调用后本地库确实已锁定',
        st?.unlocked === false ? 'PASS' : 'FAIL', `unlocked=${st?.unlocked} initialized=${st?.initialized}`)
      // 还原，避免影响后续条目
      await cdp.eval(INVOKE('store', 'unlock', { password: 'Acceptance#2026' }))
    } catch (err) {
      record('S12', '立即锁定', 'FAIL', String(err.message ?? err))
    }

    // ── 更新检查 ──
    try {
      const info = await cdp.eval(INVOKE('update', 'getInfo', {}))
      const checked = await cdp.eval(INVOKE('update', 'check', {}))
      const ok = typeof info?.current === 'string'
      // 配置了更新源时：应能报出更新源里的版本；没配时：必须如实说"未配置"而不是假装已是最新
      const honest =
        checked?.source === null
          ? typeof checked?.reason === 'string' && checked.reason.includes('未配置')
          : typeof checked?.latest === 'string'
      record('S14', '更新检查（版本读取 + 未配置时如实告知）', ok && honest ? 'PASS' : 'FAIL',
        `当前 ${info?.current} / 通道 ${info?.channel}；检查结果 latest=${checked?.latest ?? '—'} source=${checked?.source ?? '未配置'} reason=${(checked?.reason ?? '').slice(0, 60)}`)
    } catch (err) {
      record('S14', '更新检查', 'FAIL', String(err.message ?? err))
    }

    // ── MCP：用**应用外部**的真实 HTTP 客户端连我们的 MCP 服务端（JSON-RPC 全链路）──
    try {
      // 1) 起服务端并发一个客户端令牌（令牌明文只返回这一次）
      const started = await cdp.eval(INVOKE('mcp', 'start', {}))
      const status = await cdp.eval(INVOKE('mcp', 'status', {}))
      const port = started?.port ?? started?.boundPort ?? status?.port
      const created = await cdp.eval(INVOKE('mcp', 'createClient', { name: '验收用外部客户端' }))
      const token = created?.client?.token ?? created?.token
      const host = status?.listenHost === '0.0.0.0' ? '127.0.0.1' : (status?.listenHost ?? '127.0.0.1')

      const rpc = async (method, params) => {
        const res = await fetch(`http://${host}:${port}/mcp`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) }),
        })
        return { status: res.status, body: await res.json().catch(() => null) }
      }

      const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {} })
      const tools = await rpc('tools/list')
      const toolNames = (tools.body?.result?.tools ?? []).map((x) => x.name)

      // 2) 无令牌必须被拒（否则服务端等于裸奔）
      const noAuth = await fetch(`http://${host}:${port}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      })

      // 3) 真调一个工具（挑只读的），验证不只是"能列出来"
      const readTool = toolNames.find((n) => /list|status|info|sessions/i.test(n)) ?? toolNames[0]
      const called = readTool ? await rpc('tools/call', { name: readTool, arguments: {} }) : null

      const ok =
        init.status === 200 && init.body?.result?.protocolVersion &&
        toolNames.length > 0 &&
        noAuth.status === 401 &&
        called?.body?.result !== undefined

      record('S19', 'MCP：外部真实 HTTP 客户端 → 我们的服务端（JSON-RPC 全链路）', ok ? 'PASS' : 'FAIL',
        `端口 ${port} 握手=${init.body?.result?.protocolVersion ?? '—'} 工具 ${toolNames.length} 个 ` +
        `无令牌=${noAuth.status}（应 401） 实调 ${readTool ?? '—'}=${called?.body?.result ? '有结果' : '无'}`)
    } catch (err) {
      record('S19', 'MCP 外部客户端连通', 'FAIL', String(err.message ?? err))
    }

    for (const [id, title, domain, action] of [
      ['S2', '同步域可用（status）', 'sync', 'status'],
      ['S3', 'MCP 域可用（status）', 'mcp', 'status'],
      ['S4', '快捷键域可用（list）', 'hotkey', 'list'],
      ['S5', '广播域可用（list）', 'broadcast', 'list'],
      ['S6', '会话日志域可用（list）', 'sessionlog', 'list'],
      ['S7', '快速命令域可用（list）', 'quickcmd', 'list'],
      ['S8', '端口转发域可用（list）', 'forward', 'list'],
      ['S9', '监控域可用（listCards）', 'monitor', 'listCards'],
    ]) {
      try {
        await cdp.eval(INVOKE(domain, action, {}))
        record(id, title, 'PASS')
      } catch (err) {
        record(id, title, 'FAIL', String(err.message ?? err))
      }
    }

    // ════════════════════════════════════════════════════════════
    // S21：同步服务端身份变化 → 渲染层**常驻告警**（端到端）
    //
    // 补的缺口：通道层早已验证"钉扎不符会被拒"，但**渲染层**那条告警从没有端到端证据。
    // 这里真起两台不同证书的 TLS 服务端：先钉扎 A，再把地址指向 B —— 即"身份变了"。
    //
    // 顺带钉死一条纪律：分类必须来自结构化 `detail.code`。从错误文案里正则抠指纹
    // 在带空格指纹的格式下永不匹配，而"可能是中间人"退化成"请核对后信任"
    // 等于把用户引导去信任攻击者的密钥。
    // ════════════════════════════════════════════════════════════
    {
      const startedServers = []
      /** 32 位 hex 按 4 位分组，与界面展示的一致 */
      const formatFp = (raw) => (String(raw).replace(/\s+/g, '').match(/.{1,4}/g) ?? []).join(' ')

      try {
        const { startTlsServer } = await import(`${REPO_ROOT}server/src/tls/listener.js`)

        /** 起一台真实 TLS 服务端；port=0 由内核分配，两台各自生成独立证书 */
        const startServer = async () => {
          const dataDir = mkdtempSync(join(tmpdir(), 't1000-acc-tls-'))
          const { server, identity } = await startTlsServer({
            dataDir,
            host: '127.0.0.1',
            port: 0,
            log: () => {},
            dispatch: async () => ({ ok: true }),
          })
          const addr = server.address()
          const entry = {
            port: typeof addr === 'object' && addr ? addr.port : 0,
            fingerprint: identity.fingerprint,
            cert: identity.cert,
            close: () => {
              try { server.close() } catch { /* 已关 */ }
              rmSync(dataDir, { recursive: true, force: true })
            },
          }
          startedServers.push(entry)
          return entry
        }

        /** 调 IPC 但**保留错误结构**：INVOKE 会把错误压成一句话，读不到 detail */
        const tryInvoke = (domain, action, payload) =>
          cdp.eval(`(async () => {
             const r = await window.t1000.invoke(${JSON.stringify(domain)}, ${JSON.stringify(action)}, ${JSON.stringify(payload ?? null)});
             return r && r.ok === true ? { ok: true, data: r.data } : { ok: false, error: (r && r.error) ?? null };
           })()`)
        const clickText = (text, timeoutMs = 10000) => cdp.eval(`(async () => {
          const deadline = Date.now() + ${timeoutMs};
          while (Date.now() < deadline) {
            const el = [...document.querySelectorAll('button')]
              .find((b) => (b.textContent || '').includes(${JSON.stringify(text)}) && !b.disabled);
            if (el) { el.click(); return true; }
            await new Promise((r) => setTimeout(r, 150));
          }
          return false;
        })()`)
        const waitText = (text, timeoutMs = 10000) => cdp.eval(`(async () => {
          const deadline = Date.now() + ${timeoutMs};
          while (Date.now() < deadline) {
            if ((document.body.innerText || '').includes(${JSON.stringify(text)})) return true;
            await new Promise((r) => setTimeout(r, 150));
          }
          return false;
        })()`)

        // ⓪ S12 曾 lockNow：锁屏遮罩还在（store.unlock 只清密钥、不发 SECURITY_UNLOCKED，
        //    遮罩由事件驱动，外壳被 visibility:hidden）。走**真实解锁界面**退掉它 ——
        //    这也正是真实用户的唯一解锁路径。
        const lockSeen = await cdp.eval(`(async () => {
          const deadline = Date.now() + 6000;
          while (Date.now() < deadline) {
            const box = document.querySelector('.lockscreen input[type=password]');
            if (box) {
              const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(box), 'value').set;
              setter.call(box, 'Acceptance#2026');
              box.dispatchEvent(new Event('input', { bubbles: true }));
              return true;
            }
            await new Promise((r) => setTimeout(r, 150));
          }
          return false;
        })()`)
        const lockCleared = lockSeen === true ? await clickText('解锁') : false
        const shellBack = await cdp.eval(`(async () => {
          const deadline = Date.now() + 8000;
          while (Date.now() < deadline) {
            // 图标栏按钮只渲染 SVG，标签在 aria-label —— 用 textContent 永远找不到
            const btn = document.querySelector('button[aria-label="外部服务"]');
            if (btn) return true;
            await new Promise((r) => setTimeout(r, 150));
          }
          return false;
        })()`)

        const serverA = await startServer()
        await cdp.eval(INVOKE('settings', 'set', { path: 'sync.transport', value: 'tls' }))
        await cdp.eval(INVOKE('settings', 'set', { path: 'sync.endpoint', value: `tls://127.0.0.1:${serverA.port}` }))
        // 从"未钉扎"开始，保证下面这一枪打的是**首次连接**
        await cdp.eval(INVOKE('sync', 'forgetServer', {}))

        // ① 未钉扎登录失败：detail 必须结构化到达（不是 INTERNAL，也不是从文案里猜）
        const unpinned = await tryInvoke('sync', 'login', {
          endpoint: `tls://127.0.0.1:${serverA.port}`, username: 'acc', password: 'acc-pass',
        })
        const unpinnedCode = unpinned?.error?.detail?.code
        const unpinnedFp = unpinned?.error?.detail?.fingerprint

        // ② 探测并钉扎 A（与界面"探测 → 核对 → 信任"是同一条主进程路径）
        const probed = await cdp.eval(INVOKE('sync', 'inspectServer', {}))
        await cdp.eval(INVOKE('sync', 'trustServer', { fingerprint: probed.fingerprint, cert: probed.cert }))

        // ③ 换另一台不同身份的服务端，并把地址指向它
        const serverB = await startServer()
        const different = serverB.fingerprint.replace(/\s/g, '') !== serverA.fingerprint.replace(/\s/g, '')
        await cdp.eval(INVOKE('settings', 'set', { path: 'sync.endpoint', value: `tls://127.0.0.1:${serverB.port}` }))

        // ④ 结构化读到"身份变化"的 code 与 expected/actual（契约面）
        const changed = await tryInvoke('sync', 'login', {
          endpoint: `tls://127.0.0.1:${serverB.port}`, username: 'acc', password: 'acc-pass',
        })
        const changedCode = changed?.error?.detail?.code
        const expectedShown = formatFp(changed?.error?.detail?.expected ?? serverA.fingerprint)
        const actualShown = formatFp(changed?.error?.detail?.actual ?? serverB.fingerprint)

        // ⑤ 走**真实界面**：外部服务 → 同步与云端 → 填表 → 点登录。
        //    上面 ①④ 只证明契约面，这一步才是"渲染层"的证据。
        const navRail = await cdp.eval(`(() => {
          const btn = document.querySelector('button[aria-label="外部服务"]');
          if (!btn) return false; btn.click(); return true;
        })()`)
        const navSync = await clickText('同步与云端')
        const panelUp = await waitText('两个口令是两回事')

        // SyncPanel 的输入顺序：后端地址 / 用户名 / 登录口令 / 同步口令
        const filled = await cdp.eval(`(() => {
          const setVal = (el, v) => {
            const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set;
            setter.call(el, v);
            el.dispatchEvent(new Event('input', { bubbles: true }));
          };
          const inputs = [...document.querySelectorAll('.svc-body input')];
          if (inputs.length < 3) return false;
          setVal(inputs[0], 'tls://127.0.0.1:${serverB.port}');
          setVal(inputs[1], 'acc');
          setVal(inputs[2], 'acc-pass');
          return true;
        })()`)
        await sleep(200)
        const clicked = await clickText('登录')

        // ⑥ 断言**常驻告警**。刻意不认 "可能是中间人"：toast 里也有同样措辞，
        //    认它会把这个条目变成"弹了个提示就算过"。用 Banner 独有的"本次收到："，
        //    并反断言没有出现"服务端身份尚未确认"（那是把中间人误判成"请核对后信任"）。
        const bannerUp = await waitText('本次收到：', 12000)
        await sleep(2500) // toast 早已划走；Banner 必须还在
        const bodyText = (await cdp.eval(`document.body.innerText || ''`)) || ''
        const persistent = bodyText.includes('本次收到：')
        const showsExpected = bodyText.includes(expectedShown)
        const showsActual = bodyText.includes(actualShown)
        const notMisclassified = !bodyText.includes('服务端身份尚未确认')

        const ok =
          unpinnedCode === 'UNTRUSTED_SERVER' && typeof unpinnedFp === 'string' &&
          different &&
          changedCode === 'SERVER_IDENTITY_CHANGED' &&
          shellBack && navRail && navSync && panelUp && filled && clicked &&
          bannerUp && persistent &&
          showsExpected && showsActual && notMisclassified

        const diagExpr = '({"buttons": document.querySelectorAll("button").length, ' +
          '"lock": !!document.querySelector(".lockscreen"), ' +
          '"shellVis": (() => { const s = document.querySelector(".app-shell"); return s ? getComputedStyle(s).visibility : "no-shell" })(), ' +
          '"head": (document.body.innerText || "").slice(0, 120)})'
        const domDiag = ok ? '' : ' ‖DOM=' + JSON.stringify(await cdp.eval(diagExpr).catch((e) => String(e && e.message ? e.message : e)))
        record('S21', '同步身份变化：渲染层常驻告警（真 TLS 服务端 + 真 UI 端到端）', ok ? 'PASS' : 'FAIL',
          `未钉扎code=${unpinnedCode ?? '—'} 身份变化code=${changedCode ?? '—'} 两身份不同=${different} ` +
          `锁屏=${lockSeen ? '见' : '无'} 解锁=${lockCleared} 外壳恢复=${shellBack} ` +
          `导航=${navRail}/${navSync} 面板=${panelUp} 填表=${filled} 点登录=${clicked} ` +
          `告警出现=${bannerUp} 常驻=${persistent} ` +
          `已记录显示=${showsExpected} 本次收到显示=${showsActual} 未误判成"未钉扎"=${notMisclassified}` + domDiag)
      } catch (err) {
        record('S21', '同步身份变化：渲染层常驻告警', 'FAIL', String(err?.message ?? err))
      } finally {
        for (const s of startedServers) s.close()
      }
    }

    // ════════════════════════════════════════════════════════════
    // 以下条目需要**真实 SSH 主机**：用仓库自带的 SSH 测试主机
    // （scripts/ssh-test-host.mjs：真实 ssh2 服务端 + 真实子进程 + 真实文件系统）
    // ════════════════════════════════════════════════════════════
    let sshHost = null
    try {
      sshHost = await startSshHost()
      globalThis.__sshHostStop = sshHost.stop
    } catch (err) {
      console.log(`\n⚠️ SSH 测试主机未启动（${err.message}），跳过依赖它的条目`)
    }

    if (sshHost) {
      const { host, port, username, password, workspace } = sshHost
      /** 页内收集某个会话的输出（通过真实 SSH_DATA 事件） */
      const collect = async (sessionId, holdMs) => {
        await cdp.eval(`(() => {
          window.__acc = window.__acc || {};
          if (!window.__acc['${sessionId}']) {
            window.__acc['${sessionId}'] = '';
            window.t1000.on('SSH_DATA', (p) => {
              if (p && p.sessionId === '${sessionId}') window.__acc['${sessionId}'] += p.data;
            });
          }
          return true;
        })()`)
        await sleep(holdMs)
        return cdp.eval(`window.__acc['${sessionId}'] || ''`)
      }

      /**
       * 等**真实弹窗**出现并点它。
       *
       * ⚠️ 这里刻意**不替产品自动应答**（早先我脚本看到 `SSH_HOST_KEY_ASK` 就自己调
       * `ssh.verifyHostKey`）：那样会让"渲染层根本没订阅该事件"这个**阻断性缺陷**
       * 被验收掩盖成绿灯 —— 而真实用户连任何新主机都会卡到握手超时。
       * 夹具只应"操作产品"，不应"代替产品"。
       */
      const clickByText = async (includes, timeoutMs = 15000) => {
        const ok = await cdp.eval(`(async () => {
          const deadline = Date.now() + ${timeoutMs};
          while (Date.now() < deadline) {
            const btn = [...document.querySelectorAll('button')]
              .find((b) => (b.textContent || '').includes(${JSON.stringify(includes)}) && !b.disabled);
            if (btn) { btn.click(); return true; }
            await new Promise((r) => setTimeout(r, 200));
          }
          return false;
        })()`)
        return ok === true
      }
      /** 等某个标题的弹窗出现（证明 UI 真的在处理该询问） */
      const waitForDialog = async (titleIncludes, timeoutMs = 15000) => {
        const found = await cdp.eval(`(async () => {
          const deadline = Date.now() + ${timeoutMs};
          while (Date.now() < deadline) {
            const t = document.body.innerText || '';
            if (t.includes(${JSON.stringify(titleIncludes)})) return true;
            await new Promise((r) => setTimeout(r, 200));
          }
          return false;
        })()`)
        return found === true
      }
      /** 从弹窗正文里把指纹抠出来当证据 */
      const readFingerprint = async () =>
        cdp.eval(`(document.body.innerText || '').match(/SHA256:[A-Za-z0-9+/=]+/)?.[0] ?? ''`)

      const sshConnection = {
        kind: 'ssh',
        id: `acc-${Date.now().toString(16)}`,
        name: '验收-SSH 测试主机',
        host,
        port,
        username,
        authType: 'password',
        password,
        createdAt: '',
        updatedAt: '',
      }

      // ════ 第 1 条：SSH 连接出终端（真实握手 + 真实命令回显 + **真实指纹弹窗**）════
      let sessionId = null
      try {
        // connect 是异步的：它会等在 UI 应答指纹后才完成，所以这里**不 await**，
        // 而是并行去等弹窗（否则会卡在超时上，正是真实用户遇到的现象）
        const connectPromise = cdp.eval(INVOKE('ssh', 'connect', { connection: sshConnection }))

        const dialogShown = await waitForDialog('主机指纹')
        const fingerprint = dialogShown ? await readFingerprint() : ''
        const accepted = dialogShown ? await clickByText('接受并保存') : false

        const res = await connectPromise
        sessionId = res?.sessionId

        const out = await (async () => {
          await collect(sessionId, 1000)
          await cdp.eval(INVOKE('ssh', 'write', { sessionId, data: 'echo ACCEPT_TERMINAL_OK\n' }))
          return collect(sessionId, 2500)
        })()

        const echoed = typeof out === 'string' && out.includes('ACCEPT_TERMINAL_OK')
        record('1', 'SSH 连接出终端（真实握手 + 真实命令回显）',
          dialogShown && accepted && echoed ? 'PASS' : 'FAIL',
          `指纹弹窗=${dialogShown} 已接受=${accepted} 回显=${echoed} 指纹=${fingerprint.slice(0, 30) || '—'}`)
      } catch (err) {
        record('1', 'SSH 连接出终端', 'FAIL', String(err.message ?? err))
      }

      // ════ 命令块（OSC 133）：真实字节 → 退出码 ════
      try {
        // 先确认"没拿到"时给的是**可操作原因**而不是空对象
        const before = await cdp.eval(INVOKE('shellIntegration', 'listCommandBlocks', { sessionId }))

        // 让远端 printf 出 OSC 133 序列：A(提示符) B(命令开始) C(输出开始) D;7(退出码 7)
        const seq = "printf '\\033]133;A\\007\\033]133;B\\007echo hi\\033]133;C\\007out\\033]133;D;7\\007'\n"
        await cdp.eval(INVOKE('ssh', 'write', { sessionId, data: seq }))

        let after = null
        for (let i = 0; i < 30; i++) {
          await sleep(250)
          after = await cdp.eval(
            INVOKE('shellIntegration', 'listCommandBlocks', { sessionId, limit: 10 }),
          )
          if ((after?.blocks ?? []).length > 0) break
        }
        const blocks = after?.blocks ?? []
        const withExit = blocks.filter((b) => b.exitCode === 7)
        record('S20', '命令块（OSC 133）：从真实字节读到退出码',
          withExit.length > 0 ? 'PASS' : 'FAIL',
          `块 ${blocks.length} 个；退出码=7 的 ${withExit.length} 个；` +
            `shellIntegration=${after?.shellIntegration}；` +
            `未拿到时的原因=${before?.reason ? '有' : '无'}`)
      } catch (err) {
        record('S20', '命令块（OSC 133）', 'FAIL', String(err.message ?? err))
      }

      // ════ 主进程 cwd 跟踪（ssh.getCwd，来自 OSC 7）════
      try {
        // 先确认"还没拿到"时返回 null + 可操作原因（而不是抛错或空对象）
        const before = await cdp.eval(INVOKE('ssh', 'getCwd', { sessionId }))

        // 让远端 shell 输出一个 OSC 7（用 printf 直接发字节，不依赖 shell 配置）
        const target = '/tmp/t1000-cwd-verify'
        await cdp.eval(
          INVOKE('ssh', 'write', {
            sessionId,
            data: `printf '\\033]7;file://%s${target}\\007' "$HOSTNAME"\n`,
          }),
        )
        let after = null
        for (let i = 0; i < 30; i++) {
          await sleep(250)
          after = await cdp.eval(INVOKE('ssh', 'getCwd', { sessionId }))
          if (after?.cwd) break
        }
        const ok = after?.cwd === target
        record('S13', '主进程 cwd 跟踪（OSC 7 → ssh.getCwd）', ok ? 'PASS' : 'FAIL',
          ok
            ? `读到 ${after.cwd}（source=${after.source}）；未拿到时的原因文案=${before?.reason ? '有' : '无'}`
            : `未读到，after=${JSON.stringify(after)}`)
      } catch (err) {
        record('S13', '主进程 cwd 跟踪', 'FAIL', String(err.message ?? err))
      }

      // ════ 第 11 条：监控面板（真实 exec 采集）════
      try {
        await cdp.eval(INVOKE('monitor', 'start', { sessionId }))
        // 真实形状是 { sessionId, at, system?, cpu?, memory?, network?, disk?, processes? }
        // —— 没有 `cards` 字段（我第一版按印象写的，于是误判成"0 张卡片"）
        const snap = await cdp.eval(INVOKE('monitor', 'getSnapshot', { sessionId, force: true }))
        const sections = ['system', 'cpu', 'memory', 'network', 'disk', 'processes'].filter(
          (k) => snap?.[k] !== undefined,
        )
        const cpu = snap?.cpu
        const mem = snap?.memory
        const detail = [
          `分区 ${sections.join('/') || '无'}`,
          cpu ? `CPU ${cpu.usagePercent ?? cpu.usage ?? '—'}%` : '',
          mem ? `内存 ${mem.usedPercent ?? mem.used ?? '—'}%` : '',
          `进程 ${snap?.processes?.length ?? 0} 个`,
        ]
          .filter(Boolean)
          .join('，')
        record('11', '监控面板：真实 exec 采集出数据', sections.length > 0 ? 'PASS' : 'FAIL', detail)
      } catch (err) {
        record('11', '监控面板', 'FAIL', String(err.message ?? err))
      }

      // ════ 第 4 条：SFTP 上传下载（真实协议 + 真实磁盘）════
      try {
        const localFile = join(PROFILE, 'acc-upload.bin')
        const payload = Buffer.alloc(256 * 1024)
        for (let i = 0; i < payload.length; i++) payload[i] = i % 251
        writeFileSync(localFile, payload)
        // ⚠️ 远端路径是**相对 SFTP 根**的：测试主机把 `--root` 作为 SFTP 根，
        // 所以远端应写 `/acc-upload.bin`，而不是宿主机上的绝对路径（我第一版就错在这，
        // 结果文件写到了 workspace 之外→核对时"找不到文件"）。
        const remotePath = '/acc-upload.bin'

        const up = await cdp.eval(INVOKE('sftp', 'upload', {
          sessionId, direction: 'upload', sourcePath: localFile, targetPath: remotePath,
        }))
        // 等传输完成（事件驱动；这里轮询 listTransfers 到终态）
        let done = false
        for (let i = 0; i < 40 && !done; i++) {
          await sleep(250)
          const list = await cdp.eval(INVOKE('sftp', 'listTransfers', { sessionId }))
          const t0 = (list?.transfers ?? list ?? []).find?.((x) => x.transferId === up?.transferId)
          if (t0 && ['done', 'completed', 'finished', 'failed', 'cancelled'].includes(t0.state)) done = true
        }
        // 用真实文件系统核对：字节必须完全一致
        const hostSidePath = join(workspace, 'acc-upload.bin')
        const remoteBytes = existsSync(hostSidePath) ? readFileSync(hostSidePath) : null
        const sameSize = remoteBytes?.length === payload.length
        const sameHash = remoteBytes ? remoteBytes.equals(payload) : false

        // 下载回来再比对
        const backPath = join(PROFILE, 'acc-download.bin')
        const down = await cdp.eval(INVOKE('sftp', 'download', {
          sessionId, direction: 'download', sourcePath: remotePath, targetPath: backPath,
        }))
        // ⚠️ 必须等**传输到终态**，不能只等"文件出现" —— 文件一创建就存在了，
        // 此时内容还在写，比对必然失败（我第一版就偷懒只等 existsSync，于是出现间歇失败）。
        for (let i = 0; i < 60; i++) {
          await sleep(250)
          const list = await cdp.eval(INVOKE('sftp', 'listTransfers', { sessionId }))
          const d0 = (list?.transfers ?? list ?? []).find?.((x) => x.transferId === down?.transferId)
          if (d0 && ['done', 'completed', 'finished', 'failed', 'cancelled'].includes(d0.state)) break
        }
        await sleep(200) // 给落盘的最后一小段留出时间
        const back = existsSync(backPath) ? readFileSync(backPath) : null
        const roundTrip = back ? back.equals(payload) : false

        record('4', 'SFTP 上传下载：真实磁盘字节一致（256KB）',
          sameHash && roundTrip ? 'PASS' : 'FAIL',
          `远端大小一致=${sameSize} 远端内容一致=${sameHash} 往返一致=${roundTrip}`)
      } catch (err) {
        record('4', 'SFTP 上传下载', 'FAIL', String(err.message ?? err))
      }

      // ════ 远端编辑写回（此前是「能编辑能保存但改动不回传」的静默丢数据）════
      try {
        const remoteEditPath = '/edit-target.conf'
        const hostEditPath = join(workspace, 'edit-target.conf')
        writeFileSync(hostEditPath, '远端原始内容\n')

        // 走真实链路：物化到本地临时目录
        const opened = await cdp.eval(
          INVOKE('sftp', 'openEditor', { sessionId, path: remoteEditPath }),
        )
        const localCopy = opened?.localPath
        const editId = opened?.editId
        const beforeRemote = readFileSync(hostEditPath, 'utf8')

        // 模拟"用户在系统编辑器里改完保存"
        writeFileSync(localCopy, '用户在编辑器里改过的内容\n')
        const saved = await cdp.eval(INVOKE('sftp', 'saveEditor', { editId }))

        // **核对宿主机上的远端文件**（不是看界面说成功）
        const afterRemote = readFileSync(hostEditPath, 'utf8')
        const written = afterRemote.includes('用户')
        const changed = afterRemote !== beforeRemote

        // 顺带验证"内容没变时跳过"
        const again = await cdp.eval(INVOKE('sftp', 'saveEditor', { editId }))
        await cdp.eval(INVOKE('sftp', 'closeEditor', { editId }))

        record('S15', '远端编辑写回：改动真的落到远端磁盘',
          written && changed && again?.skipped === true ? 'PASS' : 'FAIL',
          `写回字节=${saved?.bytes} 远端已变=${changed} 内容正确=${written} 未变时跳过=${again?.skipped}`)
      } catch (err) {
        record('S15', '远端编辑写回', 'FAIL', String(err.message ?? err))
      }

      // ════ 递归 chmod + 预备命令预览（spec 明确要求 chmod -R 与命令预览）════
      try {
        // 在真实主机上造一棵树
        const root = join(workspace, 'chmod-tree')
        const sub = join(root, 'sub')
        mkdirSync(sub, { recursive: true })
        writeFileSync(join(root, 'top.txt'), 'a')
        writeFileSync(join(sub, 'deep.sh'), 'b')
        chmodSync(join(root, 'top.txt'), 0o644)
        chmodSync(join(sub, 'deep.sh'), 0o644)

        // 1) 预览：只算不改，必须能看到将要执行的命令与影响面
        const preview = await cdp.eval(
          INVOKE('sftp', 'previewChmod', {
            sessionId, path: '/chmod-tree', mode: '700', recursive: true,
          }),
        )
        // 预览阶段**不能**已经把权限改了（否则"预备"就是假的）
        const beforeMode = (statSync(join(sub, 'deep.sh')).mode & 0o777).toString(8)
        const previewOk =
          preview?.summary === 'chmod -R 700 /chmod-tree' &&
          (preview?.entries ?? []).some((e) => e.endsWith('deep.sh')) &&
          beforeMode === '644'

        // 2) 执行递归：**子目录里的文件**也必须变
        const applied = await cdp.eval(
          INVOKE('sftp', 'chmod', {
            sessionId, path: '/chmod-tree', mode: '700', recursive: true,
          }),
        )
        const deepMode = (statSync(join(sub, 'deep.sh')).mode & 0o777).toString(8)
        const topMode = (statSync(join(root, 'top.txt')).mode & 0o777).toString(8)
        const dirMode = (statSync(sub).mode & 0o777).toString(8)

        // 3) 非递归：不应影响子项
        chmodSync(join(sub, 'deep.sh'), 0o644)
        await cdp.eval(
          INVOKE('sftp', 'chmod', { sessionId, path: '/chmod-tree', mode: '755', recursive: false }),
        )
        const deepAfterNonRecursive = (statSync(join(sub, 'deep.sh')).mode & 0o777).toString(8)

        // 不含执行位时**必须给警告**（目录会变得进不去）——这是真机验证发现的坑
        const warnPreview = await cdp.eval(
          INVOKE('sftp', 'previewChmod', {
            sessionId, path: '/chmod-tree', mode: '600', recursive: true,
          }),
        )
        const warnOk = typeof warnPreview?.warning === 'string' && warnPreview.warning.includes('无法进入')

        const ok =
          previewOk && warnOk &&
          deepMode === '700' && topMode === '700' && dirMode === '700' &&
          deepAfterNonRecursive === '644' && // 非递归时子项不动
          (applied?.changed ?? 0) >= 3

        record('S17', '递归 chmod + 预备命令预览（宿主机 stat 核对）', ok ? 'PASS' : 'FAIL',
          `预览 summary=${JSON.stringify(preview?.summary)} 预览未改动=${beforeMode === '644'} ` +
          `危险警告=${warnOk} 递归后 deep=${deepMode} top=${topMode} dir=${dirMode}（应全 700） 非递归后 deep=${deepAfterNonRecursive}（应 644） changed=${applied?.changed}`)
      } catch (err) {
        record('S17', '递归 chmod', 'FAIL', String(err.message ?? err))
      }

      // ════ 第 5 条：端口转发**真的转发**（本机 TCP → SSH → 远端 TCP）════
      try {
        // 起一个本机 echo 服务当作"远端目标"
        const echo = createServer((sock) => sock.pipe(sock))
        await new Promise((r) => echo.listen(0, '127.0.0.1', r))
        const echoPort = echo.address().port

        const opened = await cdp.eval(INVOKE('forward', 'open', {
          tunnel: {
            kind: 'tunnel', id: `tun-${Date.now().toString(16)}`, name: '验收-本地转发',
            // serverId 传**会话 id**：这正是本轮修好的解析（也支持连接 id）
            serverId: sessionId,
            type: 'local', localHost: '127.0.0.1', localPort: 0,
            remoteHost: '127.0.0.1', remotePort: echoPort,
            autoReconnect: false, createdAt: '', updatedAt: '',
          },
        }))
        const boundPort = opened?.boundPort ?? opened?.port
        // 从 Node 侧真实连入被转发的端口
        const echoed = await new Promise((resolve, reject) => {
          const s = netConnect(boundPort, '127.0.0.1')
          let got = ''
          s.setTimeout(4000)
          s.on('connect', () => s.write('FORWARD_OK'))
          s.on('data', (d) => (got += d.toString()))
          s.on('timeout', () => { s.destroy(); reject(new Error(`转发读回超时（已收到 ${got}）`)) })
          s.on('error', reject)
          setTimeout(() => { s.destroy(); resolve(got) }, 1200)
        })
        echo.close()
        record('5', '端口转发：数据真的经 SSH 隧道往返',
          echoed.includes('FORWARD_OK') ? 'PASS' : 'FAIL',
          `本地:${boundPort} → SSH → 远端:${echoPort}，读回 ${JSON.stringify(echoed)}`)
      } catch (err) {
        record('5', '端口转发', 'FAIL', String(err.message ?? err))
      }

      // ════ 动态转发（SOCKS5）：真实握手 + 数据经 SSH 出站 ════
      try {
        // 本机 echo 服务当"目标"（测试主机与我们在同一台机器，能连到它）
        const echo = createServer((sock) => sock.pipe(sock))
        await new Promise((r) => echo.listen(0, '127.0.0.1', r))
        const echoPort = echo.address().port

        const opened = await cdp.eval(INVOKE('forward', 'open', {
          tunnel: {
            kind: 'tunnel', id: `dyn-${Date.now().toString(16)}`, name: '验收-SOCKS5',
            serverId: sessionId, type: 'dynamic',
            localHost: '127.0.0.1', localPort: 0,
            autoReconnect: false, createdAt: '', updatedAt: '',
          },
        }))
        const proxyPort = opened?.boundPort ?? opened?.port

        // 按 SOCKS5 协议手写握手（RFC 1928）：问候 → 无认证 → CONNECT 目标
        const socksResult = await new Promise((resolve, reject) => {
          const s = netConnect(proxyPort, '127.0.0.1')
          let stage = 0
          const timer = setTimeout(() => { s.destroy(); reject(new Error('SOCKS5 握手超时')) }, 6000)
          s.on('connect', () => s.write(Buffer.from([0x05, 0x01, 0x00])))
          s.on('data', (buf) => {
            if (stage === 0) {
              // 期望 05 00（选择"无认证"）
              if (buf[0] !== 0x05 || buf[1] !== 0x00) {
                clearTimeout(timer); s.destroy(); reject(new Error(`问候应答异常: ${buf.toString('hex')}`))
                return
              }
              // CONNECT 到 127.0.0.1:echoPort
              const req = Buffer.from([0x05, 0x01, 0x00, 0x01, 127, 0, 0, 1, echoPort >> 8, echoPort & 0xff])
              s.write(req)
              stage = 1
              return
            }
            if (stage === 1) {
              // 期望 05 00 ...（成功）
              if (buf[0] !== 0x05 || buf[1] !== 0x00) {
                clearTimeout(timer); s.destroy(); reject(new Error(`CONNECT 被拒: ${buf.toString('hex')}`))
                return
              }
              s.write('SOCKS5_OK')
              stage = 2
              return
            }
            clearTimeout(timer)
            const got = buf.toString()
            s.destroy()
            resolve(got)
          })
          s.on('error', (e) => { clearTimeout(timer); reject(e) })
        })
        echo.close()
        record('S18', '动态转发 SOCKS5：真实握手 + 数据经 SSH 出站',
          socksResult.includes('SOCKS5_OK') ? 'PASS' : 'FAIL',
          `本地代理:${proxyPort} → SOCKS5 CONNECT 127.0.0.1:${echoPort} → 读回 ${JSON.stringify(socksResult)}`)
      } catch (err) {
        record('S18', '动态转发 SOCKS5', 'FAIL', String(err.message ?? err))
      }

      // ════ 远程转发（ssh -R）：远端监听 → 真实连接转回本机目标 ════
      try {
        // 本机目标服务：收到连接即回一段可核对载荷
        const revTarget = createServer((sock) => sock.end('REMOTE_FORWARD_OK'))
        await new Promise((r) => revTarget.listen(0, '127.0.0.1', r))
        const revTargetPort = revTarget.address().port

        const opened = await cdp.eval(INVOKE('forward', 'open', {
          tunnel: {
            kind: 'tunnel', id: `rev-${Date.now().toString(16)}`, name: '验收-ssh -R',
            serverId: sessionId, type: 'remote',
            // ssh -R：远端（测试主机）监听 remotePort，入站连接转回本机 localHost:localPort。
            // remotePort 传 0 由服务端分配，实际端口经 forwardIn 回调返回。
            remoteHost: '127.0.0.1', remotePort: 0,
            localHost: '127.0.0.1', localPort: revTargetPort,
            autoReconnect: false, createdAt: '', updatedAt: '',
          },
        }))
        const revBoundPort = opened?.boundPort

        // 连"远端监听的那个端口"取数：内容只能来自本机目标服务
        const revGot = await new Promise((resolve, reject) => {
          const s = netConnect(revBoundPort, '127.0.0.1')
          let acc = ''
          const timer = setTimeout(() => { s.destroy(); reject(new Error('远程转发取数超时')) }, 6000)
          s.on('data', (d) => { acc += d.toString() })
          s.on('end', () => { clearTimeout(timer); resolve(acc) })
          s.on('error', (e) => { clearTimeout(timer); reject(e) })
        })
        revTarget.close()
        await cdp.eval(INVOKE('forward', 'close', { tunnelId: opened.tunnelId }))
        record('S18b', '远程转发（ssh -R）：远端监听 → 数据转回本机目标',
          revGot.includes('REMOTE_FORWARD_OK') ? 'PASS' : 'FAIL',
          `远端分配端口:${revBoundPort} → 本机目标 ${revTargetPort} → 读回 ${JSON.stringify(revGot)}`)
      } catch (err) {
        record('S18b', '远程转发（ssh -R）', 'FAIL', String(err.message ?? err))
      }

      // ════ 第 13 条：并发广播（一次输入，多会话都收到）════
      try {
        const c2 = { ...sshConnection, id: `acc2-${Date.now().toString(16)}`, name: '验收-第二台' }
        const s2 = (await cdp.eval(INVOKE('ssh', 'connect', { connection: c2 })))?.sessionId
        await collect(s2, 800)
        const group = await cdp.eval(INVOKE('broadcast', 'create', { sessionIds: [sessionId, s2], mode: 'broadcast' }))
        const gid = group?.group?.groupId
        const sent = await cdp.eval(INVOKE('broadcast', 'send', { groupId: gid, data: 'echo BCAST_OK\n' }))
        const out1 = await collect(sessionId, 2000)
        const out2 = await collect(s2, 500)
        const both = out1.includes('BCAST_OK') && out2.includes('BCAST_OK')
        record('13', '并发广播：一次输入多处执行',
          both && (sent?.delivered ?? 0) >= 2 ? 'PASS' : 'FAIL',
          `delivered=${sent?.delivered} skipped=${sent?.skipped} 会话1=${out1.includes('BCAST_OK')} 会话2=${out2.includes('BCAST_OK')}`)
      } catch (err) {
        record('13', '并发广播', 'FAIL', String(err.message ?? err))
      }

      // ════ 第 2 条：跳板机链路（经测试主机自身再跳一次）════
      try {
        const jumped = await cdp.eval(INVOKE('ssh', 'connect', {
          connection: {
            ...sshConnection,
            id: `acc-jump-${Date.now().toString(16)}`,
            name: '验收-经跳板机',
            jumpChain: [{
              id: 'hop-1', name: 'hop', host, port, username, authType: 'password', password,
            }],
          },
        }))
        const jid = jumped?.sessionId
        await collect(jid, 1000)
        await cdp.eval(INVOKE('ssh', 'write', { sessionId: jid, data: 'echo JUMP_OK\n' }))
        const jout = await collect(jid, 2500)
        record('2', '跳板机链路：经一跳建立会话',
          jout.includes('JUMP_OK') ? 'PASS' : 'FAIL',
          jout.includes('JUMP_OK') ? '经跳板机连上并收到回显' : `未见回显：${JSON.stringify(jout.slice(0, 120))}`)
      } catch (err) {
        record('2', '跳板机链路', 'FAIL', String(err.message ?? err))
      }

      // ── 纯 UI 层 / 需要外部服务的条目，如实标注 ──
      record('3', '终端搜索/复制/字体/编码/多标签/分屏', 'SKIP',
        '属渲染层交互（已在 UI 侧单独自验），非本脚本的 IPC 链路范围')
      record('2b', 'SOCKS5 代理', 'SKIP', '需要一个外部 SOCKS5 服务端，测试主机不提供')
      // ════ 第 9 条：AI 助手真实对话（需要真实供应商 key）════
      const aiKey = process.env.T1000_AI_KEY
      const aiStub = process.env.T1000_AI_STUB
      const aiModel = process.env.T1000_AI_MODEL || (aiStub ? 'stub-model' : 'z-ai/glm-5.3-flash')
      // 有替身就用替身：这样 `??` 通道能被**确定性**验证（不依赖真实模型的延迟）
      const aiBaseUrl = aiStub ?? 'https://integrate.api.nvidia.com/v1'
      if (!aiKey && !aiStub) {
        record('9', 'AI 助手配 key 真实对话', 'SKIP',
          '未提供 T1000_AI_KEY（护栏逻辑由单测覆盖；配 provider/发消息/收回复的链路需要真实供应商）')
      } else {
        try {
          // 配一个 OpenAI 兼容 provider（NVIDIA NIM 即是），并把 key 交给主进程
          await cdp.eval(
            INVOKE('settings', 'set', {
              path: 'ai.providers',
              value: [
                {
                  id: 'acc-nim',
                  name: '验收用 NIM',
                  kind: 'openai',
                  baseUrl: aiBaseUrl,
                  apiKey: aiKey ?? 'stub-key',
                  model: aiModel,
                  maxTokens: 64,
                },
              ],
            }),
          )
          await cdp.eval(INVOKE('settings', 'set', { path: 'ai.activeProviderId', value: 'acc-nim' }))
          const providers = await cdp.eval(INVOKE('ai', 'listProviders', {}))
          // 只断言"已配置密钥"这个布尔，**不回显密钥**
          const hasKey = JSON.stringify(providers).includes('"hasApiKey":true')

          // 先订阅 AI 事件：回复可能是**流式**到达的，而且失败原因也只在事件里
          await cdp.eval(`(() => {
            window.__accAi = { deltas: '', errors: [], done: false };
            window.t1000.on('AI_DELTA', (p) => { if (p && p.text) window.__accAi.deltas += p.text; });
            window.t1000.on('AI_ERROR', (p) => { window.__accAi.errors.push(p && (p.message || JSON.stringify(p))); });
            window.t1000.on('AI_DONE', () => { window.__accAi.done = true; });
            return true;
          })()`)
          const sent = await cdp.eval(
            INVOKE('ai', 'send', { text: '只回复四个字：验收通过' }),
          )
          const chatId = sent?.chatId ?? sent?.id
          let reply = ''
          for (let i = 0; i < 60; i++) {
            await sleep(500)
            const chat = await cdp.eval(INVOKE('ai', 'getChat', { chatId }))
            const msgs = chat?.messages ?? chat?.chat?.messages ?? []
            const last = msgs.filter((m) => m.role === 'assistant').pop()
            reply = last?.content ?? ''
            if (reply) break
          }
          const evtRaw = await cdp.eval('JSON.stringify(window.__accAi || null)')
          const evt = JSON.parse(evtRaw || 'null')
          const streamed = evt?.deltas ?? ''
          const effective = reply || streamed
          // ── 顺带验证 `??` AI 建议通道（同一 provider）────────────────
          try {
            await cdp.eval(INVOKE('settings', 'set', { path: 'completion.aiSuggestion', value: true }))
            const t0 = Date.now()
            const sug = await cdp.eval(
              // ⚠️ cursor 必须覆盖到 `??`：line 是 11 字符，写 9 等于把标记切掉
              INVOKE('completion', 'complete', { line: 'docker pu??', cursor: 'docker pu??'.length }),
            )
            const elapsed = Date.now() - t0
            const cands = sug?.candidates ?? []
            // ⚠️ 不能只看 kind==='ai'：**失败时的占位提示候选也是 'ai'**
            //（value=原样 token、score=0）。我第一版就被它骗过：S16 显示 PASS，
            // 而 notes 里明明写着"请求超时"。真实 AI 候选 score=900-序号，占位是 0。
            const realAi = cands.filter((c) => c.kind === 'ai' && (c.score ?? 0) > 0)
            const notes = (sug?.notes ?? []).join(' | ')
            record('S16', '?? AI 建议通道（真实模型出候选）',
              realAi.length > 0 ? 'PASS' : 'FAIL',
              `耗时 ${elapsed}ms 候选 ${cands.length}（真实 AI ${realAi.length}）首条=${JSON.stringify(realAi[0]?.value ?? '')} 源=${aiStub ? '本地替身(仅验证链路)' : aiModel} notes=${notes.slice(0, 60)}`)
          } catch (err) {
            record('S16', '?? AI 建议通道', 'FAIL', String(err.message ?? err))
          }

          record('9', 'AI 助手配 key 真实对话（真实供应商往返）',
            hasKey && effective.length > 0 ? 'PASS' : 'FAIL',
            `hasApiKey=${hasKey} 模型=${aiModel} 落库回复=${reply.length} 流式累计=${streamed.length} done=${evt?.done} errors=${JSON.stringify(evt?.errors ?? []).slice(0, 200)} 前 40 字=${JSON.stringify(effective.slice(0, 40))}`)
        } catch (err) {
          record('9', 'AI 助手真实对话', 'FAIL', String(err.message ?? err))
        }
      }
    }

    // ── 截图（主界面 + 工具页）──
    // ── 截图（主界面 + 工具页）──
    try {
      const shot = await cdp.send('Page.captureScreenshot', { format: 'png' })
      const { writeFileSync } = await import('node:fs')
      writeFileSync('/tmp/acceptance-main.png', Buffer.from(shot.data, 'base64'))
      console.log('\n📸 主界面截图: /tmp/acceptance-main.png')
    } catch {
      /* 截图失败不影响结论 */
    }

    cdp.close()
  } finally {
    // 顺序很重要：**先退出应用，再拆掉 SSH 测试主机**。
    // 反过来等于"把远端从应用脚下抽走" —— 应用在退出路径上还要处理一堆
    // 已经断掉的会话/通道，多了一类无关的失败面（我第一版就是反的）。
    stop()
    await sleep(500)
    globalThis.__sshHostStop?.()
  }

  const fail = results.filter((r) => r.status === 'FAIL')
  const pass = results.filter((r) => r.status === 'PASS')
  const skip = results.filter((r) => r.status === 'SKIP')
  console.log(
    `\n===== 验收汇总：通过 ${pass.length} / 失败 ${fail.length} / 跳过 ${skip.length} =====`,
  )
  if (fail.length > 0) {
    console.log('失败项：')
    for (const f of fail) console.log(`  ❌ [${f.id}] ${f.title} — ${f.detail}`)
    process.exitCode = 1
  }
}

main().catch((err) => {
  console.error('验收运行失败：', err)
  process.exitCode = 1
})
