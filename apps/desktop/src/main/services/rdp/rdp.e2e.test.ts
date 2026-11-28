// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

/**
 * RDP **真实服务端**端到端验证（协议栈自研版）。
 *
 * 与同目录的 `rle.test.ts` / `orders.test.ts` 不同：那些是拿规范样例喂给纯函数，
 * 这里连的是一个**真在跑的 RDP 服务端**，走真 TCP、真 TLS、真 MCS 激活、
 * 真更新流。目的是回答三个单测回答不了的问题：
 *
 * 1. 激活链路（X.224 → TLS → MCS → GCC → caps → ClientInfo → 首帧）是否真的通；
 * 2. 服务端实际下发的 order / bitmap 是否都被解析器认识了（有没有未知类型被跳过）；
 * 3. 解码出来的画面是否**有内容**（不是全黑 / 全单色），以及帧率与带宽。
 *
 * 默认**跳过**（需要外部环境），用环境变量开启：
 *
 * ```sh
 * T1000_RDP_E2E=127.0.0.1:3390 T1000_RDP_PASSWORD=whatever \
 *   pnpm exec vitest run src/main/services/rdp/rdp.e2e.test.ts
 * ```
 *
 * 服务端怎么起（本机实测可行的方式）：
 * ```sh
 * Xvfb :99 -screen 0 1280x800x24 &
 * DISPLAY=:99 freerdp-shadow-cli /sec:tls -auth /port:3390
 * ```
 * `freerdp-shadow-cli` 的 `-auth` 接受任意凭据，所以密码随便填。
 * 它把 X11 桌面当屏幕源，改动桌面（`xsetroot -solid`）就能制造真实画面变化。
 */

import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { RdpClient, type RdpClientState } from './client'
import { decodeBitmap, type RdpFrameCommand } from '@t1000/shared'

const target = process.env.T1000_RDP_E2E ?? ''
const host = target.split(':')[0] ?? ''
const port = Number(target.split(':')[1] ?? '3389')
const username = process.env.T1000_RDP_USER ?? 't1000'
const password = process.env.T1000_RDP_PASSWORD ?? 't1000'
/** 制造画面变化的 X display；不给就跳过"负载帧率"用例 */
const display = process.env.T1000_RDP_DISPLAY ?? ''
const width = Number(process.env.T1000_RDP_WIDTH ?? '1280')
const height = Number(process.env.T1000_RDP_HEIGHT ?? '800')

const d = host ? describe : describe.skip

/**
 * 无头合成器：把帧命令画进一块 RGBA 缓冲。
 *
 * 刻意写成"逐像素、不管好看"的样子 —— 它的唯一目标是让"服务端发来的字节"
 * 变成一个能统计的像素数组，好断言"画面有内容"。渲染层那份 `RdpRenderer`
 * 走 canvas，逻辑同构但用的是浏览器 API，node 里跑不了。
 */
class HeadlessCanvas {
  readonly rgba: Uint8ClampedArray
  /** 每种命令画了几次（按 key 统计） */
  readonly counts = new Map<string, number>()
  /** MEMBLT 引用了哪份缓存（缓存未实现时只记录） */
  readonly cacheMiss = new Set<string>()

  constructor(
    readonly width: number,
    readonly height: number,
  ) {
    this.rgba = new Uint8ClampedArray(width * height * 4)
  }

  apply(cmd: RdpFrameCommand): void {
    this.counts.set(cmd.k, (this.counts.get(cmd.k) ?? 0) + 1)
    switch (cmd.k) {
      case 'bitmap': {
        const px = decodeBitmap({
          data: Buffer.from(cmd.data, 'base64'),
          width: cmd.w,
          height: cmd.h,
          bpp: cmd.bpp,
          compressed: cmd.compressed,
          bottomUp: cmd.bottomUp,
        })
        this.blit(px, cmd.w, cmd.h, cmd.x, cmd.y)
        break
      }
      case 'solidrect': {
        this.fill(cmd.x, cmd.y, cmd.w, cmd.h, cmd.color)
        break
      }
      case 'patblt': {
        // 只声明了 SOLIDPATTERNBRUSHONLY，所以必然是实色填充（PATCOPY）
        this.fill(cmd.x, cmd.y, cmd.w, cmd.h, cmd.color)
        break
      }
      case 'dstblt': {
        // DSTINVERT 用于选中虚线框，其它 rop 当无事发生
        if (cmd.rop === 0x55) this.invert(cmd.x, cmd.y, cmd.w, cmd.h)
        else if (cmd.rop === 0x00) this.fill(cmd.x, cmd.y, cmd.w, cmd.h, 0)
        else if (cmd.rop === 0xff) this.fill(cmd.x, cmd.y, cmd.w, cmd.h, 0xffffff)
        break
      }
      case 'scrblt': {
        this.copyFromScreen(cmd.srcX, cmd.srcY, cmd.w, cmd.h, cmd.x, cmd.y)
        break
      }
      case 'memblt': {
        // 位图缓存尚未实现（也没向服务端声明），出现即记录
        this.cacheMiss.add(`${String(cmd.cacheId)}:${String(cmd.cacheIndex)}`)
        break
      }
      default:
        break
    }
  }

