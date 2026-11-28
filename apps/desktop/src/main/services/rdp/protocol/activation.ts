// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

/**
 * 激活阶段的 PDU：Confirm Active / Synchronize / Control / Font List / Refresh Rect。
 *
 * 三个层次容易混，这里写清楚：
 * - **Share Control Header**（6 字节）：totalLength + pduType + pduSource。
 *   Demand Active / Confirm Active / Deactivate All 用它，**后面直接是自己的 body**。
 * - **Share Data Header**（12 字节）：shareId + pad + streamId + uncompressedLength
 *   + pduType2 + compressedType + compressedLength。只有 `PDUTYPE_DATAPDU` 才有它。
 * - **Security Header**（4 字节，可选）：SEC_INFO_PKT 这类 PDU 才有，位置在
 *   Share Control Header **之前**（紧跟 MCS 头），不是之后。
 *
 * 编码细节全部对齐 FreeRDP `libfreerdp/core/rdp.c:332 rdp_write_share_control_header`
 * —— 其中 `pduType` 字段写的是 `type | 0x10`（低 4 位是 version=1，不是把 type 左移 4 位）。
 * 写成 `(type << 4) | 0x10` 的症状是 Confirm Active 被服务端当垃圾丢掉，
 * 会话永远停在 Demand Active 之前。
 */

import { ByteWriter } from './buffer'
import { CLIENT_CAPABILITY_COUNT, encodeClientCapabilities, type ClientCapabilityOptions } from './caps'

/** Share Control Header 的 pduType（低 4 位是 version=1，编码时用 `type | 0x10`） */
export const PDUTYPE = {
  DEMAND_ACTIVE: 0x0001,
  CONFIRM_ACTIVE: 0x0003,
  DEACTIVATE_ALL: 0x0006,
  DATA: 0x0007,
} as const

/**
 * Share Data Header 的 pduType2。
 * 数值对齐 FreeRDP `libfreerdp/core/rdp.c:56 DATA_PDU_TYPE_STRINGS`
 * —— 中间跳号很多（0x0B~0x13 是空的），不要按序号推。
 */
export const PDUTYPE2 = {
  UPDATE: 0x0002,
  CONTROL: 0x0014,
  POINTER: 0x001b,
  INPUT: 0x001c,
  SYNCHRONIZE: 0x001f,
  REFRESH_RECT: 0x0021,
  PLAY_SOUND: 0x0022,
  SUPPRESS_OUTPUT: 0x0023,
  SHUTDOWN_REQUEST: 0x0024,
  SHUTDOWN_DENIED: 0x0025,
  SAVE_SESSION_INFO: 0x0026,
  FONT_LIST: 0x0027,
  FONT_MAP: 0x0028,
  SET_KEYBOARD_INDICATORS: 0x0029,
  BITMAPCACHE_PERSISTENT_LIST: 0x002b,
  BITMAPCACHE_ERROR: 0x002c,
  SET_KEYBOARD_IME_STATUS: 0x002d,
  OFFSCREEN_CACHE_ERROR: 0x002e,
  SET_ERROR_INFO: 0x002f,
  DRAW_NINE_GRID_ERROR: 0x0030,
  DRAW_GDI_PLUS_ERROR: 0x0031,
  ARC_STATUS: 0x0032,
  STATUS_INFO: 0x0036,
  MONITOR_LAYOUT: 0x0037,
  FRAME_ACKNOWLEDGE: 0x0038,
} as const

/** Control action */
export const CTRLACTION = {
  REQUEST_CONTROL: 0x0001,
  COOPERATE: 0x0004,
  GRANTED_CONTROL: 0x0002,
  DETACH: 0x0008,
} as const

/** Share Control Header + body */
export function wrapShareControl(pduType: number, body: Buffer, pduSource: number): Buffer {
  const w = new ByteWriter()
  w.u16(6 + body.length) // totalLength
  w.u16((pduType | 0x10) & 0xffff) // pduType
  w.u16(pduSource) // pduSource
  w.raw(body)
  return w.build()
}

