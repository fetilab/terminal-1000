// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

/**
 * 剪贴板虚拟通道（CLIPRDR，[MS-RDPECLIP]）。
 *
 * ## 为什么这块必须自己做
 * 剪贴板是"远程桌面能不能干活"的分水岭：远端复制、本地粘贴，任何一步不通，
 * 这个客户端就只能看不能用。而它不在主数据通道上 —— 走的是 MCS 的
 * 独立虚拟通道（`cliprdr`），需要自己维护一个协商状态机。
 *
 * ## 通道头（8 字节，小端）
 * ```
 * msgType (u16) | msgFlags (u16) | dataLen (u32) | data ...
 * ```
 * `dataLen` **只算 data 部分**，不含头部。写错这一处服务端会一直等数据，
 * 表现为"复制没反应"而不报错 —— 最难查的一类。
 *
 * ## 状态机
 * ```
 * 服务端 MONITOR_READY ──▶ 我方 CLIP_CAPS + FORMAT_LIST（声明"我能给什么"）
 *
 * 远端复制：服务端 FORMAT_LIST ──▶ 我方 FORMAT_LIST_RESPONSE(OK)
 *                              └─▶ FORMAT_DATA_REQUEST(13) ──▶ FORMAT_DATA_RESPONSE(text)
 * 本地复制：我方 FORMAT_LIST ──▶ 服务端 FORMAT_LIST_RESPONSE(OK)
 *                          └─▶ 服务端 FORMAT_DATA_REQUEST(13) ──▶ 我方 FORMAT_DATA_RESPONSE
 * ```
 * 注意方向和"谁是数据源"是**反的**：`FORMAT_DATA_REQUEST` 的发出方是**要数据的人**。
 */

import { ByteReader, ByteWriter } from '../buffer'

/** CLIPRDR 消息类型（[MS-RDPECLIP] 2.2.1） */
export const CLIPRDR_MSG = {
  MONITOR_READY: 0x0001,
  FORMAT_LIST: 0x0002,
  FORMAT_LIST_RESPONSE: 0x0003,
  FORMAT_DATA_REQUEST: 0x0004,
  FORMAT_DATA_RESPONSE: 0x0005,
  TEMP_DIRECTORY: 0x0006,
  CLIP_CAPS: 0x0007,
  FILECONTENTS_REQUEST: 0x0008,
  FILECONTENTS_RESPONSE: 0x0009,
  LOCK_CLIPDATA: 0x000a,
  UNLOCK_CLIPDATA: 0x000b,
} as const

/** CLIPRDR 头部标志 */
export const CLIPRDR_FLAG = {
  RESPONSE_OK: 0x0001,
  RESPONSE_FAIL: 0x0002,
  ASCII_NAMES: 0x0004,
} as const

/** 通用能力集标志位 */
export const CLIPRDR_CAPS_FLAG = {
  USE_LONG_FORMAT_NAMES: 0x0002,
  STREAM_FILECLIP_ENABLED: 0x0004,
  FILECLIP_NO_FILE_PATHS: 0x0008,
  CAN_LOCK_CLIPDATA: 0x0010,
} as const

/** 标准剪贴板格式（Win32 `CF_*`） */
export const CF = {
  TEXT: 1,
  BITMAP: 2,
  METAFILEPICT: 3,
  OEMTEXT: 7,
  DIB: 8,
  UNICODETEXT: 13,
  HDROP: 15,
  DIBV5: 17,
} as const

export interface CliprdrMessage {
  msgType: number
  flags: number
  data: Buffer
}

/**
 * 解析一条 CLIPRDR PDU 的头部。
 *
 * 容错策略：`dataLen` 大于实际剩余时**按剩余取**（不抛），因为部分服务端在
 * 文本里嵌 NUL 终止符后会多算 1 个字符的长度。返回 null 表示头都不够 8 字节。
 */
export function parseCliprdr(payload: Buffer): CliprdrMessage | null {
  if (payload.length < 8) return null
  const r = new ByteReader(payload)
  const msgType = r.u16()
  const flags = r.u16()
  const dataLen = r.u32()
  const avail = r.remaining
  const take = Math.min(dataLen, avail)
  return { msgType, flags, data: r.bytes(take) }
}

