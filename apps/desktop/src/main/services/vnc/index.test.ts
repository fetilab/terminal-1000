// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

/**
 * VNC 会话管理单测：用**假 socket** 驱动完整 RFB 握手与帧更新，不连任何真实服务端。
 *
 * 这里验证的是「socket 壳 + 事件转换」这一层：状态流转、事件载荷形状、
 * viewOnly 门控、握手超时、断开清理 —— 协议细节在 rfb.test.ts。
 */

import { describe, expect, it, vi } from 'vitest'
import type { ConnectionState, VncConnection } from '@t1000/shared'
import { AppError } from '../../errors'
import type { IpcContext } from '../../ipc/router'
import {
  VncManager,
  setVncManagerForTests,
  vncHandlers,
  type RfbSocket,
  type VncEventSink,
  type VncFrame,
  type VncCursorUpdate,
  type VncTimer,
} from './index'
import { PREFERRED_PIXEL_FORMAT, encodePixelFormat, vncEncryptChallenge } from './rfb'

// ---------------------------------------------------------------------------
// 假 socket
// ---------------------------------------------------------------------------

class FakeSocket {
  readonly written: Buffer[] = []
  ended = false
  destroyed = false
  private readonly listeners = new Map<string, Array<(arg?: never) => void>>()

  write(data: Buffer): boolean {
    this.written.push(Buffer.from(data))
    return true
  }

  end(): void {
    this.ended = true
  }

  destroy(): void {
    this.destroyed = true
    this.emit('close')
  }

  on(event: string, listener: (arg?: never) => void): this {
    const list = this.listeners.get(event) ?? []
    list.push(listener)
    this.listeners.set(event, list)
    return this
  }

  emit(event: 'connect' | 'data' | 'error' | 'close', arg?: unknown): void {
    for (const listener of this.listeners.get(event) ?? []) {
      ;(listener as unknown as (value?: unknown) => void)(arg)
    }
  }

  /** 本次写入的全部字节拼起来（便于断言握手报文） */
  allWritten(): Buffer {
    return Buffer.concat(this.written)
  }
}

/** 手动定时器：用于精确触发握手超时 */
class FakeTimer implements VncTimer {
  private seq = 0
  private readonly callbacks = new Map<number, () => void>()

  setTimeout(fn: () => void, _ms: number): unknown {
    const id = ++this.seq
    this.callbacks.set(id, fn)
    return id
  }

  clearTimeout(handle: unknown): void {
    if (typeof handle === 'number') this.callbacks.delete(handle)
  }

  get pending(): number {
    return this.callbacks.size
  }

  fire(): void {
    const fns = [...this.callbacks.values()]
    this.callbacks.clear()
    for (const fn of fns) fn()
  }
}

interface Recorder extends VncEventSink {
  states: Array<{ sessionId: string; state: ConnectionState; message?: string }>
  frames: Array<{ sessionId: string; frame: VncFrame }>
  clips: Array<{ sessionId: string; text: string }>
  bells: string[]
  cursors: Array<{ sessionId: string; cursor: VncCursorUpdate }>
  errors: Array<{ sessionId: string; message: string }>
}

function recorder(): Recorder {
  const states: Recorder['states'] = []
  const frames: Recorder['frames'] = []
  const clips: Recorder['clips'] = []
  const bells: string[] = []
  const cursors: Recorder['cursors'] = []
  const errors: Recorder['errors'] = []
  return {
    states,
    frames,
    clips,
    bells,
    cursors,
    errors,
    state: (sessionId, state, message) =>
      states.push(message === undefined ? { sessionId, state } : { sessionId, state, message }),
    frame: (sessionId, frame) => frames.push({ sessionId, frame }),
    clipboard: (sessionId, text) => clips.push({ sessionId, text }),
    bell: (sessionId) => bells.push(sessionId),
    cursor: (sessionId, cursor) => cursors.push({ sessionId, cursor }),
    error: (sessionId, message) => errors.push({ sessionId, message }),
  }
}

