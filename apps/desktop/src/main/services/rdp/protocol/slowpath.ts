// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

/**
 * 慢速路径（Share Data）解析（[MS-RDPBCGR] 2.2.8）。
 *
 * 与 fastpath 的分工：**连接建立在慢速路径上完成**（Demand Active / 能力协商），
 * 进入运行态后绝大多数画面走 fastpath，慢速路径偶尔用来发"会话级"事件
 * （键盘 LED、声音、注销、带宽探测）。
 *
 * 布局回顾（两层头，别混）：
 * - Share Control Header：totalLength(2) + pduType(2) + pduSource(2)
 * - Share Data Header（仅 PDUTYPE_DATAPDU）：shareId(4) + pad(1) + streamId(1)
 *   + uncompressedLength(2) + pduType2(1) + compressedType(1) + compressedLength(2)
 */

import { ByteReader } from './buffer'
import { PDUTYPE, PDUTYPE2 } from './activation'
import { parseBitmapUpdate } from './bitmap'
import { parseOrders, type OrderState } from './orders'
import type { RdpFrameCommand } from '@t1000/shared'

/** 共享数据头的 pduType2（服务端 → 客户端方向） */
export const UPDATE_TYPE = {
  ORDERS: 0x0000,
  SYNCHRONIZE: 0x0003,
  BITMAP: 0x0001,
  PALETTE: 0x0002,
  OFFSET: 0x0004,
} as const

export interface SlowpathEvents {
  /** order 解析状态（跨 PDU 累积，必须由连接持有） */
  orderState: OrderState
  /** 服务端 Demand Active（带能力集串） */
  onDemandActive: (capabilities: Buffer, shareId: number) => void
  onDeactivate: () => void
  onFrame: (commands: RdpFrameCommand[]) => void
  onPointer: (p: {
    cacheIndex: number
    data?: Buffer
    width?: number
    height?: number
    hotX?: number
    hotY?: number
    bpp?: number
    mask?: Buffer
  }) => void
  onSessionInfo?: (reason: number, text: string) => void
  onShutdown?: (action: number) => void
  onUnknown?: (pduType2: number, length: number) => void
}

export type SlowpathResult = 'activated' | 'license-required' | 'none'

export function parseSlowpath(payload: Buffer, ev: SlowpathEvents): SlowpathResult {
  const r = new ByteReader(payload)
  const totalLength = r.u16()
  void totalLength
  const pduTypeRaw = r.u16()
  r.u16() // pduSource
  // Share Control Header 的 pduType 字段是 `type | 0x10`（低 4 位是 version 1），
  // 所以类型在**低 4 位**。写成 `(raw >> 4) & 0x0f` 会把
  // DEACTIVATE_ALL(0x16) 读成 DEMAND_ACTIVE(0x01)、把 DATA(0x17) 也读成 1 ——
  // 现象是"反应激活被当成长度不足的 Demand Active 抛错"。
  const pduType = pduTypeRaw & 0x0f

  switch (pduType) {
    case PDUTYPE.DEMAND_ACTIVE: {
      const shareId = r.u32()
      const lenSource = r.u16()
      const lenCombined = r.u16()
      r.skip(Math.min(lenSource, r.remaining))
      if (lenCombined < 4) return 'none'
      const numCaps = r.u16()
      r.u16() // pad2Octets
      const capsLength = Math.max(0, lenCombined - 4)
      const caps = r.bytes(Math.min(capsLength, r.remaining))
      void numCaps
      ev.onDemandActive(caps, shareId)
      return 'activated'
    }
    case PDUTYPE.DEACTIVATE_ALL: {
      ev.onDeactivate()
      return 'none'
    }
    case PDUTYPE.DATA: {
      return parseShareData(r, ev)
    }
    default:
      return 'none'
  }
}