/** 组装一条 CLIPRDR PDU（自动填 `dataLen`） */
export function encodeCliprdr(msgType: number, flags: number, data: Buffer): Buffer {
  const w = new ByteWriter()
  w.u16(msgType)
  w.u16(flags)
  w.u32(data.length)
  w.raw(data)
  return w.build()
}

/** `CB_MONITOR_READY`（客户端一般只读；测试里用来造双向数据） */
export function encodeMonitorReady(): Buffer {
  return encodeCliprdr(CLIPRDR_MSG.MONITOR_READY, CLIPRDR_FLAG.RESPONSE_OK, Buffer.alloc(0))
}

/**
 * `CB_CLIP_CAPS`：一个通用能力集（type=1、len=12、version=1、generalFlags）。
 *
 * 声明 `USE_LONG_FORMAT_NAMES` 之后，格式列表里每个条目后面要跟
 * NUL 结尾的 UTF-8 名称。不开的话就只能是 `CF_*` 标准号 —— 纯文本够用，
 * 但 HTML/RTF 这类注册格式就没法表达，所以默认开。
 */
export function encodeClientCaps(longFormatNames = true): Buffer {
  const w = new ByteWriter()
  w.u16(1) // cCapabilitiesSets
  w.u16(0) // pad
  w.u16(1) // capabilitySetType = CB_CAPSTYPE_GENERAL
  w.u16(12) // lengthCapability（含这 4 字节）
  w.u32(1) // versionCode = CB_CAPS_VERSION_1
  w.u32(longFormatNames ? CLIPRDR_CAPS_FLAG.USE_LONG_FORMAT_NAMES : 0)
  return encodeCliprdr(CLIPRDR_MSG.CLIP_CAPS, 0, w.build())
}

/** 解析服务端的 `CB_CLIP_CAPS`，返回其 generalFlags（解析不出就返回 0） */
export function parseServerCaps(msg: CliprdrMessage): number {
  const r = new ByteReader(msg.data)
  if (r.remaining < 4) return 0
  r.u16() // cCapabilitiesSets
  r.u16() // pad
  if (r.remaining < 8) return 0
  const type = r.u16()
  const len = r.u16()
  if (type !== 1 || len < 8 || r.remaining < 8) return 0
  r.u32() // versionCode
  return r.u32()
}

export interface CliprdrFormat {
  id: number
  /** 注册格式名（仅当双方都支持长格式名时才写上线） */
  name?: string
}

/**
 * `CB_FORMAT_LIST`：声明本地剪贴板"能提供哪些格式"。
 *
 * 开了长格式名之后，**每个**条目后面都必须跟一个 NUL 结尾的字符串
 * （标准格式也要跟，内容可以是空串）。漏掉时服务端会把下一个条目的
 * formatId 当成名字读到 `\0` 为止，整张表从此错位 —— 表现为"只认出第一个格式"。
 */
export function encodeFormatList(formats: CliprdrFormat[], longNames: boolean): Buffer {
  const w = new ByteWriter()
  for (const f of formats) {
    w.u32(f.id)
    if (longNames) {
      if (f.name !== undefined && f.name.length > 0) w.raw(Buffer.from(f.name, 'utf8'))
      w.u8(0)
    }
  }
  return encodeCliprdr(CLIPRDR_MSG.FORMAT_LIST, 0, w.build())
}

/** 解析 `CB_FORMAT_LIST`（头部里没有条目数，只能一路读到尾） */
export function parseFormatList(msg: CliprdrMessage, longNames: boolean): CliprdrFormat[] {
  const out: CliprdrFormat[] = []
  const r = new ByteReader(msg.data)
  while (r.remaining >= 4) {
    const id = r.u32()
    let name: string | undefined
    if (longNames) {
      const bytes: number[] = []
      let ok = false
      while (r.remaining > 0) {
        const b = r.u8()
        if (b === 0) {
          ok = true
          break
        }
        bytes.push(b)
      }
      if (ok && bytes.length > 0) name = Buffer.from(bytes).toString('utf8')
    }
    out.push(name === undefined ? { id } : { id, name })
  }
  return out
}

