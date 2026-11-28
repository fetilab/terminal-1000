// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

/**
 * rdp 域：自研 RDP 客户端（协议级，不依赖任何外部可执行文件）。
 *
 * ## 为什么不再拉起 xfreerdp
 * - 安卓端根本没有 `xfreerdp`，external-process 方案在那边是死路；
 * - 外部进程的画面在**它自己的窗口**里，嵌不进标签页；
 * - 自研之后桌面端与安卓端共用同一份实现（安卓只是把 IPC 换成 WS 桥）。
 *
 * ## 分层
 * - `client.ts`：连接/协商/激活/更新分发（socket 壳 + 状态机）
 * - `protocol/*`：字节级协议（MCS / GCC / 能力集 / 位图 / order / 输入 / NTLM / CredSSP）
 * - **本文件**：会话管理 + 事件出口 + IPC 入参校验
 *
 * 事件出口是**可注入的 sink**：生产接到 `ctx.emit`，单测换成记录器，
 * 所以这里不 import logger（那会把 Electron 拖进单测）。
 */

import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { Events, type ConnectionState, type RdpConnection } from '@t1000/shared'
import type { RdpFrameMessage, RdpPointerShape } from '@t1000/shared'
import { AppError, parseInput } from '../../errors'
import type { IpcContext, IpcHandler } from '../../ipc/router'
import { withFreshSecrets } from '../store/fresh-secrets'
import { RdpClient, type RdpClientState } from './client'
import { needsUnicode, scanCodeFor, type KeyInput } from './scancode'

export const RDP_DEFAULT_PORT = 3389
export const RDP_DEFAULT_WIDTH = 1280
export const RDP_DEFAULT_HEIGHT = 800

/** 事件出口（生产 = ctx.emit；测试 = 记录器） */
export interface RdpEventSink {
  state(sessionId: string, state: ConnectionState, message?: string): void
  ready(sessionId: string, info: { width: number; height: number; colorDepth: number }): void
  frame(sessionId: string, frame: RdpFrameMessage): void
  clipboard(sessionId: string, text: string): void
  pointer(sessionId: string, shape: RdpPointerShape): void
  stats(
    sessionId: string,
    stats: { frames: number; fps: number; bytesIn: number; bytesOut: number; kbps: number },
  ): void
  exit(sessionId: string, info: { crashed: boolean; message?: string }): void
}

/** 客户端抽象（单测注入假实现，避免真的连网络） */
export interface RdpClientLike {
  readonly currentState: RdpClientState
  readonly size: { width: number; height: number }
  connect(): Promise<void>
  close(): void
  setEvents(events: Record<string, unknown>): void
  mouseMove(x: number, y: number): void
  mouseButton(button: 'left' | 'right' | 'middle', down: boolean, x: number, y: number): void
  mouseWheel(delta: number, x: number, y: number): void
  keyScancode(code: number, extended?: boolean, released?: boolean): void
  keyUnicode(char: number, released?: boolean): void
  refreshAll(): void
  suppressOutput(suppress: boolean): void
  readonly metrics: { frames: number; fps: number; bytesIn: number; bytesOut: number }
}

export type RdpClientFactory = (options: {
  connection: RdpConnection
  width: number
  height: number
}) => RdpClientLike

interface RdpSession {
  sessionId: string
  connection: RdpConnection
  client: RdpClientLike
  state: ConnectionState
  width: number
  height: number
  colorDepth: number
  closed: boolean
  /** 上一次统计采样的入向字节数（算瞬时带宽） */
  lastBytesIn: number
  lastSampleAt: number
}

export interface RdpManagerOptions {
  sink: RdpEventSink
  createClient?: RdpClientFactory
  /** 统计采样间隔（默认 1000ms） */
  statsIntervalMs?: number
  /** 定时能力（测试注入，避免真实 setInterval 泄漏） */
  timer?: {
    setInterval(fn: () => void, ms: number): unknown
    clearInterval(handle: unknown): void
  }
}

const systemTimer = {
  setInterval: (fn: () => void, ms: number): unknown => setInterval(fn, ms),
  clearInterval: (handle: unknown): void => {
    clearInterval(handle as ReturnType<typeof setInterval>)
  },
}