function setup(
  options: {
    authType?: 'none' | 'vnc-password'
    password?: string
    viewOnly?: boolean
    clipboardShare?: boolean
  } = {},
) {
  const sink = recorder()
  const timer = new FakeTimer()
  const sockets: FakeSocket[] = []
  const manager = new VncManager({
    sink,
    timer,
    createSocket: () => {
      const socket = new FakeSocket()
      sockets.push(socket)
      return socket as unknown as RfbSocket
    },
  })
  const connection: VncConnection = {
    kind: 'vnc',
    id: 'v1',
    name: 'test',
    host: '127.0.0.1',
    port: 5900,
    authType: options.authType ?? 'none',
    ...(options.password === undefined ? {} : { password: options.password }),
    ...(options.viewOnly === undefined ? {} : { viewOnly: options.viewOnly }),
    ...(options.clipboardShare === undefined ? {} : { clipboardShare: options.clipboardShare }),
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  }
  return { manager, sink, timer, sockets, connection }
}

// ---------------------------------------------------------------------------
// 样本字节流
// ---------------------------------------------------------------------------

const serverVersion = (): Buffer => Buffer.from('RFB 003.008\n', 'latin1')

function serverInit(width: number, height: number, name = 'desk'): Buffer {
  const nameBuf = Buffer.from(name, 'utf8')
  const buf = Buffer.alloc(24 + nameBuf.length)
  buf.writeUInt16BE(width, 0)
  buf.writeUInt16BE(height, 2)
  encodePixelFormat(PREFERRED_PIXEL_FORMAT).copy(buf, 4)
  buf.writeUInt32BE(nameBuf.length, 20)
  nameBuf.copy(buf, 24)
  return buf
}

function securityResultOk(): Buffer {
  return Buffer.from([0, 0, 0, 0])
}

/** 32bpp BGRA 小端像素 */
const bgra = (r: number, g: number, b: number): Buffer => Buffer.from([b, g, r, 0])

function rawFrame(x: number, y: number, w: number, h: number, pixels: Buffer): Buffer {
  const header = Buffer.alloc(4 + 12)
  header.writeUInt8(0, 0)
  header.writeUInt16BE(1, 2)
  header.writeUInt16BE(x, 4)
  header.writeUInt16BE(y, 6)
  header.writeUInt16BE(w, 8)
  header.writeUInt16BE(h, 10)
  header.writeInt32BE(0, 12) // Raw
  return Buffer.concat([header, pixels])
}

interface TestScreen {
  id: number
  x: number
  y: number
  width: number
  height: number
  flags: number
}

/** 服务端 FramebufferUpdate，含一个 ExtendedDesktopSize(-308) 伪矩形 */
function edsUpdate(
  reason: number,
  result: number,
  width: number,
  height: number,
  screens: TestScreen[],
): Buffer {
  const buf = Buffer.alloc(20 + screens.length * 16)
  buf.writeUInt8(0, 0) // FramebufferUpdate
  buf.writeUInt16BE(1, 2) // 1 rect
  buf.writeUInt16BE(reason, 4)
  buf.writeUInt16BE(result, 6)
  buf.writeUInt16BE(width, 8)
  buf.writeUInt16BE(height, 10)
  buf.writeInt32BE(-308, 12)
  buf.writeUInt8(screens.length, 16)
  // 17..19 是规范里的 3 字节 padding
  for (let i = 0; i < screens.length; i += 1) {
    const s = screens[i]!
    const off = 20 + i * 16
    buf.writeUInt32BE(s.id, off)
    buf.writeUInt16BE(s.x, off + 4)
    buf.writeUInt16BE(s.y, off + 6)
    buf.writeUInt16BE(s.width, off + 8)
    buf.writeUInt16BE(s.height, off + 10)
    buf.writeUInt32BE(s.flags, off + 12)
  }
  return buf
}

/** 走完「None 认证」握手 */
function driveHandshake(socket: FakeSocket): void {
  socket.emit('data', serverVersion())
  socket.emit('data', Buffer.from([1, 1])) // 1 个安全类型：None
  socket.emit('data', securityResultOk())
  socket.emit('data', serverInit(640, 480, 'my-desktop'))
}

