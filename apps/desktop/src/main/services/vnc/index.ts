// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

/**
 * vnc 域：RFB 3.8 客户端接入（Actions.vnc: connect / disconnect / sendPointer / sendKey）。
 *
 * 分层（与 `services/telnet` 同一套路）：
 * - 协议/编解码全在 `rfb.ts`（纯逻辑，无 socket，可单测）
 * - 本文件只做「socket 壳 + 会话管理 + 事件转换」
 *
 * 事件出口是**可注入的 sink**：生产环境接到 ctx.emit，单测直接换成一个记录器，
 * 因此这里不 import logger（那会把 Electron 拖进单测）。
 *
 * 连接选项的实际用法（对应 `VncConnection`）：
 * - `viewOnly`：本端不发任何键鼠（sendPointer/sendKey 直接返回 ignored）
 * - `shared`：作为 ClientInit 的 shared 标志；false 时请求独占会话
 * - `qualityLevel` / `compressionLevel`：映射到 TigerVNC QualityLevel(-32+档位) / CompressLevel(-256+档位) 伪编码
 * - `scaleViewport` / `clipViewport`：**渲染层行为**（后端不做缩放/裁剪），
 *   这里只把它们原样回给 UI，避免"后端假装支持其实没做"
 */

import { randomUUID } from 'node:crypto'
import { connect } from 'node:net'
import { z } from 'zod'
import { Events, type ConnectionState, type VncConnection } from '@t1000/shared'
import { AppError, parseInput } from '../../errors'
import type { IpcContext, IpcHandler } from '../../ipc/router'
import { RfbProtocol, type RfbEvent } from './rfb'
import { withFreshSecrets } from '../store/fresh-secrets'

/** RFB 一帧里的一个矩形（桌面 Electron 走 Uint8Array，Android/Node 走 base64） */
export interface VncFrameRect {
  x: number
  y: number
  width: number
  height: number
  /** 32bpp RGBA 像素：Electron 下为 Uint8Array，Node/Android 下为 base64；CopyRect 时缺省 */
  pixels?: string | Uint8Array
  /** Electron 编码转发：矩形编码（Raw/Hextile） */
  encoding?: number
  /** Electron 编码转发：线缆矩形数据（未解码） */
  data?: Uint8Array
  /** CopyRect：源左上角（渲染层在自己画布上搬） */
  copyFrom?: { x: number; y: number }
}

/**
 * Electron 的 IPC 是结构化克隆，可以直接传 Uint8Array，省掉每帧 4MB RGBA 的
 * base64 编码（主进程）+ base64 解码（渲染层）。Android node-host 的桥是 JSON，
 * 所以仅在 Electron 主进程启用二进制；单测/Android 继续走 base64。
 */
const USE_BINARY_FRAME_IPC = typeof process.versions.electron === 'string'

export interface VncFrame {
  framebufferWidth: number
  framebufferHeight: number
  rects: VncFrameRect[]
}

export interface VncCursorShape {
  width: number
  height: number
  hotspotX: number
  hotspotY: number
  /** RGBA 像素（透明像素 alpha=0） */
  rgba: Uint8Array
}

export interface VncCursorUpdate {
  shape?: VncCursorShape | null
  x?: number
  y?: number
}

/** 事件出口（生产 = ctx.emit；测试 = 记录器） */
export interface VncEventSink {
  state(sessionId: string, state: ConnectionState, message?: string): void
  frame(sessionId: string, frame: VncFrame): void
  clipboard(sessionId: string, text: string): void
  bell(sessionId: string): void
  cursor(sessionId: string, cursor: VncCursorUpdate): void
  error(sessionId: string, message: string): void
}

/** 用到的 socket 能力（`node:net` 的 Socket 结构上满足；测试可用假对象） */
export interface RfbSocket {
  write(data: Buffer): boolean
  end(): void
  destroy(): void
  on(event: 'connect', listener: () => void): unknown
  on(event: 'data', listener: (chunk: Buffer) => void): unknown
  on(event: 'error', listener: (err: Error) => void): unknown
  on(event: 'close', listener: () => void): unknown
}

export type VncSocketFactory = (options: { host: string; port: number }) => RfbSocket