/** 把客户端状态机映射成界面用的 ConnectionState */
function toUiState(state: RdpClientState): ConnectionState {
  switch (state) {
    case 'idle':
    case 'tcp':
    case 'negotiating':
    case 'tls':
    case 'auth':
    case 'mcs':
    case 'activation':
      return 'connecting'
    case 'active':
      return 'ready'
    case 'closed':
      return 'disconnected'
    case 'failed':
      return 'failed'
    default:
      return 'connecting'
  }
}

export class RdpManager {
  private readonly sessions = new Map<string, RdpSession>()
  private readonly sink: RdpEventSink
  private readonly createClient: RdpClientFactory
  private readonly statsIntervalMs: number
  private readonly timer: NonNullable<RdpManagerOptions['timer']>
  private statsHandle: unknown = null

  constructor(options: RdpManagerOptions) {
    this.sink = options.sink
    this.createClient =
      options.createClient ??
      ((o) => {
        const client = new RdpClient({
          host: o.connection.host,
          port: o.connection.port || RDP_DEFAULT_PORT,
          username: o.connection.username,
          password: o.connection.password ?? '',
          domain: o.connection.domain,
          width: o.width,
          height: o.height,
          colorDepth: 32,
          quality: o.connection.quality ?? 'balanced',
          clipboard: o.connection.clipboardShare !== false,
        })
        return client as unknown as RdpClientLike
      })
    this.statsIntervalMs = options.statsIntervalMs ?? 1000
    this.timer = options.timer ?? systemTimer
  }

  /**
   * 建立一个会话。
   *
   * **等激活完成才返回**：界面能拿到远端真实尺寸（可能与请求的不同，服务端
   * 有自己的策略），画布一上来就是对的，不用先画一张错的再纠正。
   */
  async connect(
    connection: RdpConnection,
  ): Promise<{ sessionId: string; width: number; height: number; colorDepth: number }> {
    const sessionId = randomUUID()
    const width = connection.width ?? RDP_DEFAULT_WIDTH
    const height = connection.height ?? RDP_DEFAULT_HEIGHT
    const client = this.createClient({ connection, width, height })

    const session: RdpSession = {
      sessionId,
      connection,
      client,
      state: 'connecting',
      width,
      height,
      colorDepth: 32,
      closed: false,
      lastBytesIn: 0,
      lastSampleAt: Date.now(),
    }
    this.sessions.set(sessionId, session)
    this.sink.state(sessionId, 'connecting')
    this.ensureStatsTimer()

    let settled: (() => void) | null = null
    let failed: ((e: Error) => void) | null = null

    client.setEvents({
      state: (state: RdpClientState, detail?: string) => {
        if (session.closed) return
        session.state = toUiState(state)
        this.sink.state(sessionId, session.state, detail)
      },
      ready: (info: { width: number; height: number; colorDepth: number }) => {
        session.width = info.width
        session.height = info.height
        session.colorDepth = info.colorDepth
        this.sink.ready(sessionId, info)
        settled?.()
        settled = null
        failed = null
      },
      frame: (commands: RdpFrameMessage['commands']) => {
        if (session.closed || commands.length === 0) return
        this.sink.frame(sessionId, {
          sessionId,
          desktopWidth: session.width,
          desktopHeight: session.height,
          commands,
        })
      },
      pointer: (p: {
        cacheIndex: number
        data?: Buffer
        width?: number
        height?: number
        hotX?: number
        hotY?: number
        bpp?: number
        mask?: Buffer
      }) => {
        if (session.closed) return
        // 客户端给的是 Buffer（零拷贝切片），跨进程要转 base64
        this.sink.pointer(sessionId, {
          cacheIndex: p.cacheIndex,
          ...(p.data ? { data: p.data.toString('base64') } : {}),
          ...(p.mask ? { mask: p.mask.toString('base64') } : {}),
          ...(p.width === undefined ? {} : { width: p.width }),
          ...(p.height === undefined ? {} : { height: p.height }),
          ...(p.hotX === undefined ? {} : { hotX: p.hotX }),
          ...(p.hotY === undefined ? {} : { hotY: p.hotY }),
          ...(p.bpp === undefined ? {} : { bpp: p.bpp }),
        })
      },
      clipboard: (text: string) => {
        if (session.closed) return
        this.sink.clipboard(sessionId, text)
      },
      error: (err: Error) => {
        if (session.closed) return
        session.state = 'failed'
        this.sink.exit(sessionId, { crashed: true, message: err.message })
        failed?.(err)
        settled = null
        failed = null
      },
      close: (reason: string) => {
        if (session.closed) return
        session.closed = true
        session.state = 'disconnected'
        this.sink.state(sessionId, 'disconnected', reason)
        this.sink.exit(sessionId, { crashed: false, message: reason })
        settled = null
        failed = null
      },
    })

    const activated = new Promise<void>((resolve, reject) => {
      settled = resolve
      failed = reject
    })

    try {
      await client.connect()
      await activated
    } catch (err) {
      session.closed = true
      this.sessions.delete(sessionId)
      try {
        client.close()
      } catch {
        /* ignore */
      }
      throw err instanceof AppError ? err : AppError.badRequest(String((err as Error).message ?? err))
    }

    return {
      sessionId,
      width: session.width,
      height: session.height,
      colorDepth: session.colorDepth,
    }
  }