export function encodeFormatListResponse(ok: boolean): Buffer {
  return encodeCliprdr(
    CLIPRDR_MSG.FORMAT_LIST_RESPONSE,
    ok ? CLIPRDR_FLAG.RESPONSE_OK : CLIPRDR_FLAG.RESPONSE_FAIL,
    Buffer.alloc(0),
  )
}

/** 请求某个格式的实际数据（payload 就是 `formatId` 4 字节） */
export function encodeFormatDataRequest(formatId: number): Buffer {
  const w = new ByteWriter()
  w.u32(formatId)
  return encodeCliprdr(CLIPRDR_MSG.FORMAT_DATA_REQUEST, 0, w.build())
}

/** 解析 `CB_FORMAT_DATA_REQUEST` 的 formatId */
export function parseFormatDataRequest(msg: CliprdrMessage): number {
  if (msg.data.length < 4) return 0
  return new ByteReader(msg.data).u32()
}

export function encodeFormatDataResponse(data: Buffer, ok = true): Buffer {
  return encodeCliprdr(
    CLIPRDR_MSG.FORMAT_DATA_RESPONSE,
    ok ? CLIPRDR_FLAG.RESPONSE_OK : CLIPRDR_FLAG.RESPONSE_FAIL,
    data,
  )
}

/**
 * CF_UNICODETEXT 的载荷：UTF-16LE + 结尾 NUL。
 *
 * 踩过的坑：不补 NUL 时 Windows 记事本会**在末尾吞掉最后一个字符**
 * （它按"最后一个 u16 是终止符"处理），看着像"随机少一个字"。
 */
export function encodeUnicodeText(text: string): Buffer {
  const body = Buffer.from(text, 'utf16le')
  const out = Buffer.alloc(body.length + 2)
  body.copy(out, 0)
  return out
}

/** 解 CF_UNICODETEXT：按第一个 NUL 截断，非法字节用 U+FFFD 替换 */
export function decodeUnicodeText(data: Buffer): string {
  if (data.length < 2) return ''
  let end = data.length
  for (let i = 0; i + 1 < data.length; i += 2) {
    if (data[i] === 0 && data[i + 1] === 0) {
      end = i
      break
    }
  }
  // u16 对齐：奇数长度时丢掉最后一个字节
  if (end % 2 === 1) end -= 1
  return data.subarray(0, end).toString('utf16le')
}

/** 解 CF_TEXT / CF_OEMTEXT：单字节 + NUL，按 Latin-1 读（够用于同义转换） */
export function decodeAnsiText(data: Buffer): string {
  let end = data.length
  for (let i = 0; i < data.length; i += 1) {
    if (data[i] === 0) {
      end = i
      break
    }
  }
  return data.subarray(0, end).toString('latin1')
}

/** 通道对外的事件出口 */
export interface CliprdrEvents {
  /** 远端剪贴板文本变化（已解码） */
  remoteText(text: string): void
  /** 需要发一条 CLIPRDR PDU 到通道（由 client 负责套 MCS） */
  send(pdu: Buffer): void
}

/**
 * 剪贴板通道状态机。
 *
 * 只做**纯文本**：这是最高频、也最容易验证的一档。图片/文件需要
 * FileContents 分块协议（`MS-RDPECLIP` 3.1.5），属于另一个量级的工作；
 * 与其做一个"半通不通"的图片通道，不如把文本做到绝对可靠 ——
 * 文本不通时用户会以为整个剪贴板坏了。
 */
export class CliprdrChannel {
  private readonly events: CliprdrEvents
  /** 本地剪贴板文本（渲染层同步过来） */
  private localText = ''
  /** 服务端是否支持长格式名（决定条目里要不要写名字） */
  private longNames = false
  /** 服务端最近一次声明的格式列表 */
  private serverFormats: CliprdrFormat[] = []
  /** 已经在等数据的 formatId（避免重复请求造成风暴） */
  private pendingRequest: number | null = null
  private ready = false
  private lastSentText: string | null = null

  constructor(events: CliprdrEvents) {
    this.events = events
  }

  get isReady(): boolean {
    return this.ready
  }