/** 定时能力（注入以便单测精确控制握手超时） */
export interface VncTimer {
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

export const systemVncTimer: VncTimer = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
}

/** 握手（版本 → 安全类型 → ServerInit）超时 */
export const VNC_HANDSHAKE_TIMEOUT_MS = 15_000

/** 允许请求的桌面分辨率范围（与 RDP 的 200..8192 类似的边界；VNC 侧取 320..8192） */
export const VNC_DESKTOP_SIZE_MIN = 320
export const VNC_DESKTOP_SIZE_MAX = 8192

export interface VncManagerOptions {
  sink: VncEventSink
  createSocket?: VncSocketFactory
  timer?: VncTimer
  handshakeTimeoutMs?: number
}

interface VncSession {
  sessionId: string
  connection: VncConnection
  socket: RfbSocket
  protocol: RfbProtocol
  state: ConnectionState
  closed: boolean
  handshakeTimer: unknown
  refreshPending?: boolean
  lastError?: string
}

export class VncManager {
  private readonly sessions = new Map<string, VncSession>()
  private readonly sink: VncEventSink
  private readonly createSocket: VncSocketFactory
  private readonly timer: VncTimer
  private readonly handshakeTimeoutMs: number
  /** 已失败/结束的会话错误留痕，供渲染层挂载后 refresh 补查（初始事件可能早于订阅） */
  private readonly failures = new Map<string, string>()

  constructor(options: VncManagerOptions) {
    this.sink = options.sink
    this.createSocket =
      options.createSocket ?? (({ host, port }) => connect({ host, port }) as unknown as RfbSocket)
    this.timer = options.timer ?? systemVncTimer
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? VNC_HANDSHAKE_TIMEOUT_MS
  }

  list(): Array<{ sessionId: string; state: ConnectionState; host: string; port: number }> {
    return [...this.sessions.values()].map((s) => ({
      sessionId: s.sessionId,
      state: s.state,
      host: s.connection.host,
      port: s.connection.port,
    }))
  }

  /** 建立连接并开始 RFB 握手；立即返回 sessionId（画面/尺寸随后由事件推送） */
  connect(connection: VncConnection): { sessionId: string; viewOnly: boolean } {
    const sessionId = randomUUID()
    const protocol = new RfbProtocol({
      authType: connection.authType === 'vnc-password' ? 'vnc-password' : 'none',
      ...(connection.password === undefined ? {} : { password: connection.password }),
      shared: connection.shared !== false,
      ...(connection.qualityLevel === undefined ? {} : { qualityLevel: connection.qualityLevel }),
      ...(connection.compressionLevel === undefined
        ? {}
        : { compressionLevel: connection.compressionLevel }),
      forwardEncoded: USE_BINARY_FRAME_IPC,
    })

    const socket = this.createSocket({ host: connection.host, port: connection.port })
    const session: VncSession = {
      sessionId,
      connection,
      socket,
      protocol,
      state: 'connecting',
      closed: false,
      handshakeTimer: null,
    }
    this.sessions.set(sessionId, session)
    this.setState(session, 'connecting')

    // 握手超时：服务端不吐字节时不要让会话永远停在 connecting
    session.handshakeTimer = this.timer.setTimeout(() => {
      if (session.state === 'ready' || session.closed) return
      this.fail(session, `RFB 握手超时（${this.handshakeTimeoutMs}ms）`)
    }, this.handshakeTimeoutMs)

    socket.on('connect', () => {
      // RFB 由服务端先发版本串，这里不需要主动写
      this.setState(session, 'connecting')
    })
    socket.on('data', (chunk) => this.onData(session, chunk))
    socket.on('error', (err) => this.fail(session, err.message))
    socket.on('close', () => this.onClose(session))
    return { sessionId, viewOnly: connection.viewOnly === true }
  }

  disconnect(sessionId: string): boolean {
    const session = this.require(sessionId)
    this.cleanup(session)
    this.setState(session, 'disconnected')
    return true
  }

  /** 鼠标事件；viewOnly 时忽略 */
  sendPointer(
    sessionId: string,
    buttonMask: number,
    x: number,
    y: number,
  ): { sent: boolean; ignored?: string } {
    const session = this.require(sessionId)
    if (session.connection.viewOnly === true) return { sent: false, ignored: 'viewOnly' }
    if (session.state !== 'ready') return { sent: false, ignored: `会话未就绪（${session.state}）` }
    session.protocol.sendPointer(buttonMask, x, y)
    this.flush(session)
    return { sent: true }
  }