/** Share Control Header + Share Data Header + body */
export function wrapShareData(
  pduType2: number,
  body: Buffer,
  p: { shareId: number; pduSource: number },
): Buffer {
  const w = new ByteWriter()
  w.u16(6 + 12 + body.length) // totalLength
  w.u16((PDUTYPE.DATA | 0x10) & 0xffff) // pduType
  w.u16(p.pduSource) // pduSource
  w.u32(p.shareId) // shareId
  w.u8(0) // pad1
  w.u8(1) // streamId = STREAM_LOW
  w.u16(body.length) // uncompressedLength
  w.u8(pduType2 & 0xff) // pduType2
  w.u8(0) // compressedType
  w.u16(0) // compressedLength
  w.raw(body)
  return w.build()
}

/** Confirm Active body（不含 Share Control Header） */
export function encodeClientConfirmActive(
  shareId: number,
  caps: ClientCapabilityOptions,
): Buffer {
  const capSets = encodeClientCapabilities(caps)
  const source = Buffer.from('T100', 'latin1')
  const w = new ByteWriter()
  w.u32(shareId) // shareId
  w.u16(0x03ea) // originatorId（微软客户端用 0x03EA）
  w.u16(source.length) // lengthSourceDescriptor
  w.u16(4 + capSets.length) // lengthCombinedCapabilities = numCapabilities(2)+pad(2)+caps
  w.raw(source) // sourceDescriptor
  w.u16(CLIENT_CAPABILITY_COUNT) // numberCapabilities
  w.u16(0) // pad2Octets
  w.raw(capSets)
  // 注意：TS_CONFIRM_ACTIVE_PDU 到 capabilitySets 就结束了，**没有** sessionId 字段。
  // 早期在尾部多写了一个 u32(shareId)，服务端 `rdp_recv_confirm_active` 只消费到
  // caps 末尾，剩下 4 字节没被消费 →
  // `Received invalid TPKT header length 318, 4 bytes too long!` 然后断开。
  return w.build()
}

/**
 * 激活后半程的四个 PDU（顺序固定：Synchronize → Cooperate → RequestControl → FontList）。
 * 长度对齐 FreeRDP `activation.c`：Synchronize 4 字节，Control 8 字节，FontList 8 字节。
 */
export function encodeClientSyncPdus(): Array<{ pduType2: number; body: Buffer }> {
  const control = (action: number): Buffer => {
    const w = new ByteWriter()
    w.u16(action) // action
    w.u16(0) // grantId
    w.u32(0) // controlId
    return w.build()
  }
  const factor = () => {
    const w = new ByteWriter()
    w.u16(0) // numberFonts
    w.u16(0) // totalNumFonts
    w.u16(3) // listFlags = FONTLIST_FIRST | FONTLIST_LAST
    w.u16(50) // entrySize
    return w.build()
  }
  return [
    // Client Synchronize：messageType + targetUser。
    // messageType **必须**是 SYNCMSGTYPE_SYNC(0x0001)，写成 0 会被服务端
    // `rdp_recv_sync_pdu` 判非法（只消费掉第一个 u16 就返回 FALSE）——
    // 表现为 "TPKT header length 22, 2 bytes too long" 且 FINALIZE_CS_SYNCHRONIZE_PDU
    // 永远不置位，后续 Cooperate/RequestControl 全被当成"状态不符"的意外消息。
    { pduType2: PDUTYPE2.SYNCHRONIZE, body: Buffer.from([0x01, 0x00, 0x00, 0x00]) },
    { pduType2: PDUTYPE2.CONTROL, body: control(CTRLACTION.COOPERATE) },
    { pduType2: PDUTYPE2.CONTROL, body: control(CTRLACTION.REQUEST_CONTROL) },
    { pduType2: PDUTYPE2.FONT_LIST, body: factor() },
  ]
}

/** Refresh Rect：请求服务端重画指定区域 */
export function encodeRefreshRects(
  rects: Array<{ x: number; y: number; width: number; height: number }>,
): Buffer {
  const w = new ByteWriter()
  w.u16(rects.length) // numberRectangles
  w.u16(0) // pad2Octets
  for (const r of rects) {
    w.u16(r.x).u16(r.y).u16(r.width).u16(r.height)
  }
  return w.build()
}

/** Suppress Output（窗口最小化时告诉服务端别再发画面） */
export function encodeSuppressOutput(allow: boolean): Buffer {
  return Buffer.from([allow ? 0x01 : 0x00, 0x00, 0x00, 0x00])
}

/** Shutdown Request（主动断开时发，服务端会正常收尾） */
export function encodeShutdownRequest(): Buffer {
  return Buffer.from([0x01, 0x00, 0x00, 0x00]) // action = RDP_SHUTDOWN_LOGOFF
}