  disconnect(sessionId: string): boolean {
    const session = this.sessions.get(sessionId)
    if (!session) return false
    session.closed = true
    try {
      session.client.close()
    } catch {
      /* ignore */
    }
    this.sessions.delete(sessionId)
    this.sink.state(sessionId, 'disconnected')
    if (this.sessions.size === 0) this.stopStatsTimer()
    return true
  }

  private require(sessionId: string): RdpSession {
    const session = this.sessions.get(sessionId)
    if (!session) throw AppError.badRequest('RDP 会话不存在或已结束')
    if (session.closed) throw AppError.badRequest('RDP 会话已结束')
    return session
  }

  sendPointer(sessionId: string, x: number, y: number): { sent: boolean } {
    const s = this.require(sessionId)
    s.client.mouseMove(x, y)
    return { sent: true }
  }

  sendMouse(
    sessionId: string,
    button: 'left' | 'right' | 'middle',
    down: boolean,
    x: number,
    y: number,
  ): { sent: boolean } {
    const s = this.require(sessionId)
    s.client.mouseButton(button, down, x, y)
    return { sent: true }
  }

  sendWheel(sessionId: string, delta: number, x: number, y: number): { sent: boolean } {
    const s = this.require(sessionId)
    s.client.mouseWheel(delta, x, y)
    return { sent: true }
  }

  /**
   * 键盘事件。
   *
   * 优先走扫描码（物理键位，修饰键/组合键才正确）；扫描码映射不到的可打印
   * 字符走 Unicode 事件（否则中文、emoji、非美式布局的键都打不出来）。
   */
  sendKey(sessionId: string, input: KeyInput): { sent: boolean; mode: 'scancode' | 'unicode' | 'none' } {
    const s = this.require(sessionId)
    const sc = scanCodeFor(input.code)
    if (sc) {
      s.client.keyScancode(sc.code, sc.extended, !input.down)
      return { sent: true, mode: 'scancode' }
    }
    const cp = needsUnicode(input)
    if (cp !== null) {
      s.client.keyUnicode(cp, false)
      return { sent: true, mode: 'unicode' }
    }
    return { sent: false, mode: 'none' }
  }

  /**
   * 请求远端改分辨率。
   *
   * 走 DisplayControl 动态通道（[MS-RDPEDISP]）：下发显示器布局，服务端据此
   * 重排桌面并发起一次反应激活，新的 `desktopWidth/Height` 会在 RDP_READY 里回来。
   * 通道没建立时**如实返回不支持** —— 假装成功会让用户盯着一个没变的桌面。
   */
  sendResize(sessionId: string, width: number, height: number): { supported: boolean; width: number; height: number } {
    const s = this.require(sessionId)
    if (width <= 0 || height <= 0) throw AppError.badRequest('分辨率必须是正数')
    const client = s.client as unknown as { requestResize?: (w: number, h: number) => boolean }
    if (typeof client.requestResize !== 'function' || !client.requestResize(width, height)) {
      return { supported: false, width: s.width, height: s.height }
    }
    // 尺寸要等服务端的反应激活回来，这里先回报"请求已受理"用当前值
    return { supported: true, width: s.width, height: s.height }
  }