  /** 键盘事件；viewOnly 时忽略 */
  sendKey(
    sessionId: string,
    down: boolean,
    keysym: number,
  ): { sent: boolean; ignored?: string } {
    const session = this.require(sessionId)
    if (session.connection.viewOnly === true) return { sent: false, ignored: 'viewOnly' }
    if (session.state !== 'ready') return { sent: false, ignored: `会话未就绪（${session.state}）` }
    session.protocol.sendKey(down, keysym)
    this.flush(session)
    return { sent: true }
  }

  /**
   * 鼠标滚轮：RFB 约定 button4(bit3=8) = 上滚，button5(bit4=16) = 下滚。
   * 服务端按「按下 + 释放」的瞬时掩码识别一次滚轮，必须连发两条 PointerEvent。
   */
  sendWheel(
    sessionId: string,
    x: number,
    y: number,
    delta: number,
    buttonMask = 0,
  ): { sent: boolean; ignored?: string } {
    const session = this.require(sessionId)
    if (session.connection.viewOnly === true) return { sent: false, ignored: 'viewOnly' }
    if (session.state !== 'ready') return { sent: false, ignored: `会话未就绪（${session.state}）` }
    if (delta === 0) return { sent: false, ignored: 'delta=0' }
    const wheelBit = delta > 0 ? 8 : 16
    const base = buttonMask & 0xff
    session.protocol.sendPointer((base | wheelBit) & 0xff, x, y)
    session.protocol.sendPointer(base, x, y)
    this.flush(session)
    return { sent: true }
  }

  /**
   * 把本地剪贴板发给远端。
   *
   * viewOnly 只限制键鼠输入，但剪贴板也是输入通道，同样不发；
   * clipboardShare === false 表示用户关闭了该连接的剪贴板共享。
   */
  sendClipboard(sessionId: string, text: string): { sent: boolean; ignored?: string } {
    const session = this.require(sessionId)
    if (session.connection.viewOnly === true) return { sent: false, ignored: 'viewOnly' }
    if (session.connection.clipboardShare === false) {
      return { sent: false, ignored: 'clipboardShare-disabled' }
    }
    if (session.state !== 'ready') {
      return { sent: false, ignored: `会话未就绪（${session.state}）` }
    }
    session.protocol.sendClientCutText(text)
    this.flush(session)
    return { sent: true }
  }

  /**
   * 渲染层挂载后补查会话状态并强制一次整屏刷新。
   *
   * VNC 握手/首帧可能早于 VncViewer 订阅到达：状态事件和静态桌面首帧丢失后，
   * 界面会卡在“连接中/0 帧”。这里在未就绪时登记 refreshPending，ServerInit 后
   * 再请求一次非增量 FramebufferUpdate；已就绪则立即请求整屏刷新。
   */
  refresh(sessionId: string): { state: ConnectionState; error?: string } {
    const session = this.sessions.get(sessionId)
    if (!session) {
      return { state: 'failed', error: this.failures.get(sessionId) ?? 'VNC 会话不存在或已断开' }
    }
    if (session.state === 'ready') {
      session.protocol.requestFramebufferUpdate({ incremental: false })
      this.flush(session)
      return { state: session.state }
    }
    if (session.state === 'failed' || session.state === 'disconnected') {
      return {
        state: session.state,
        ...(session.lastError === undefined ? {} : { error: session.lastError }),
      }
    }
    session.refreshPending = true
    return { state: session.state }
  }