// ---------------------------------------------------------------------------
// 状态与握手
// ---------------------------------------------------------------------------

describe('VncManager：连接与状态流转', () => {
  it('connect 返回 sessionId，并依次上报 connecting → authenticating → ready', () => {
    const { manager, sink, sockets, connection } = setup()
    const { sessionId } = manager.connect(connection)
    expect(sessionId).toMatch(/[0-9a-f-]{36}/)

    driveHandshake(sockets[0] as FakeSocket)
    expect(sink.states.map((s) => s.state)).toEqual(['connecting', 'authenticating', 'ready'])
    expect(manager.list()[0]).toMatchObject({ sessionId, state: 'ready', host: '127.0.0.1', port: 5900 })
  })

  it('握手期间写出的报文包含版本、ClientInit、SetEncodings 与首次帧请求', () => {
    const { manager, sockets, connection } = setup()
    manager.connect(connection)
    driveHandshake(sockets[0] as FakeSocket)

    const written = (sockets[0] as FakeSocket).allWritten()
    expect(written.subarray(0, 12).toString('latin1')).toBe('RFB 003.008\n')
    expect(written.includes(Buffer.from([1]))).toBe(true) // ClientInit(shared=1)
    // SetEncodings 报文类型 2
    expect(written.some((byte) => byte === 2)).toBe(true)
  })

  it('VNC 口令认证：写出 16 字节 DES 应答', () => {
    const { manager, sockets, connection } = setup({ authType: 'vnc-password', password: 's3cret' })
    manager.connect(connection)
    const socket = sockets[0] as FakeSocket

    socket.emit('data', serverVersion())
    socket.emit('data', Buffer.from([1, 2])) // 只提供 VNC Auth
    const challenge = Buffer.from('0123456789abcdef', 'latin1')
    socket.emit('data', challenge)

    const written = socket.allWritten()
    const expected = vncEncryptChallenge('s3cret', challenge)
    expect(written.subarray(written.length - 16)).toEqual(expected)
  })

  it('握手超时 → VNC_ERROR + failed（不会永远停在 connecting）', () => {
    const { manager, sink, timer, connection } = setup()
    manager.connect(connection)
    expect(timer.pending).toBe(1)

    timer.fire()
    expect(sink.errors[0]?.message).toContain('握手超时')
    expect(sink.states.map((s) => s.state)).toContain('failed')
  })

  it('socket 报错 → VNC_ERROR + failed', () => {
    const { manager, sink, sockets, connection } = setup()
    manager.connect(connection)
    ;(sockets[0] as FakeSocket).emit('error', new Error('ECONNREFUSED'))

    expect(sink.errors[0]?.message).toBe('ECONNREFUSED')
    expect(sink.states.at(-1)).toMatchObject({ state: 'failed' })
  })

  it('服务端主动关闭 → disconnected', () => {
    const { manager, sink, sockets, connection } = setup()
    manager.connect(connection)
    driveHandshake(sockets[0] as FakeSocket)
    ;(sockets[0] as FakeSocket).emit('close')

    expect(sink.states.at(-1)?.state).toBe('disconnected')
    expect(manager.list()).toHaveLength(0)
  })

  it('disconnect 会销毁 socket 并移除会话', () => {
    const { manager, sink, sockets, connection } = setup()
    const { sessionId } = manager.connect(connection)
    driveHandshake(sockets[0] as FakeSocket)

    expect(manager.disconnect(sessionId)).toBe(true)
    expect((sockets[0] as FakeSocket).destroyed).toBe(true)
    expect(sink.states.at(-1)?.state).toBe('disconnected')
    expect(manager.list()).toHaveLength(0)
  })

  it('未知 sessionId → NOT_FOUND', () => {
    const { manager } = setup()
    try {
      manager.sendPointer('nope', 0, 0, 0)
      throw new Error('应当抛错')
    } catch (err) {
      expect(err).toBeInstanceOf(AppError)
      expect((err as AppError).code).toBe('NOT_FOUND')
    }
  })
})