  /**
   * 本地剪贴板变化 → 声明给远端。
   *
   * 剪贴板通道是"拉"模型：我们只宣布"我能提供文本"，远端真要数据时会回来请求，
   * 那时才把内容发过去。所以这里 `sent: true` 的含义是"已声明"，不是"已传输"。
   */
  sendClipboard(sessionId: string, text: string): { sent: boolean; length: number } {
    const s = this.require(sessionId)
    const client = s.client as unknown as { setClipboardText?: (t: string) => boolean }
    const ok =
      typeof client.setClipboardText === 'function' ? client.setClipboardText(text) : false
    return { sent: ok, length: text.length }
  }

  refresh(sessionId: string): { sent: boolean } {
    const s = this.require(sessionId)
    s.client.refreshAll()
    return { sent: true }
  }

  suppressOutput(sessionId: string, suppress: boolean): { sent: boolean } {
    const s = this.require(sessionId)
    s.client.suppressOutput(suppress)
    return { sent: true }
  }

  stats(sessionId: string): { frames: number; fps: number; bytesIn: number; bytesOut: number } {
    const s = this.require(sessionId)
    const m = s.client.metrics
    return { frames: m.frames, fps: m.fps, bytesIn: m.bytesIn, bytesOut: m.bytesOut }
  }

  get count(): number {
    return this.sessions.size
  }

  private ensureStatsTimer(): void {
    if (this.statsHandle !== null) return
    this.statsHandle = this.timer.setInterval(() => {
      const now = Date.now()
      for (const session of this.sessions.values()) {
        if (session.closed) continue
        const m = session.client.metrics
        const dt = Math.max(1, now - session.lastSampleAt)
        const kbps = Math.round(((m.bytesIn - session.lastBytesIn) * 1000) / dt / 1024)
        session.lastBytesIn = m.bytesIn
        session.lastSampleAt = now
        this.sink.stats(session.sessionId, {
          frames: m.frames,
          fps: Math.round(m.fps * 100) / 100,
          bytesIn: m.bytesIn,
          bytesOut: m.bytesOut,
          kbps,
        })
      }
    }, this.statsIntervalMs)
  }

  private stopStatsTimer(): void {
    if (this.statsHandle === null) return
    this.timer.clearInterval(this.statsHandle)
    this.statsHandle = null
  }
}

/* ------------------------------------------------------------------ IPC 面 */

let manager: RdpManager | null = null
let managerCtx: IpcContext | null = null

function sinkFor(ctx: IpcContext): RdpEventSink {
  return {
    state: (sessionId, state, message) => {
      ctx.emit(Events.RDP_STATE, { sessionId, state, ...(message === undefined ? {} : { message }) })
    },
    ready: (sessionId, info) => {
      ctx.emit(Events.RDP_READY, { sessionId, ...info })
    },
    frame: (sessionId, frame) => {
      ctx.emit(Events.RDP_FRAME, frame)
    },
    clipboard: (sessionId, text) => {
      ctx.emit(Events.RDP_CLIPBOARD, { sessionId, text })
    },
    pointer: (sessionId, shape) => {
      ctx.emit(Events.RDP_POINTER, { sessionId, shape })
    },
    stats: (sessionId, s) => {
      ctx.emit(Events.RDP_STATS, { sessionId, ...s })
    },
    exit: (sessionId, info) => {
      // 兼容旧字段（RdpView 曾经按 code/signal 区分"用户关窗口"与"崩了"）
      ctx.emit(Events.RDP_EXIT, {
        sessionId,
        code: info.crashed ? 1 : 0,
        signal: null,
        crashed: info.crashed,
      })
    },
  }
}

function getManager(ctx: IpcContext): RdpManager {
  if (!manager || managerCtx !== ctx) {
    manager = new RdpManager({ sink: sinkFor(ctx) })
    managerCtx = ctx
  }
  return manager
}