  /**
   * 请求远端改变桌面分辨率（ExtendedDesktopSize + SetDesktopSize）。
   *
   * 只有同时满足「非 viewOnly」「会话 ready」「已观测到服务端支持 EDS」才发 251 消息；
   * 任何一项不满足都如实返回 supported:false 且 width/height 保持当前画面尺寸，
   * 不假装成功（否则用户会盯着一个没变的桌面）。
   * 服务端接受后尺寸变化是异步的，随后会以 EDS 伪矩形 + 下一帧的新尺寸回来。
   */
  sendResize(
    sessionId: string,
    width: number,
    height: number,
  ): { supported: boolean; width: number; height: number } {
    const session = this.require(sessionId)
    if (
      !Number.isInteger(width) ||
      !Number.isInteger(height) ||
      width < VNC_DESKTOP_SIZE_MIN ||
      width > VNC_DESKTOP_SIZE_MAX ||
      height < VNC_DESKTOP_SIZE_MIN ||
      height > VNC_DESKTOP_SIZE_MAX
    ) {
      throw AppError.badRequest(
        `分辨率必须在 ${VNC_DESKTOP_SIZE_MIN}..${VNC_DESKTOP_SIZE_MAX} 之间: ${width}x${height}`,
      )
    }
    const screen = session.protocol.screenInfo
    const currentWidth = screen?.width ?? 0
    const currentHeight = screen?.height ?? 0
    if (session.connection.viewOnly === true) {
      return { supported: false, width: currentWidth, height: currentHeight }
    }
    if (session.state !== 'ready') {
      return { supported: false, width: currentWidth, height: currentHeight }
    }
    if (!session.protocol.supportsExtendedDesktopSize) {
      return { supported: false, width: currentWidth, height: currentHeight }
    }
    if (!session.protocol.requestDesktopSize(width, height)) {
      return { supported: false, width: currentWidth, height: currentHeight }
    }
    this.flush(session)
    return { supported: true, width, height }
  }

  shutdown(): void {
    for (const session of this.sessions.values()) {
      this.cleanup(session)
      session.state = 'disconnected'
    }
    this.sessions.clear()
  }

  // -------------------------------------------------------------- 内部

  private require(sessionId: string): VncSession {
    const session = this.sessions.get(sessionId)
    if (!session) throw AppError.notFound(`VNC 会话不存在或已断开: ${sessionId}`)
    return session
  }

  private setState(session: VncSession, state: ConnectionState, message?: string): void {
    session.state = state
    if (message === undefined) this.sink.state(session.sessionId, state)
    else this.sink.state(session.sessionId, state, message)
  }

  private onData(session: VncSession, chunk: Buffer): void {
    if (session.closed) return
    let events: RfbEvent[]
    try {
      events = session.protocol.feed(chunk)
    } catch (err) {
      this.fail(session, err instanceof Error ? err.message : String(err))
      return
    }
    for (const event of events) this.dispatch(session, event)
    this.flush(session)
  }

  private dispatch(session: VncSession, event: RfbEvent): void {
    switch (event.type) {
      case 'version':
        break
      case 'security':
        // 进入认证阶段（VNC Auth 会有 challenge 往返）
        this.setState(session, 'authenticating')
        break
      case 'securityResult':
        if (!event.ok) {
          this.fail(
            session,
            `VNC 认证失败${event.reason === undefined ? '' : `：${event.reason}`}`,
          )
        }
        break
      case 'serverInit':
        this.clearHandshakeTimer(session)
        this.setState(session, 'ready')
        if (session.refreshPending === true) {
          session.refreshPending = false
          // ServerInit 的初始全屏请求可能早于渲染层订阅；补发一次，保证界面拿到整屏
          session.protocol.requestFramebufferUpdate({ incremental: false })
        }
        break
      case 'desktopSize':
        // 尺寸变化随下一帧的 VNC_FRAME 一起给 UI（framebufferWidth/Height）
        break
      case 'frame':
        this.sink.frame(session.sessionId, {
          framebufferWidth: event.framebufferWidth,
          framebufferHeight: event.framebufferHeight,
          rects: event.rects.map((rect) => {
            if (rect.data !== undefined) {
              return {
                x: rect.x,
                y: rect.y,
                width: rect.width,
                height: rect.height,
                encoding: rect.encoding,
                data: new Uint8Array(rect.data),
              }
            }
            if (rect.pixels === undefined) {
              return {
                x: rect.x,
                y: rect.y,
                width: rect.width,
                height: rect.height,
                ...(rect.copyFrom === undefined ? {} : { copyFrom: rect.copyFrom }),
              }
            }
            return {
              x: rect.x,
              y: rect.y,
              width: rect.width,
              height: rect.height,
              ...(rect.encoding === undefined ? {} : { encoding: rect.encoding }),
              pixels: USE_BINARY_FRAME_IPC
                ? new Uint8Array(rect.pixels)
                : rect.pixels.toString('base64'),
            }
          }),
        })
        break
      case 'bell':
        this.sink.bell(session.sessionId)
        break
      case 'clipboard':
        if (session.connection.clipboardShare === false) break
        this.sink.clipboard(session.sessionId, event.text)
        break
      case 'cursor':
        this.sink.cursor(session.sessionId, {
          shape:
            event.shape === null
              ? null
              : {
                  width: event.shape.width,
                  height: event.shape.height,
                  hotspotX: event.shape.hotspotX,
                  hotspotY: event.shape.hotspotY,
                  rgba: new Uint8Array(event.shape.rgba),
                },
        })
        break
      case 'cursorPos':
        this.sink.cursor(session.sessionId, { x: event.x, y: event.y })
        break
      case 'error':
        this.fail(session, event.message)
        break
    }
  }

