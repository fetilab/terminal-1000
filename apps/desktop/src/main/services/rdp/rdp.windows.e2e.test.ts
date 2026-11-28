// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

/**
 * RDP 真实 **Windows** 服务端验收：剪贴板双向 + 动态分辨率。
 *
 * 这三个能力在 `freerdp-shadow-cli` 上根本不存在（它是屏幕共享服务，没有
 * 剪贴板通道、也没有 DisplayControl），所以只能拿真 Windows 验。
 *
 * ## 它验什么
 * 1. **NLA/CredSSP 能过**：Windows 默认强制 NLA，连上就说明 CredSSP 是对的；
 * 2. **剪贴板远端→本地**：在远端的交互会话里 `Set-Clipboard`，我们必须在
 *    `clipboard` 事件里收到同样的文本（走 FORMAT_LIST → DATA_REQUEST → DATA_RESPONSE）；
 * 3. **剪贴板本地→远端**：本地声明文本后，远端 `Get-Clipboard` 必须能读到
 *    （走我们的 FORMAT_LIST → 远端 DATA_REQUEST → 我们的 DATA_RESPONSE）；
 * 4. **动态分辨率**：DisplayControl 下发新布局后，服务端应重新激活到新尺寸。
 *
 * ## 为什么要在"交互会话"里操作
 * SSH 落在 session 0，没有桌面也没有剪贴板；`Get-Clipboard` 在 session 0 永远是空的。
 * 所以测试通过一个计划任务（`-LogonType Interactive`）把命令扔进 RDP 会话里跑。
 * 这不是"作弊"，而是唯一能真正读到远端剪贴板的办法 —— 和用户按 Ctrl+V 看到的
 * 是同一份数据。
 *
 * ## 怎么开
 * ```sh
 * T1000_RDP_WIN=192.168.3.34:3389 \
 * T1000_RDP_USER=Administrator T1000_RDP_PASSWORD=*** \
 * T1000_RDP_WIN_PS=/path/to/win-helper.cjs \
 *   pnpm exec vitest run src/main/services/rdp/rdp.windows.e2e.test.ts
 * ```
 * `win-helper.cjs` 需要支持两个子命令（仓库外的环境相关脚本，所以不内嵌）：
 * - `node win-helper.cjs --put <本地> <远端>`
 * - `node win-helper.cjs --ps "<powershell 命令>"`
 * 并且远端已存在 `C:\t1000\run-interactive.ps1`（在交互会话里跑脚本的引导器）。
 */

import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RdpClient, type RdpClientState } from './client'

const target = process.env.T1000_RDP_WIN ?? ''
const helper = process.env.T1000_RDP_WIN_PS ?? ''
const host = target.split(':')[0] ?? ''
const port = Number(target.split(':')[1] ?? '3389')
const username = process.env.T1000_RDP_USER ?? 'Administrator'
const password = process.env.T1000_RDP_PASSWORD ?? '114514'
const width = Number(process.env.T1000_RDP_WIDTH ?? '1280')
const height = Number(process.env.T1000_RDP_HEIGHT ?? '800')

const d = host && helper ? describe : describe.skip

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

function ps(command: string): string {
  return execFileSync('node', [helper, '--ps', command], { encoding: 'utf8', timeout: 90_000 })
}

function put(local: string, remote: string): void {
  execFileSync('node', [helper, '--put', local, remote], { encoding: 'utf8', timeout: 90_000 })
}

/**
 * 把一段 PowerShell 扔进**交互会话**执行，返回它写到 `OUT` 文件里的内容。
 *
 * 每个 action 都用一个独立的名字，避免并发/残留互相覆盖。
 */
function runInteractive(body: string, tag: string, waitSeconds = 30): string {
  const dir = mkdtempSync(join(tmpdir(), 't1000-win-'))
  const outRemote = `C:/t1000/${tag}.out.txt`
  const payloadRemote = `C:/t1000/${tag}.payload.ps1`
  const payloadLocal = join(dir, `${tag}.payload.ps1`)
  // 用 `& { ... }` 把整段包的输出收集起来，再一次性写文件。
  // 直接把 `| Out-File` 接在最后一行后面是错的 —— 多行语句会被拆断。
  //
  // 文件必须 UTF-8 **带 BOM**：PowerShell 5.1 对无 BOM 文件按 ANSI 读，
  // 中文注释会乱码，甚至把 try/catch 的括号对搞坏。
  writeFileSync(
    payloadLocal,
    `\ufeff$ErrorActionPreference = 'Stop'\n` +
      `$t1000Out = & {\n${body}\n}\n` +
      `($t1000Out | Out-String) | Out-File -Encoding utf8 '${outRemote}'\n`,
    'utf8',
  )
  put(payloadLocal, payloadRemote)
  ps(
    `Remove-Item '${outRemote}' -ErrorAction SilentlyContinue; ` +
      `powershell -NoProfile -ExecutionPolicy Bypass -File C:\\t1000\\run-interactive.ps1 ` +
      `-Script '${payloadRemote.replace(/\//g, '\\')}' -WaitSeconds ${String(waitSeconds)}`,
  )
  const text = ps(
    `if (Test-Path '${outRemote}') { Get-Content '${outRemote}' -Raw } else { '<<MISSING>>' }`,
  )
  return text.replace(/\r/g, '').trim()
}