// ---------------------------------------------------------------------------
// 帧与输入
// ---------------------------------------------------------------------------

describe('VncManager：帧与输入', () => {
  it('Raw 帧 → VNC_FRAME 载荷（像素 base64）', () => {
    const { manager, sink, sockets, connection } = setup()
    manager.connect(connection)
    const socket = sockets[0] as FakeSocket
    driveHandshake(socket)

    const px = Buffer.concat([bgra(255, 0, 0), bgra(0, 255, 0)])
    socket.emit('data', rawFrame(10, 20, 2, 1, px))

    const frame = sink.frames[0]?.frame
    expect(frame?.framebufferWidth).toBe(640)
    expect(frame?.framebufferHeight).toBe(480)
    expect(frame?.rects).toHaveLength(1)
    expect(frame?.rects[0]).toMatchObject({ x: 10, y: 20, width: 2, height: 1 })
    const pixels = frame?.rects[0]?.pixels
    expect(
      typeof pixels === 'string' ? Buffer.from(pixels, 'base64') : Buffer.from(pixels ?? []),
    ).toEqual(px)
  })

  it('CopyRect 帧 → copyFrom（无像素，搬运交给渲染层）', () => {
    const { manager, sink, sockets, connection } = setup()
    manager.connect(connection)
    const socket = sockets[0] as FakeSocket
    driveHandshake(socket)

    const buf = Buffer.alloc(4 + 12 + 4)
    buf.writeUInt8(0, 0)
    buf.writeUInt16BE(1, 2)
    buf.writeUInt16BE(100, 4)
    buf.writeUInt16BE(50, 6)
    buf.writeUInt16BE(30, 8)
    buf.writeUInt16BE(20, 10)
    buf.writeInt32BE(1, 12) // CopyRect
    buf.writeUInt16BE(7, 16)
    buf.writeUInt16BE(9, 18)
    socket.emit('data', buf)

    const rect = sink.frames[0]?.frame.rects[0]
    expect(rect?.copyFrom).toEqual({ x: 7, y: 9 })
    expect(rect?.pixels).toBeUndefined()
  })

  it('Bell / ServerCutText → VNC_BELL / VNC_CLIPBOARD', () => {
    const { manager, sink, sockets, connection } = setup()
    manager.connect(connection)
    const socket = sockets[0] as FakeSocket
    driveHandshake(socket)

    socket.emit('data', Buffer.from([2]))
    expect(sink.bells).toHaveLength(1)

    const text = Buffer.from('远端剪贴板', 'utf8')
    const cut = Buffer.alloc(8 + text.length)
    cut.writeUInt8(3, 0)
    cut.writeUInt32BE(text.length, 4)
    text.copy(cut, 8)
    socket.emit('data', cut)
    expect(sink.clips[0]?.text).toBe('远端剪贴板')
  })

  it('clipboardShare=false：远端 ServerCutText 不再上报给 UI', () => {
    const { manager, sink, sockets, connection } = setup({ clipboardShare: false })
    manager.connect(connection)
    const socket = sockets[0] as FakeSocket
    driveHandshake(socket)

    const text = Buffer.from('不应同步', 'utf8')
    const cut = Buffer.alloc(8 + text.length)
    cut.writeUInt8(3, 0)
    cut.writeUInt32BE(text.length, 4)
    text.copy(cut, 8)
    socket.emit('data', cut)
    expect(sink.clips).toHaveLength(0)
  })

 it('sendPointer / sendKey 写出正确报文', () => {
    const { manager, sockets, connection } = setup()
    const { sessionId } = manager.connect(connection)
    const socket = sockets[0] as FakeSocket
    driveHandshake(socket)
    socket.written.length = 0

    expect(manager.sendPointer(sessionId, 1, 100, 200)).toEqual({ sent: true })
    expect(manager.sendKey(sessionId, true, 0xff0d)).toEqual({ sent: true })

    const written = socket.allWritten()
    expect(written.readUInt8(0)).toBe(5) // PointerEvent
    expect(written.readUInt16BE(2)).toBe(100)
    expect(written.readUInt8(6)).toBe(4) // KeyEvent
   expect(written.readUInt32BE(10)).toBe(0xff0d)
 })

  it('sendWheel 连发滚轮按下与释放两条 PointerEvent（button4=8 / button5=16）', () => {
    const { manager, sockets, connection } = setup()
    const { sessionId } = manager.connect(connection)
    const socket = sockets[0] as FakeSocket
    driveHandshake(socket)
    socket.written.length = 0

    expect(manager.sendWheel(sessionId, 12, 34, 1)).toEqual({ sent: true })
    let written = socket.allWritten()
    expect(written.length).toBe(12)
    expect([written.readUInt8(0), written.readUInt8(1)]).toEqual([5, 8])
    expect([written.readUInt16BE(2), written.readUInt16BE(4)]).toEqual([12, 34])
    expect([written.readUInt8(6), written.readUInt8(7)]).toEqual([5, 0])

    socket.written.length = 0
    expect(manager.sendWheel(sessionId, 1, 2, -1, 1)).toEqual({ sent: true })
    written = socket.allWritten()
    expect([written.readUInt8(0), written.readUInt8(1)]).toEqual([5, 17])
    expect([written.readUInt8(6), written.readUInt8(7)]).toEqual([5, 1])
  })

  it('sendWheel：viewOnly / 未就绪时拒绝且不写 socket', () => {
    const viewOnly = setup({ viewOnly: true })
    const { sessionId } = viewOnly.manager.connect(viewOnly.connection)
    const socket = viewOnly.sockets[0] as FakeSocket
    driveHandshake(socket)
    socket.written.length = 0
    expect(viewOnly.manager.sendWheel(sessionId, 1, 1, 1)).toEqual({
      sent: false,
      ignored: 'viewOnly',
    })
    expect(socket.written).toHaveLength(0)

    const notReady = setup()
    const s = notReady.manager.connect(notReady.connection)
    expect(notReady.manager.sendWheel(s.sessionId, 1, 1, 1).sent).toBe(false)
  })

  it('★ viewOnly：不发任何键鼠（也不写 socket）', () => {
    const { manager, sockets, connection } = setup({ viewOnly: true })
    const { sessionId } = manager.connect(connection)
    const socket = sockets[0] as FakeSocket
    driveHandshake(socket)
    socket.written.length = 0

    expect(manager.sendPointer(sessionId, 1, 5, 5)).toEqual({ sent: false, ignored: 'viewOnly' })
    expect(manager.sendKey(sessionId, true, 0x41)).toEqual({ sent: false, ignored: 'viewOnly' })
    expect(socket.written).toHaveLength(0)
  })

  it('未就绪时输入被忽略并说明原因（不静默丢弃）', () => {
    const { manager, connection } = setup()
    const { sessionId } = manager.connect(connection)
    const result = manager.sendPointer(sessionId, 1, 1, 1)
    expect(result.sent).toBe(false)
    expect(result.ignored).toContain('未就绪')
  })

  it('sendClipboard 写出 ClientCutText', () => {
    const { manager, sockets, connection } = setup()
    const { sessionId } = manager.connect(connection)
    const socket = sockets[0] as FakeSocket
    driveHandshake(socket)
    socket.written.length = 0

    expect(manager.sendClipboard(sessionId, 'clip')).toEqual({ sent: true })
    const written = socket.allWritten()
    expect(written.readUInt8(0)).toBe(6)
    expect(written.readUInt32BE(4)).toBe(4)
  })

  it('sendClipboard：未就绪 / viewOnly / clipboardShare=false 都拒绝且不写 socket', () => {
    const notReady = setup()
    const s1 = notReady.manager.connect(notReady.connection)
    const r1 = notReady.manager.sendClipboard(s1.sessionId, 'x')
    expect(r1.sent).toBe(false)
    expect(r1.ignored).toContain('未就绪')

    const viewOnly = setup({ viewOnly: true })
    const s2 = viewOnly.manager.connect(viewOnly.connection)
    driveHandshake(viewOnly.sockets[0] as FakeSocket)
    expect(viewOnly.manager.sendClipboard(s2.sessionId, 'x')).toEqual({
      sent: false,
      ignored: 'viewOnly',
    })

    const noShare = setup({ clipboardShare: false })
    const s3 = noShare.manager.connect(noShare.connection)
    const socket = noShare.sockets[0] as FakeSocket
    driveHandshake(socket)
    socket.written.length = 0
    expect(noShare.manager.sendClipboard(s3.sessionId, 'x')).toEqual({
      sent: false,
      ignored: 'clipboardShare-disabled',
    })
    expect(socket.written).toHaveLength(0)
  })

 it('协议级错误（不支持的编码）→ VNC_ERROR + failed', () => {
    const { manager, sink, sockets, connection } = setup()
    manager.connect(connection)
    const socket = sockets[0] as FakeSocket
    driveHandshake(socket)

    // 矩形编码 7（Tight）未实现
    const buf = Buffer.alloc(4 + 12)
    buf.writeUInt8(0, 0)
    buf.writeUInt16BE(1, 2)
    buf.writeInt32BE(7, 12)
    socket.emit('data', buf)

    expect(sink.errors.at(-1)?.message).toContain('不支持的编码')
   expect(sink.states.at(-1)?.state).toBe('failed')
 })

  it('refresh：就绪后立即请求非增量整屏更新', () => {
    const { manager, sockets, connection } = setup()
    const { sessionId } = manager.connect(connection)
    const socket = sockets[0] as FakeSocket
    driveHandshake(socket)
    socket.written.length = 0

    expect(manager.refresh(sessionId)).toEqual({ state: 'ready' })
    const written = socket.allWritten()
    expect(written.length).toBe(10)
    expect(written.readUInt8(0)).toBe(3)
    expect(written.readUInt8(1)).toBe(0)
    expect(written.readUInt16BE(6)).toBe(640)
    expect(written.readUInt16BE(8)).toBe(480)
  })

  it('refresh：握手期间登记挂起，ServerInit 后补发整屏请求', () => {
    const { manager, sockets, connection } = setup()
    const { sessionId } = manager.connect(connection)
    const socket = sockets[0] as FakeSocket

    expect(manager.refresh(sessionId)).toEqual({ state: 'connecting' })
    driveHandshake(socket)
    const written = socket.allWritten()
    const req = Buffer.from([3, 0, 0, 0, 0, 0, 0x02, 0x80, 0x01, 0xe0])
    let count = 0
    for (let i = 0; i + req.length <= written.length; i += 1) {
      if (written.subarray(i, i + req.length).equals(req)) count += 1
    }
    expect(count).toBeGreaterThanOrEqual(2)
  })

  it('refresh：未知 sessionId 返回 failed（不抛错）', () => {
    const { manager } = setup()
    expect(manager.refresh('missing')).toMatchObject({ state: 'failed' })
  })

  it('sendResize：未 ready 时返回 supported:false 且保持当前尺寸（不写 socket）', () => {
    const { manager, sockets, connection } = setup()
    const { sessionId } = manager.connect(connection)
    const socket = sockets[0] as FakeSocket
    expect(manager.sendResize(sessionId, 1024, 768)).toEqual({
      supported: false,
      width: 0,
      height: 0,
    })
    expect(socket.written).toHaveLength(0)
  })

  it('sendResize：ready 但未观测到 EDS 时返回 supported:false 且保持当前尺寸', () => {
    const { manager, sockets, connection } = setup()
    const { sessionId } = manager.connect(connection)
    const socket = sockets[0] as FakeSocket
    driveHandshake(socket) // 640x480，未下发 -308
    socket.written.length = 0

    expect(manager.sendResize(sessionId, 1024, 768)).toEqual({
      supported: false,
      width: 640,
      height: 480,
    })
    expect(socket.written).toHaveLength(0)
  })

  it('sendResize：viewOnly 时拒绝（即使 EDS 已支持），不改变远端尺寸也不写 socket', () => {
    const { manager, sockets, connection } = setup({ viewOnly: true })
    const { sessionId } = manager.connect(connection)
    const socket = sockets[0] as FakeSocket
    driveHandshake(socket)

    socket.emit(
      'data',
      edsUpdate(1, 0, 800, 600, [{ id: 0, x: 0, y: 0, width: 800, height: 600, flags: 1 }]),
    )
    socket.written.length = 0

    expect(manager.sendResize(sessionId, 1024, 768)).toEqual({
      supported: false,
      width: 800,
      height: 600,
    })
    expect(socket.written).toHaveLength(0)
  })

  it('sendResize：ready 且已观测到 EDS 时写出精确 24 字节 SetDesktopSize 并返回 supported:true', () => {
    const { manager, sockets, connection } = setup()
    const { sessionId } = manager.connect(connection)
    const socket = sockets[0] as FakeSocket
    driveHandshake(socket)

    socket.emit(
      'data',
      edsUpdate(1, 0, 1024, 768, [
        { id: 5, x: 0, y: 0, width: 1024, height: 768, flags: 1 }, // primary id=5
      ]),
    )
    expect(socket.allWritten().includes(Buffer.from([3]))).toBe(true) // 增量刷新
    socket.written.length = 0

    expect(manager.sendResize(sessionId, 1280, 800)).toEqual({
      supported: true,
      width: 1280,
      height: 800,
    })
    const written = socket.allWritten()
    expect(written).toHaveLength(24)
    expect(written).toEqual(
      Buffer.from(
        [
          'fb', // type = 251
          '00',
          '05', '00', // 1280
          '03', '20', // 800
          '01', '00', // 1 screen + pad
          '00', '00', '00', '05', // screen id = primary(5)
          '00', '00', '00', '00', // x, y
          '05', '00', '03', '20', // screen width/height
          '00', '00', '00', '00', // flags
        ].join(''),
        'hex',
      ),
    )
  })

  it('sendResize：宽高超出 320..8192 时抛 BAD_REQUEST', () => {
    const { manager, sockets, connection } = setup()
    const { sessionId } = manager.connect(connection)
    driveHandshake(sockets[0] as FakeSocket)
    for (const [w, h] of [
      [319, 768],
      [1024, 8193],
      [0, 0],
    ] as const) {
      try {
        manager.sendResize(sessionId, w, h)
        throw new Error('应当抛错')
      } catch (err) {
        expect(err).toBeInstanceOf(AppError)
        expect((err as AppError).code).toBe('BAD_REQUEST')
      }
    }
  })

  it('sendResize handler：校验 payload 并转发到 manager', () => {
    const fakeManager = {
      sendResize: vi.fn((sessionId: string, width: number, height: number) => ({
        supported: true,
        width,
        height,
      })),
    } as unknown as VncManager
    setVncManagerForTests(fakeManager)
    try {
      const res = vncHandlers.sendResize!(
        { sessionId: 's1', width: 1024, height: 768 },
        {} as IpcContext,
      )
      expect(res).toEqual({ supported: true, width: 1024, height: 768 })
      expect(
        (fakeManager as unknown as { sendResize: ReturnType<typeof vi.fn> }).sendResize,
      ).toHaveBeenCalledWith('s1', 1024, 768)

      // 超范围入参在进入 manager 前就被 schema 拒绝
      expect(() =>
        vncHandlers.sendResize!(
          { sessionId: 's1', width: 200, height: 768 },
          {} as IpcContext,
        ),
      ).toThrow()
    } finally {
      setVncManagerForTests(null)
    }
  })

  it('shutdown 关闭全部会话', () => {
    const { manager, sockets, connection } = setup()
    manager.connect(connection)
    manager.connect(connection)
    driveHandshake(sockets[0] as FakeSocket)

    manager.shutdown()
    expect(manager.list()).toHaveLength(0)
    expect(sockets.every((s) => s.destroyed)).toBe(true)
  })
})