  /** 服务端最近一次声明支持哪些格式（排障用） */
  get formats(): readonly CliprdrFormat[] {
    return this.serverFormats
  }

  /** 进程内剪贴板变了：向远端声明一次格式列表 */
  setLocalText(text: string): void {
    if (!this.ready) return
    if (text === this.lastSentText) return
    this.localText = text
    this.lastSentText = text
    this.events.send(this.formatListPdu())
  }

  /** 收到一条 CLIPRDR PDU */
  handle(pdu: Buffer): void {
    const msg = parseCliprdr(pdu)
    if (!msg) return

    switch (msg.msgType) {
      case CLIPRDR_MSG.MONITOR_READY: {
        this.ready = true
        // 顺序不能反：先声明能力集，再声明格式列表。反了服务端会按"没有长格式名"
        // 解析我们的 FORMAT_LIST，然后因为多出来的名字字节判非法并关闭通道。
        this.events.send(encodeClientCaps(true))
        this.events.send(this.formatListPdu())
        return
      }

      case CLIPRDR_MSG.CLIP_CAPS: {
        const flags = parseServerCaps(msg)
        this.longNames = (flags & CLIPRDR_CAPS_FLAG.USE_LONG_FORMAT_NAMES) !== 0
        return
      }

      case CLIPRDR_MSG.FORMAT_LIST: {
        // 远端有新内容：先确认收到（不回这条，Windows 会一直重发）
        this.events.send(encodeFormatListResponse(true))
        this.serverFormats = parseFormatList(msg, this.longNames)
        const wanted = this.pickFormat()
        if (wanted !== null && this.pendingRequest !== wanted) {
          this.pendingRequest = wanted
          this.events.send(encodeFormatDataRequest(wanted))
        }
        return
      }

      case CLIPRDR_MSG.FORMAT_LIST_RESPONSE: {
        // 我们自己声明格式后的应答。失败也没关系：远端只是暂时拿不到我们的内容。
        return
      }

      case CLIPRDR_MSG.FORMAT_DATA_REQUEST: {
        const id = parseFormatDataRequest(msg)
        if (id === CF.UNICODETEXT) {
          this.events.send(encodeFormatDataResponse(encodeUnicodeText(this.localText)))
        } else if (id === CF.TEXT || id === CF.OEMTEXT) {
          // 远端只要 ANSI 时退化成 UTF-8 字节（服务端多数按当前代码页读，
          // 纯 ASCII 场景下完全等价；中文场景 Windows 会另发 13 号请求）
          this.events.send(encodeFormatDataResponse(Buffer.from(this.localText, 'utf8')))
        } else {
          this.events.send(encodeFormatDataResponse(Buffer.alloc(0), false))
        }
        return
      }

      case CLIPRDR_MSG.FORMAT_DATA_RESPONSE: {
        this.pendingRequest = null
        if ((msg.flags & CLIPRDR_FLAG.RESPONSE_FAIL) !== 0) return
        const text = decodeUnicodeText(msg.data)
        if (text.length > 0) this.events.remoteText(text)
        return
      }

      case CLIPRDR_MSG.TEMP_DIRECTORY:
      case CLIPRDR_MSG.LOCK_CLIPDATA:
      case CLIPRDR_MSG.UNLOCK_CLIPDATA: {
        // 文件剪贴板相关。我们只做文本，认识但忽略（回 fail 会让服务端禁用整个剪贴板）。
        return
      }

      default:
        return
    }
  }

  /** 在服务端声明的格式里挑一个我们能解的（优先 Unicode） */
  private pickFormat(): number | null {
    const has = (id: number): boolean => this.serverFormats.some((f) => f.id === id)
    if (has(CF.UNICODETEXT)) return CF.UNICODETEXT
    if (has(CF.TEXT)) return CF.TEXT
    return null
  }

  /** 本地能提供的格式列表：纯文本 + ANSI 文本兜底 */
  private formatListPdu(): Buffer {
    const formats: CliprdrFormat[] = [{ id: CF.UNICODETEXT }, { id: CF.TEXT }]
    return encodeFormatList(formats, this.longNames)
  }
}