  private flush(session: VncSession): void {
    const out = session.protocol.drainOutbox()
    if (out.length === 0 || session.closed) return
    try {
      session.socket.write(out)
    } catch (err) {
      this.fail(session, err instanceof Error ? err.message : String(err))
    }
  }

  private fail(session: VncSession, message: string): void {
    if (session.closed) return
    session.lastError = message
    this.failures.set(session.sessionId, message)
    this.sink.error(session.sessionId, message)
    this.cleanup(session)
    this.setState(session, 'failed', message)
  }

  private onClose(session: VncSession): void {
    if (session.closed) return
    this.clearHandshakeTimer(session)
    session.closed = true
    if (session.state !== 'failed') this.setState(session, 'disconnected')
    this.sessions.delete(session.sessionId)
  }

  private cleanup(session: VncSession): void {
    this.clearHandshakeTimer(session)
    if (session.closed) return
    session.closed = true
    try {
      session.socket.end()
      session.socket.destroy()
    } catch {
      /* 关闭期错误忽略 */
    }
    this.sessions.delete(session.sessionId)
  }

  private clearHandshakeTimer(session: VncSession): void {
    if (session.handshakeTimer === null) return
    this.timer.clearTimeout(session.handshakeTimer)
    session.handshakeTimer = null
  }
}

// ---------------------------------------------------------------------------
// IPC 接入
// ---------------------------------------------------------------------------

