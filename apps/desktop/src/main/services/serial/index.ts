// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

/**
 * serial 域：串口连接（USB-TTL / 开发板控制台 / 网络设备 Console）。
 *
 * 与 SSH/PTY/Telnet 一致的数据路径：
 * - 输出按帧合批（OutputBatcher，16ms / 256KB）后发 SERIAL_DATA 并 publishSessionData，
 *   因此会话录制、Shell Integration（OSC 7/133）等订阅方自动生效；
 * - 注册 WritableSession，广播（并发输入）自动可用；
 * - 关闭时 publishSessionClosed，录制等订阅方自动收尾。
 */

import { randomUUID } from 'node:crypto'
import iconv from 'iconv-lite'
import { z } from 'zod'
import { Events, type ConnectionState, type SerialConnection } from '@t1000/shared'
import { AppError, parseInput } from '../../errors'
import type { IpcContext, IpcHandler } from '../../ipc/router'
import { createLogger } from '../../logger'
import { OutputBatcher } from '../output-batcher'
import {
  publishSessionClosed,
  publishSessionData,
  registerWritable,
  unregisterWritable,
} from '../session-registry'
import {
  createPosixSerialDriver,
  type SerialDriver,
  type SerialOpenOptions,
  type SerialPortHandle,
} from './driver'

const log = createLogger('serial')

export const SERIAL_BATCH_MS = 16
export const SERIAL_BATCH_MAX_BYTES = 256 * 1024

let driver: SerialDriver = createPosixSerialDriver()

/** 测试注入驱动；传 null 恢复默认 */
export function setSerialDriverForTests(next: SerialDriver | null): void {
  driver = next ?? createPosixSerialDriver()
}

interface SerialSession {
  sessionId: string
  connection: SerialConnection
  handle: SerialPortHandle | null
  batcher: OutputBatcher
  decoder: ReturnType<typeof iconv.getDecoder>
  state: ConnectionState
  closed: boolean
}

const sessions = new Map<string, SerialSession>()
let activeCtx: IpcContext | null = null

function emitState(session: SerialSession, state: ConnectionState, message?: string): void {
  session.state = state
  activeCtx?.emit(Events.SERIAL_STATE, {
    sessionId: session.sessionId,
    state,
    ...(message === undefined ? {} : { message }),
  })
}

/** 把串口配置收敛成打开参数（缺省 8N1 / 无流控） */
export function toOpenOptions(conn: SerialConnection): SerialOpenOptions {
  return {
    path: conn.path,
    baudRate: conn.baudRate,
    dataBits: conn.dataBits ?? 8,
    stopBits: conn.stopBits ?? 1,
    parity: conn.parity ?? 'none',
    flowControl: conn.flowControl ?? 'none',
  }
}

async function openSession(connection: SerialConnection, ctx: IpcContext): Promise<string> {
  activeCtx = ctx
  const sessionId = randomUUID()
  const encoding = connection.encoding ?? 'utf-8'
  const batcher = new OutputBatcher({
    windowMs: SERIAL_BATCH_MS,
    maxBytes: SERIAL_BATCH_MAX_BYTES,
    onFlush: (chunk) => {
      activeCtx?.emit(Events.SERIAL_DATA, { sessionId, data: chunk })
      // 同时分发给内部订阅者（会话录制 / Shell Integration）
      publishSessionData(sessionId, chunk)
    },
  })
  const session: SerialSession = {
    sessionId,
    connection,
    handle: null,
    batcher,
    decoder: iconv.getDecoder(encoding),
    state: 'connecting',
    closed: false,
  }
  sessions.set(sessionId, session)
  emitState(session, 'connecting')

  let handle: SerialPortHandle
  try {
    handle = await driver.open(toOpenOptions(connection), {
      onData: (chunk) => {
        if (session.closed) return
        try {
          const text = session.decoder.write(chunk)
          if (text.length > 0) session.batcher.push(text)
        } catch (err) {
          log.warn('串口输出解码失败', err)
        }
      },
      onClose: (reason) => {
        finalizeSession(sessionId, reason ?? '串口设备已关闭')
      },
    })
  } catch (err) {
    session.closed = true
    sessions.delete(sessionId)
    batcher.dispose({ flushFirst: false })
    emitState(session, 'failed', err instanceof Error ? err.message : String(err))
    throw err
  }

  session.handle = handle
  emitState(session, 'ready')
  registerWritable({
    sessionId,
    kind: 'serial',
    title: connection.name || connection.path,
    write: (data) => {
      writeToSession(sessionId, data)
    },
    canWrite: () => !session.closed && session.state === 'ready',
  })
  log.info(
    `串口会话就绪 ${sessionId} → ${connection.path} @${connection.baudRate} ` +
      `${connection.dataBits ?? 8}${(connection.parity ?? 'none')[0]?.toUpperCase() ?? 'N'}${connection.stopBits ?? 1}`,
  )
  return sessionId
}