  private blit(src: Uint8ClampedArray, w: number, h: number, x: number, y: number): void {
    if (src.length === 0) return
    for (let row = 0; row < h; row++) {
      const dy = y + row
      if (dy < 0 || dy >= this.height) continue
      for (let col = 0; col < w; col++) {
        const dx = x + col
        if (dx < 0 || dx >= this.width) continue
        const s = (row * w + col) * 4
        const t = (dy * this.width + dx) * 4
        this.rgba[t] = src[s] as number
        this.rgba[t + 1] = src[s + 1] as number
        this.rgba[t + 2] = src[s + 2] as number
        this.rgba[t + 3] = 255
      }
    }
  }

  private fill(x: number, y: number, w: number, h: number, color: number): void {
    const r = (color >> 16) & 0xff
    const g = (color >> 8) & 0xff
    const b = color & 0xff
    for (let row = 0; row < h; row++) {
      const dy = y + row
      if (dy < 0 || dy >= this.height) continue
      for (let col = 0; col < w; col++) {
        const dx = x + col
        if (dx < 0 || dx >= this.width) continue
        const t = (dy * this.width + dx) * 4
        this.rgba[t] = r
        this.rgba[t + 1] = g
        this.rgba[t + 2] = b
        this.rgba[t + 3] = 255
      }
    }
  }

  private invert(x: number, y: number, w: number, h: number): void {
    for (let row = 0; row < h; row++) {
      const dy = y + row
      if (dy < 0 || dy >= this.height) continue
      for (let col = 0; col < w; col++) {
        const dx = x + col
        if (dx < 0 || dx >= this.width) continue
        const t = (dy * this.width + dx) * 4
        this.rgba[t] = 255 - (this.rgba[t] as number)
        this.rgba[t + 1] = 255 - (this.rgba[t + 1] as number)
        this.rgba[t + 2] = 255 - (this.rgba[t + 2] as number)
        this.rgba[t + 3] = 255
      }
    }
  }

  private copyFromScreen(
    sx: number,
    sy: number,
    w: number,
    h: number,
    dx0: number,
    dy0: number,
  ): void {
    // 先快照再写，避免重叠区域自己搬自己
    const tmp = new Uint8ClampedArray(w * h * 4)
    for (let row = 0; row < h; row++) {
      for (let col = 0; col < w; col++) {
        const s = ((sy + row) * this.width + (sx + col)) * 4
        const t = (row * w + col) * 4
        tmp[t] = this.rgba[s] as number
        tmp[t + 1] = this.rgba[s + 1] as number
        tmp[t + 2] = this.rgba[s + 2] as number
        tmp[t + 3] = 255
      }
    }
    this.blit(tmp, w, h, dx0, dy0)
  }

  /** 采样统计：不同颜色数、非黑像素占比、平均亮度 */
  sample(): { colors: number; nonBlack: number; meanLuma: number } {
    const seen = new Set<number>()
    let nonBlack = 0
    let luma = 0
    const total = this.width * this.height
    // 8×8 网格采样，够用且快
    for (let y = 0; y < this.height; y += 8) {
      for (let x = 0; x < this.width; x += 8) {
        const t = (y * this.width + x) * 4
        const r = this.rgba[t] as number
        const g = this.rgba[t + 1] as number
        const b = this.rgba[t + 2] as number
        seen.add((r << 16) | (g << 8) | b)
        if (r + g + b > 12) nonBlack++
        luma += 0.2126 * r + 0.7152 * g + 0.0722 * b
      }
    }
    const samples = Math.ceil(this.width / 8) * Math.ceil(this.height / 8)
    return {
      colors: seen.size,
      nonBlack: nonBlack / samples,
      meanLuma: luma / samples,
    }
  }
}

interface Collected {
  client: RdpClient
  commands: RdpFrameCommand[]
  unknown: string[]
  states: string[]
  ready: { width: number; height: number; colorDepth: number } | null
  errors: string[]
  canvas: HeadlessCanvas
}