const vncConnectionSchema = z
  .object({
    kind: z.literal('vnc'),
    id: z.string().min(1),
    name: z.string(),
    host: z.string().min(1),
    port: z.number().int().min(1).max(65535),
    authType: z.enum(['vnc-password', 'none']).optional(),
    password: z.string().optional(),
    viewOnly: z.boolean().optional(),
    shared: z.boolean().optional(),
    clipboardShare: z.boolean().optional(),
    scaleViewport: z.boolean().optional(),
    clipViewport: z.boolean().optional(),
    qualityLevel: z.number().int().min(0).max(9).optional(),
    compressionLevel: z.number().int().min(0).max(9).optional(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .passthrough()

const connectSchema = z.object({ connection: vncConnectionSchema })
const sessionSchema = z.object({ sessionId: z.string().min(1) })
const pointerSchema = z.object({
  sessionId: z.string().min(1),
  buttonMask: z.number().int().min(0).max(255),
  x: z.number().int(),
  y: z.number().int(),
})
const keySchema = z.object({
  sessionId: z.string().min(1),
  down: z.boolean(),
  /** X11 keysym */
  keysym: z.number().int().min(0),
})

const wheelSchema = z.object({
  sessionId: z.string().min(1),
  x: z.number().int(),
  y: z.number().int(),
  delta: z.number().int().min(-10).max(10),
  buttonMask: z.number().int().min(0).max(255).optional(),
})

const clipboardSchema = z.object({
  sessionId: z.string().min(1),
  /** 文本上限与 clipboard 域一致，防止一个超大字符串把 IPC 打爆 */
  text: z.string().max(8 * 1024 * 1024),
})

const resizeSchema = z.object({
  sessionId: z.string().min(1),
  width: z.number().int().min(VNC_DESKTOP_SIZE_MIN).max(VNC_DESKTOP_SIZE_MAX),
  height: z.number().int().min(VNC_DESKTOP_SIZE_MIN).max(VNC_DESKTOP_SIZE_MAX),
})

/**
 * 生产事件出口：接到 ctx.emit。
 *
 * 每个事件直接调用（不做泛型转发），这样 payload 与 `EventPayloads` 的校验
 * 由编译器逐条盯着；契约改字段时这里会立刻报错。
 */
function sinkFromContext(getCtx: () => IpcContext | null): VncEventSink {
  return {
    state: (sessionId, state, message) => {
      const ctx = getCtx()
      if (!ctx) return
      ctx.emit(
        Events.VNC_STATE,
        message === undefined ? { sessionId, state } : { sessionId, state, message },
      )
    },
    frame: (sessionId, frame) => {
      getCtx()?.emit(Events.VNC_FRAME, { sessionId, ...frame })
    },
    clipboard: (sessionId, text) => {
      getCtx()?.emit(Events.VNC_CLIPBOARD, { sessionId, text })
    },
    bell: (sessionId) => {
      getCtx()?.emit(Events.VNC_BELL, { sessionId })
    },
    cursor: (sessionId, cursor) => {
      const ctx = getCtx()
      if (!ctx) return
      ctx.emit(Events.VNC_CURSOR, {
        sessionId,
        ...(cursor.shape !== undefined ? { shape: cursor.shape } : {}),
        ...(cursor.x !== undefined ? { x: cursor.x } : {}),
        ...(cursor.y !== undefined ? { y: cursor.y } : {}),
      })
    },
    error: (sessionId, message) => {
      getCtx()?.emit(Events.VNC_ERROR, { sessionId, message })
    },
  }
}

let manager: VncManager | null = null
let activeCtx: IpcContext | null = null

/** 应用退出时关闭全部 VNC 会话 */
export function shutdownVnc(): void {
  manager?.shutdown()
  manager = null
}

/** 供测试注入（替换单例） */
export function setVncManagerForTests(next: VncManager | null): void {
  manager = next
}

function getManager(ctx: IpcContext): VncManager {
  activeCtx = ctx
  manager ??= new VncManager({ sink: sinkFromContext(() => activeCtx) })
  return manager
}

export const vncHandlers: Record<string, IpcHandler> = {
  connect: (payload, ctx) => {
    const { connection } = parseInput(connectSchema, payload)
    // 凭据保鲜：重启后库未解锁时加载的连接对象带着 `__LOCKED__` 掩码缓存；
    // 解锁后首次连接必须按 id 回库取权威明文，不能把掩码当 VNC 密码发出去。
    const fresh = withFreshSecrets(connection as unknown as VncConnection)
    const result = getManager(ctx).connect(fresh)
    // scaleViewport / clipViewport 是渲染层行为，这里原样回给 UI
    return {
      ...result,
      scaleViewport: fresh.scaleViewport === true,
      clipViewport: fresh.clipViewport === true,
    }
  },

  disconnect: (payload, ctx) => {
    const { sessionId } = parseInput(sessionSchema, payload)
    return { sessionId, disconnected: getManager(ctx).disconnect(sessionId) }
  },

  sendPointer: (payload, ctx) => {
    const { sessionId, buttonMask, x, y } = parseInput(pointerSchema, payload)
    return getManager(ctx).sendPointer(sessionId, buttonMask, x, y)
  },

  sendKey: (payload, ctx) => {
    const { sessionId, down, keysym } = parseInput(keySchema, payload)
    return getManager(ctx).sendKey(sessionId, down, keysym)
  },

  sendWheel: (payload, ctx) => {
    const { sessionId, x, y, delta, buttonMask } = parseInput(wheelSchema, payload)
    return getManager(ctx).sendWheel(sessionId, x, y, delta, buttonMask ?? 0)
  },

  sendClipboard: (payload, ctx) => {
    const { sessionId, text } = parseInput(clipboardSchema, payload)
    return getManager(ctx).sendClipboard(sessionId, text)
  },

  sendResize: (payload, ctx) => {
    const { sessionId, width, height } = parseInput(resizeSchema, payload)
    return getManager(ctx).sendResize(sessionId, width, height)
  },

  refresh: (payload, ctx) => {
    const { sessionId } = parseInput(sessionSchema, payload)
    return getManager(ctx).refresh(sessionId)
  },
}