/** 往串口写文本（按连接编码编码）；localEcho 时把输入回显到本地终端 */
function writeToSession(sessionId: string, data: string): number {
  const session = sessions.get(sessionId)
  if (!session) throw AppError.notConnected(`串口会话不存在: ${sessionId}`)
  if (session.closed || session.state !== 'ready' || !session.handle) {
    throw AppError.notConnected('串口会话已关闭')
  }
  const encoding = session.connection.encoding ?? 'utf-8'
  const payload = iconv.encode(data, encoding)
  session.handle.write(payload)
  if (session.connection.localEcho === true) {
    // 设备不回显时（如某些裸机/透明模式）让用户还能看到自己敲的字符
    session.batcher.push(data)
  }
  return payload.length
}

function finalizeSession(sessionId: string, reason: string): void {
  const session = sessions.get(sessionId)
  if (!session || session.closed) return
  session.closed = true
  try {
    session.handle?.close()
  } catch {
    /* 已关闭 */
  }
  session.batcher.dispose({ flushFirst: true })
  unregisterWritable(sessionId)
  sessions.delete(sessionId)
  emitState(session, 'disconnected', reason)
  activeCtx?.emit(Events.SERIAL_CLOSED, { sessionId, reason })
  publishSessionClosed(sessionId)
  log.info(`串口会话结束 ${sessionId}：${reason}`)
}

/** 应用退出时关闭全部串口会话 */
export function shutdownSerial(): void {
  for (const sessionId of [...sessions.keys()]) {
    finalizeSession(sessionId, '应用退出')
  }
  activeCtx = null
}

/** 当前打开的串口会话（诊断用） */
export function listSerialSessions(): Array<{ sessionId: string; path: string; state: ConnectionState }> {
  return [...sessions.values()].map((s) => ({
    sessionId: s.sessionId,
    path: s.connection.path,
    state: s.state,
  }))
}

// ── IPC ─────────────────────────────────────────────

const connectionSchema = z
  .object({
    kind: z.literal('serial'),
    id: z.string().min(1),
    name: z.string(),
    path: z.string().min(1),
    baudRate: z.number().int().min(50).max(4_000_000),
    dataBits: z.union([z.literal(5), z.literal(6), z.literal(7), z.literal(8)]).optional(),
    stopBits: z.union([z.literal(1), z.literal(2)]).optional(),
    parity: z.enum(['none', 'odd', 'even', 'mark', 'space']).optional(),
    flowControl: z.enum(['none', 'rtscts', 'xonxoff']).optional(),
    encoding: z.string().optional(),
    localEcho: z.boolean().optional(),
    note: z.string().optional(),
    storeType: z.enum(['local', 'cloud']).optional(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .passthrough()

const openSchema = z.object({ connection: connectionSchema })
const sessionIdSchema = z.object({ sessionId: z.string().min(1) })
const writeSchema = z.object({ sessionId: z.string().min(1), data: z.string() })
const resizeSchema = z.object({
  sessionId: z.string().min(1),
  cols: z.number().int().positive(),
  rows: z.number().int().positive(),
})

export const serialHandlers: Record<string, IpcHandler> = {
  listPorts: async () => ({ ports: await driver.listPorts() }),

  open: async (payload, ctx) => {
    const { connection } = parseInput(openSchema, payload)
    const sessionId = await openSession(connection as unknown as SerialConnection, ctx)
    return { sessionId }
  },

  close: (payload) => {
    const { sessionId } = parseInput(sessionIdSchema, payload)
    if (!sessions.has(sessionId)) return { closed: false }
    finalizeSession(sessionId, '用户断开')
    return { closed: true }
  },

  write: (payload) => {
    const { sessionId, data } = parseInput(writeSchema, payload)
    return { written: writeToSession(sessionId, data) }
  },

  /** 串口没有窗口大小概念：与其它终端协议保持同签名，空操作 */
  resize: (payload) => {
    parseInput(resizeSchema, payload)
    return { resized: true }
  },
}