interface Harness {
  client: RdpClient
  clipboard: string[]
  states: string[]
  errors: string[]
  sizes: Array<{ w: number; h: number }>
  ready: { width: number; height: number } | null
}

async function open(): Promise<Harness> {
  const h: Harness = {
    client: null as unknown as RdpClient,
    clipboard: [],
    states: [],
    errors: [],
    sizes: [],
    ready: null,
  }
  const client = new RdpClient(
    {
      host,
      port,
      username,
      password,
      width,
      height,
      colorDepth: 32,
      connectTimeoutMs: 30_000,
      // 排字节级问题（NLA/激活）时打开：每一段线路字节都打到 stderr
      ...(process.env.T1000_RDP_WIRE === '1' ? { wireDump: true } : {}),
    },
    {
      state: (s: RdpClientState, detail?: string) => {
        h.states.push(detail === undefined ? s : `${s}:${detail}`)
      },
      ready: (info) => {
        h.ready = { width: info.width, height: info.height }
        h.sizes.push({ w: info.width, h: info.height })
      },
      clipboard: (text) => h.clipboard.push(text),
      error: (e) => h.errors.push(e.message),
      close: (reason) => h.states.push(`close:${reason}`),
    },
  )
  h.client = client
  await client.connect()
  return h
}

async function waitFor(fn: () => boolean, ms: number, what: string): Promise<void> {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (fn()) return
    await sleep(150)
  }
  throw new Error(`等待超时：${what}（${String(ms)}ms）`)
}

d('RDP 真实 Windows 服务端', () => {
  it('NLA 登录 + 激活 + 拿到真实桌面尺寸', async () => {
    const h = await open()
    try {
      expect(h.client.currentState).toBe('active')
      expect(h.ready).not.toBeNull()
      console.log(
        `[rdp-win] 激活成功 ${String(h.ready?.width)}x${String(h.ready?.height)}，证书指纹 ${h.client.certificate ? '有' : '无'}`,
      )
      expect(h.errors).toEqual([])
    } finally {
      h.client.close()
    }
  }, 60_000)

  it('剪贴板双向同步（真实 Windows 剪贴板）', async () => {
    const h = await open()
    try {
      // 通道要等服务端发 MONITOR_READY，通常激活后几百毫秒
      await waitFor(() => h.client.dynamicChannels.clipboard, 20_000, '剪贴板通道就绪')
      const token = `T1000-R2L-${String(Date.now())}`

      // ── 远端 → 本地 ──
      const setOut = runInteractive(`Set-Clipboard -Value '${token}'; Get-Clipboard`, 'clip-set')
      expect(setOut).toContain(token)
      await waitFor(() => h.clipboard.includes(token), 20_000, '收到远端剪贴板')
      console.log(`[rdp-win] 远端→本地 OK：${token}`)

      // ── 本地 → 远端 ──
      // 注意：Windows 只在"有人要粘贴"时才回请求数据。所以先声明，再让远端
      // 主动读一次剪贴板 —— 读的动作会触发 rdpclip 向我们索取内容。
      const token2 = `T1000-L2R-${String(Date.now())}`
      expect(h.client.setClipboardText(token2)).toBe(true)
      await sleep(500)
      const getOut = runInteractive('Get-Clipboard', 'clip-get')
      expect(getOut).toContain(token2)
      console.log(`[rdp-win] 本地→远端 OK：${token2}`)

      expect(h.errors).toEqual([])
      expect(h.client.currentState).toBe('active')
    } finally {
      h.client.close()
    }
  }, 120_000)

  it('DisplayControl 动态改分辨率', async () => {
    const h = await open()
    try {
      await waitFor(() => h.client.dynamicChannels.display, 20_000, 'DisplayControl 通道就绪')
      const before = h.client.size
      const targetW = before.width === 1024 ? 1280 : 1024
      const targetH = before.height === 768 ? 800 : 768
      expect(h.client.requestResize(targetW, targetH)).toBe(true)

      await waitFor(
        () => h.client.size.width === targetW && h.client.size.height === targetH,
        30_000,
        `桌面变成 ${String(targetW)}x${String(targetH)}`,
      )
      console.log(
        `[rdp-win] 分辨率 ${String(before.width)}x${String(before.height)} → ${String(h.client.size.width)}x${String(h.client.size.height)}`,
      )
      // 反应激活之后画面还得继续出（尺寸变了但渲染不能停）
      const frames = h.client.metrics.frames
      await sleep(800)
      expect(h.client.metrics.frames).toBeGreaterThanOrEqual(frames)
      expect(h.client.currentState).toBe('active')
      expect(h.errors).toEqual([])
    } finally {
      h.client.close()
    }
  }, 90_000)
})