/** 仅供单测：替换/清理单例 */
export function setRdpManagerForTests(next: RdpManager | null): void {
  manager = next
  if (next === null) managerCtx = null
}

export function shutdownRdp(): void {
  if (!manager) return
  for (const id of [...(manager as unknown as { sessions: Map<string, unknown> }).sessions?.keys?.() ?? []]) {
    manager.disconnect(String(id))
  }
  manager = null
  managerCtx = null
}

const sessionSchema = z.object({ sessionId: z.string().min(1) })
const connectSchema = z.object({ connection: z.record(z.unknown()) })
const pointerSchema = z.object({
  sessionId: z.string().min(1),
  x: z.number().int(),
  y: z.number().int(),
})
const mouseSchema = z.object({
  sessionId: z.string().min(1),
  x: z.number().int(),
  y: z.number().int(),
  button: z.enum(['left', 'right', 'middle']),
  down: z.boolean(),
})
const wheelSchema = z.object({
  sessionId: z.string().min(1),
  x: z.number().int(),
  y: z.number().int(),
  delta: z.number().int(),
})
const keySchema = z.object({
  sessionId: z.string().min(1),
  code: z.string(),
  key: z.string(),
  down: z.boolean(),
  ctrl: z.boolean().optional(),
  alt: z.boolean().optional(),
  shift: z.boolean().optional(),
})
const resizeSchema = z.object({
  sessionId: z.string().min(1),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
})
const suppressSchema = z.object({ sessionId: z.string().min(1), suppress: z.boolean() })

export const rdpHandlers: Record<string, IpcHandler> = {
  connect: async (payload, ctx) => {
    const { connection } = parseInput(connectSchema, payload)
    // 渲染层缓存的可能是锁定态加载的 `__LOCKED__` 掩码，必须按 id 回库取真凭据
    const fresh = withFreshSecrets(connection as unknown as RdpConnection)
    return getManager(ctx).connect({
      ...(fresh as unknown as RdpConnection),
      port: Number((fresh as unknown as RdpConnection).port ?? RDP_DEFAULT_PORT) || RDP_DEFAULT_PORT,
    })
  },

  disconnect: (payload, ctx) => {
    const { sessionId } = parseInput(sessionSchema, payload)
    return { sessionId, disconnected: getManager(ctx).disconnect(sessionId) }
  },

  sendPointer: (payload, ctx) => {
    const { sessionId, x, y } = parseInput(pointerSchema, payload)
    return getManager(ctx).sendPointer(sessionId, x, y)
  },

  sendMouse: (payload, ctx) => {
    const { sessionId, x, y, button, down } = parseInput(mouseSchema, payload)
    return getManager(ctx).sendMouse(sessionId, button, down, x, y)
  },

  sendWheel: (payload, ctx) => {
    const { sessionId, x, y, delta } = parseInput(wheelSchema, payload)
    return getManager(ctx).sendWheel(sessionId, delta, x, y)
  },

  sendKey: (payload, ctx) => {
    const input = parseInput(keySchema, payload)
    const { sessionId, ...rest } = input
    return getManager(ctx).sendKey(sessionId, rest as KeyInput)
  },

  sendResize: (payload, ctx) => {
    const { sessionId, width, height } = parseInput(resizeSchema, payload)
    return getManager(ctx).sendResize(sessionId, width, height)
  },

  sendClipboard: (payload, ctx) => {
    const { sessionId, text } = parseInput(
      z.object({ sessionId: z.string().min(1), text: z.string() }),
      payload,
    )
    return getManager(ctx).sendClipboard(sessionId, text)
  },

  refresh: (payload, ctx) => {
    const { sessionId } = parseInput(sessionSchema, payload)
    return getManager(ctx).refresh(sessionId)
  },

  suppressOutput: (payload, ctx) => {
    const { sessionId, suppress } = parseInput(suppressSchema, payload)
    return getManager(ctx).suppressOutput(sessionId, suppress)
  },

  stats: (payload, ctx) => {
    const { sessionId } = parseInput(sessionSchema, payload)
    return getManager(ctx).stats(sessionId)
  },
}
