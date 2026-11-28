// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

/**
 * 动态虚拟通道（DRDYNVC，[MS-RDPEDYC]）。
 *
 * ## 它解决什么
 * 静态虚拟通道（如 `cliprdr`）在 GCC 里预先声明、数量在连接时就固定了。
 * 动态通道则是**跑起来以后再开** —— 客户端和服务器都可以在会话中途创建，
 * 分辨率、音频、摄像头、智能卡全挂在这上面。没有它，动态分辨率无从谈起。
 *
 * ## 头部就 1 个字节
 * ```
 * cbId (2b) | sp (2b) | cmd (4b)
 * ```
 * - `cmd`：1=CREATE、2=DATA_FIRST、3=DATA、4=CLOSE、5=CAPS
 * - `cbId` / `sp`：**"后面那个数值占几个字节"**，不是值本身。
 *   0 → 1 字节、1 → 2 字节、2 → 4 字节（小端）。
 *   这个小设计最坑的地方是：`DATA` PDU 里 `sp` 是无效的，
 *   真正的长度字段只有 `DATA_FIRST`（分片首包）才有；
 *   单包送达时长度就是"剩余全部"。把长度无条件写上去会让服务端把
 *   数据前 1~4 字节当长度、其余全错位。
 */

import { ByteReader, ByteWriter } from '../buffer'

export const DVC_CMD = {
  CREATE: 0x1,
  DATA_FIRST: 0x2,
  DATA: 0x3,
  CLOSE: 0x4,
  CAPS: 0x5,
} as const

/** `FieldType`：0/1/2 分别代表 1/2/4 字节 */
export type FieldType = 0 | 1 | 2

export interface DvcPdu {
  cmd: number
  sp: number
  cbId: number
  channelId?: number
  channelName?: string
  /** CAPS 的协议版本 */
  version?: number
  /** CREATE 应答里的状态（0 = OK） */
  status?: number
  /** 本包携带的数据块（DATA_FIRST 时只是首片） */
  data?: Buffer
  /** DATA_FIRST 才有的"整条消息总长" */
  totalLength?: number
}

/** 按 `FieldType` 读一个变长整数（小端） */
export function readVarUint(r: ByteReader, field: number): number {
  if (field === 0) return r.u8()
  if (field === 1) return r.u16()
  return r.u32()
}

/** 按 `FieldType` 写一个变长整数，返回实际用了哪种宽度 */
export function writeVarUint(w: ByteWriter, value: number): FieldType {
  if (value <= 0xff) {
    w.u8(value)
    return 0
  }
  if (value <= 0xffff) {
    w.u16(value)
    return 1
  }
  w.u32(value)
  return 2
}

/** 解析一条 DRDYNVC PDU。数据不够时返回 null（不抛，避免半包打死连接） */
export function parseDrdynvc(payload: Buffer): DvcPdu | null {
  if (payload.length < 1) return null
  const head = payload[0] as number
  const cmd = head >> 4
  const sp = (head >> 2) & 0x03
  const cbId = head & 0x03
  const r = new ByteReader(payload, 1)

  switch (cmd) {
    case DVC_CMD.CREATE: {
      if (r.remaining < 1) return null
      const channelId = readVarUint(r, cbId)
      const name = r.restBytes().toString('utf8').replace(/\0.*$/s, '')
      return { cmd, sp, cbId, channelId, channelName: name }
    }
    case DVC_CMD.CAPS: {
      // pad(1) + version(u16)。没有长度字段 —— 它跟着头部固定。
      if (r.remaining < 3) return null
      r.u8()
      const version = r.u16()
      return { cmd, sp, cbId, version }
    }
    case DVC_CMD.CLOSE: {
      if (r.remaining < 1) return null
      return { cmd, sp, cbId, channelId: readVarUint(r, cbId) }
    }
    case DVC_CMD.DATA_FIRST: {
      if (r.remaining < 1) return null
      const channelId = readVarUint(r, cbId)
      if (r.remaining < 1) return null
      const totalLength = readVarUint(r, sp)
      return { cmd, sp, cbId, channelId, totalLength, data: r.restBytes() }
    }
    case DVC_CMD.DATA: {
      if (r.remaining < 1) return null
      const channelId = readVarUint(r, cbId)
      return { cmd, sp, cbId, channelId, data: r.restBytes() }
    }
    default:
      return { cmd, sp, cbId }
  }
}

/**
 * `DYNVC_CAPS_RSP`：**只有 4 字节** —— `header(0x50) + pad + version(u16)`。
 *
 * 这里有个反直觉的点：`DYNVC_CAPS_REQ`（服务端→客户端）在版本 ≥2 时后面跟
 * 4 个 `PriorityCharge` 配额，**但响应里没有**。我们早期"对称地"也写了 8 字节配额，
 * 服务端读完前 4 字节就把剩下的当下一帧，于是 drdynvc 流整体错位 ——
 * 表现是"DVC 协商成功但永远收不到 CREATE"，分辨率通道因此一直不就绪。
 * 对照 FreeRDP `drdynvc_send_capability_response`（`StreamPool_Take(pool, 4)`）。
 */
export function encodeCapsResponse(version: number): Buffer {
  const w = new ByteWriter()
  w.u8(DVC_CMD.CAPS << 4) // sp=0, cbId=0
  w.u8(0) // pad，必须 0
  w.u16(version)
  return w.build()
}

/** `DYNVC_CREATE_RSP`：ChannelId + CreationStatus(u32) */
export function encodeCreateResponse(channelId: number, status = 0): Buffer {
  const w = new ByteWriter()
  let cbId: FieldType = 0
  // 头部必须先知道 cbId，所以先算宽度
  if (channelId > 0xffff) cbId = 2
  else if (channelId > 0xff) cbId = 1
  w.u8((DVC_CMD.CREATE << 4) | cbId)
  writeVarUint(w, channelId)
  w.u32(status)
  return w.build()
}

/** `DYNVC_CLOSE` */
export function encodeClose(channelId: number): Buffer {
  const w = new ByteWriter()
  let cbId: FieldType = 0
  if (channelId > 0xffff) cbId = 2
  else if (channelId > 0xff) cbId = 1
  w.u8((DVC_CMD.CLOSE << 4) | cbId)
  writeVarUint(w, channelId)
  return w.build()
}

/**
 * `DYNVC_DATA`（单包）。超过 ~1600 字节要改走 `DATA_FIRST` 分片，
 * 但 DisplayControl 的报文只有几十字节，这里只实现单包并断言长度。
 */
export function encodeData(channelId: number, data: Buffer): Buffer {
  const w = new ByteWriter()
  let cbId: FieldType = 0
  if (channelId > 0xffff) cbId = 2
  else if (channelId > 0xff) cbId = 1
  w.u8((DVC_CMD.DATA << 4) | cbId)
  writeVarUint(w, channelId)
  w.raw(data)
  return w.build()
}

/** 单包上限：通道块长度 1600 减去头部最坏 5 字节 */
export const DVC_MAX_DATA = 1590