async function open(): Promise<Collected> {
  const canvas = new HeadlessCanvas(width, height)
  const c: Collected = {
    client: null as unknown as RdpClient,
    commands: [],
    unknown: [],
    states: [],
    ready: null,
    errors: [],
    canvas,
  }
  const client = new RdpClient(
    { host, port, username, password, width, height, colorDepth: 32, connectTimeoutMs: 20_000 },
    {
      state: (s: RdpClientState, detail?: string) => {
        c.states.push(detail ? `${s}:${detail}` : s)
        if (detail?.includes('未处理的更新')) c.unknown.push(detail)
      },
      ready: (info) => {
        c.ready = { width: info.width, height: info.height, colorDepth: info.colorDepth }
      },
      frame: (cmds) => {
        for (const cmd of cmds) {
          if (cmd.k === 'end') continue
          c.commands.push(cmd)
          canvas.apply(cmd)
        }
      },
      error: (e) => c.errors.push(e.message),
      close: (reason) => c.states.push(`close:${reason}`),
    },
  )
  c.client = client
  await client.connect()
  return c
}

/** 让桌面换色，制造真实的画面变化（服务端才会发更新） */
function paint(color: string): void {
  if (!display) return
  try {
    execFileSync('xsetroot', ['-solid', color], {
      env: { ...process.env, DISPLAY: display },
      stdio: 'ignore',
    })
  } catch {
    // 没有 xsetroot / 没有 X 就静默跳过，用例本身不依赖它
  }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

d('RDP 端到端（真实服务端）', () => {
  it('激活到 active 并拿到远端真实尺寸', async () => {
    const c = await open()
    try {
      expect(c.errors).toEqual([])
      expect(c.states).toContain('active')
      expect(c.ready).not.toBeNull()
      // shadow 服务端会把自己的桌面尺寸报回来，必须是个合理值
      expect(c.ready!.width).toBeGreaterThan(0)
      expect(c.ready!.height).toBeGreaterThan(0)
      expect([16, 24, 32]).toContain(c.ready!.colorDepth)
      console.log(
        `[rdp-e2e] 激活成功 ${String(c.ready!.width)}x${String(c.ready!.height)}@${String(c.ready!.colorDepth)}`,
      )
    } finally {
      c.client.close()
    }
  }, 40_000)

  it('首帧能画出有内容的画面，且没有未处理的更新类型', async () => {
    const c = await open()
    try {
      // 激活后服务端会推一整屏；换几次色确保拿到"有内容"的像素
      paint('#204060')
      await sleep(600)
      paint('#c08040')
      await sleep(900)

      expect(c.errors).toEqual([])
      expect(c.commands.length).toBeGreaterThan(0)
      expect(c.unknown).toEqual([])

      const types = [...c.canvas.counts.entries()].sort((a, b) => b[1] - a[1])
      console.log(
        '[rdp-e2e] 命令分布 ' +
          types.map(([k, v]) => `${k}=${String(v)}`).join(' ') +
          ` 总计=${String(c.commands.length)}`,
      )

      const sample = c.canvas.sample()
      console.log(
        `[rdp-e2e] 画面采样 颜色数=${String(sample.colors)} 非黑占比=${sample.nonBlack.toFixed(3)} 平均亮度=${sample.meanLuma.toFixed(1)}`,
      )
      // 测试用的远端桌面是**纯色**（xsetroot -solid），所以"颜色数=1"才是对的。
      // 这里断言的是两件更有价值的事：画面被真正刷满了（不是零星几块），
      // 且颜色与最后一次设置的一致（解码/通道顺序全对）。
      expect(sample.nonBlack).toBeGreaterThan(0.9)
      expect(sample.colors).toBeGreaterThanOrEqual(1)
      const px = c.canvas.rgba
      const at = (x: number, y: number): number[] => {
        const o = (y * c.canvas.width + x) * 4
        return [px[o] as number, px[o + 1] as number, px[o + 2] as number]
      }
      const last = [0xc0, 0x80, 0x40]
      console.log(`[rdp-e2e] 中心像素 ${at(width >> 1, height >> 1).join(',')}`)
      expect(at(width >> 1, height >> 1)).toEqual(last)
      expect(at(8, 8)).toEqual(last)
    } finally {
      c.client.close()
    }
  }, 40_000)

  it('输入与刷新不影响会话存活（不把连接打死）', async () => {
    const c = await open()
    try {
      await sleep(400)
      for (let i = 0; i < 20; i++) {
        c.client.mouseMove(100 + i * 10, 100 + i * 5)
        await sleep(10)
      }
      c.client.mouseButton('left', true, 200, 200)
      c.client.mouseButton('left', false, 200, 200)
      c.client.mouseWheel(-120, 200, 200)
      c.client.keyScancode(0x1e, false, false) // 'a'
      c.client.keyScancode(0x1e, false, true)
      c.client.refreshAll()
      await sleep(700)

      expect(c.errors).toEqual([])
      expect(c.client.currentState).toBe('active')
      const after = c.client.metrics.frames
      expect(after).toBeGreaterThan(0)
      console.log(`[rdp-e2e] 输入后仍存活，累计帧=${String(after)}`)
    } finally {
      c.client.close()
    }
  }, 40_000)
})

/**
 * 帧数与带宽基准。
 *
 * 分两段量：
 * 1. **静态**：不动桌面，量的是"服务端空闲时的底噪"（心跳类更新很少，fps 应极低）；
 * 2. **负载**：每 80ms 换一次桌面底色，服务端每次都要推整屏 bitmap，
 *    这时 fps 反映的是"服务端编码 + 链路 + 我们解码"的总吞吐。
 */
d('RDP 帧数/带宽基准', () => {
  it('测量静态与负载两段 fps/带宽', async () => {
    const c = await open()
    try {
      await sleep(500)
      const idleStart = c.client.metrics
      await sleep(1500)
      const idleEnd = c.client.metrics
      const idleFrames = idleEnd.frames - idleStart.frames
      const idleKb = (idleEnd.bytesIn - idleStart.bytesIn) / 1024

      const colors = ['#101010', '#802020', '#208020', '#202080', '#808020', '#208080']
      const loadStart = c.client.metrics
      const t0 = Date.now()
      for (let i = 0; i < 40; i++) {
        paint(colors[i % colors.length] as string)
        await sleep(80)
      }
      const elapsed = Date.now() - t0
      const loadEnd = c.client.metrics
      const loadFrames = loadEnd.frames - loadStart.frames
      const loadKb = (loadEnd.bytesIn - loadStart.bytesIn) / 1024

      const decodeMs = c.commands
        .filter((x) => x.k === 'bitmap')
        .reduce((sum, x) => sum + (x.k === 'bitmap' ? x.w * x.h : 0), 0)

      console.log(
        `[rdp-e2e] 静态 ${String(idleFrames)} 帧 / 1.5s（${(idleFrames / 1.5).toFixed(2)} fps, ${idleKb.toFixed(1)} KB）`,
      )
      console.log(
        `[rdp-e2e] 负载 ${String(loadFrames)} 帧 / ${(elapsed / 1000).toFixed(2)}s（${((loadFrames * 1000) / elapsed).toFixed(2)} fps, ${loadKb.toFixed(1)} KB, ${((loadKb * 8) / (elapsed / 1000)).toFixed(0)} kbps）`,
      )
      console.log(
        `[rdp-e2e] 位图总面积 ${(decodeMs / 1e6).toFixed(2)} M 像素，平均每帧 ${((decodeMs / Math.max(loadFrames, 1)) / 1000).toFixed(1)} K 像素`,
      )

      expect(c.errors).toEqual([])
      // 换 40 次色，至少应该收到几十帧（首帧/合并会丢一些，取 20 的下限）
      expect(loadFrames).toBeGreaterThan(20)
      expect(loadKb).toBeGreaterThan(50)
    } finally {
      c.client.close()
    }
  }, 60_000)
})

d('虚拟通道（剪贴板 / 动态通道）', () => {
  it('动态通道协商不打死会话，且不虚报能力', async () => {
    const c = await open()
    try {
      // 给服务端一点时间发 DYNVC_CAPS / CREATE
      await sleep(800)
      const ch = c.client.dynamicChannels
      console.log(
        `[rdp-e2e] 动态通道 version=${String(ch.version)} display=${String(ch.display)} clipboard=${String(ch.clipboard)}`,
      )
      // 会话必须还活着 —— 应答错一条 DVC 报文就会把连接打掉
      expect(c.client.currentState).toBe('active')

      // 关键不变式：**能力声明与实际行为必须一致**。
      // 服务端没提供通道时不许假装能剪贴板/改分辨率（界面据此禁用按钮）；
      // 提供了就必须真的能用。这条断言对 shadow 与真 Windows 都成立。
      expect(c.client.setClipboardText('测试')).toBe(ch.clipboard)
      expect(c.client.canResize).toBe(ch.display)
      expect(c.client.requestResize(1024, 768)).toBe(ch.display)

      // 通道不支持也不能影响主画面
      const before = c.client.metrics.frames
      paint('#3a7a3a')
      await sleep(700)
      expect(c.client.metrics.frames).toBeGreaterThan(before)
      expect(c.errors).toEqual([])
    } finally {
      c.client.close()
    }
  }, 40_000)
})