function parseShareData(r: ByteReader, ev: SlowpathEvents): SlowpathResult {
  if (r.remaining < 12) return 'none'
  r.u32() // shareId
  r.u8() // pad1
  r.u8() // streamId
  const uncompressedLength = r.u16()
  const pduType2 = r.u8()
  const compressedType = r.u8()
  const compressedLength = r.u16()
  void compressedLength

  // RDP 6 压缩：声明时是 bulk 压缩，未实现 → 只能丢弃（画面会缺块但不崩）
  if (compressedType !== 0) {
    ev.onUnknown?.(pduType2 | 0x8000, uncompressedLength)
    return 'none'
  }

  switch (pduType2) {
    case PDUTYPE2.UPDATE: {
      const updateType = r.u16()
      if (updateType === UPDATE_TYPE.BITMAP) {
        // 已经读掉 updateType，矩形从下一个字节开始
        const rects = parseBitmapUpdate(r, false)
        const cmds: RdpFrameCommand[] = rects.map((rect) => ({
          k: 'bitmap' as const,
          x: rect.x,
          y: rect.y,
          w: rect.width,
          h: rect.height,
          bpp: rect.bitsPerPixel,
          bottomUp: true,
          compressed: rect.compressed,
          data: rect.data.toString('base64'),
        }))
        if (cmds.length > 0) {
          cmds.push({ k: 'end', t: Date.now() })
          ev.onFrame(cmds)
        }
      } else if (updateType === UPDATE_TYPE.ORDERS) {
        const cmds: RdpFrameCommand[] = []
        parseOrders(
          r,
          ev.orderState,
          (cmd) => cmds.push(cmd),
          (name, size) => ev.onUnknown?.(0x2000 + (size & 0xff), size),
        )
        if (cmds.length > 0) {
          cmds.push({ k: 'end', t: Date.now() })
          ev.onFrame(cmds)
        }
      } else if (updateType === UPDATE_TYPE.PALETTE) {
        r.u32() // pad
        const count = r.u16()
        const start = r.u16()
        const bytes = r.bytes(count * 3)
        ev.onFrame([{ k: 'palette', start, data: bytes.toString('base64') }, { k: 'end', t: Date.now() }])
      } else if (updateType === UPDATE_TYPE.SYNCHRONIZE) {
        // 服务端同步应答，无需处理
      } else {
        ev.onUnknown?.(updateType, uncompressedLength)
      }
      return 'none'
    }
    case PDUTYPE2.POINTER: {
      // 慢速路径指针：先有 2 字节 pad/updateType，然后与 fastpath 相同的结构
      const ptrType = r.u16()
      if (ptrType === 0) {
        // 隐藏
        ev.onPointer({ cacheIndex: -2 })
        return 'none'
      }
      if (ptrType === 0x7f00) {
        ev.onPointer({ cacheIndex: -3 })
        return 'none'
      }
      const cacheIndex = r.u16()
      const hotX = r.u16()
      const hotY = r.u16()
      const width = r.u16()
      const height = r.u16()
      const dataLen = r.u16()
      const maskLen = r.u16()
      const xor = r.bytes(Math.min(dataLen, r.remaining))
      let mask: Buffer | undefined
      if (maskLen > 0 && r.remaining >= maskLen) mask = r.bytes(maskLen)
      ev.onPointer({
        cacheIndex,
        hotX,
        hotY,
        width,
        height,
        bpp: width * height * 4 <= dataLen ? 32 : 1,
        data: xor,
        mask,
      })
      return 'none'
    }
    case PDUTYPE2.SAVE_SESSION_INFO: {
      // 登录成功/失败的提示（服务端在自动登录被拒时发这个）
      r.u32() // type
      if (r.remaining >= 4) r.u32() // length
      ev.onSessionInfo?.(0, '')
      return 'none'
    }
    case PDUTYPE2.SET_KEYBOARD_INDICATORS: {
      return 'none'
    }
    case PDUTYPE2.SHUTDOWN_REQUEST: {
      if (r.remaining >= 4) ev.onShutdown?.(r.u32())
      return 'none'
    }
    case PDUTYPE2.SUPPRESS_OUTPUT:
    case PDUTYPE2.PLAY_SOUND:
    // 服务端在激活握手尾声会发这几个：同步应答、控制授予、字体映射。
    // 它们对画面没有影响，但我们**必须认识**它们 —— 早先落到 default 分支被
    // 当成"未知类型"上报，日志里全是噪音，也掩盖了真正的未知 PDU。
    case PDUTYPE2.SYNCHRONIZE:
    case PDUTYPE2.CONTROL:
    case PDUTYPE2.FONT_MAP: {
      return 'none'
    }
    default: {
      // licensing 走的是 pduType2 = 0x??；只要不是已知类型就当 license 探测
      if (pduType2 !== 0) ev.onUnknown?.(pduType2, uncompressedLength)
      return 'none'
    }
  }
}
