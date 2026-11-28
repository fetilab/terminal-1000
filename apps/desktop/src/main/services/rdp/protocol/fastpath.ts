// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

/**
 * Fastpath 输出解析（[MS-RDPBCGR] 2.2.9）。
 *
 * 结构（逐层）：
 * ```
 * fpOutputHeader (1B): action(2b) | numberEvents(4b, 常为 0) | secFlags(2b)
 * per-length        : 整个 PDU 的字节数（1 或 2 字节）
 * 若干个 update:
 *   updateHeader (1B): updateCode(4b) | fragmentation(2b) | compression(2b)
 *   [compressionFlags (1B)]   仅 compression != 0
 *   size (2B LE)              该 update 的数据长度
 *   data (size 字节)
 * ```
 *
 * 注意 `numberEvents` 在输出方向基本不用（我们按长度读到底），这是 RDP 的历史包袱：
 * 输入方向的同一个字段才参与计数。
 */

import { ByteReader } from './buffer'
import { parseBitmapUpdate } from './bitmap'
import { parseOrders, type OrderState } from './orders'
import type { RdpFrameCommand } from '@t1000/shared'

export const FP_UPDATE = {
  ORDERS: 0x0,
  BITMAP: 0x1,
  PALETTE: 0x2,
  SYNCHRONIZE: 0x3,
  SURFCMDS: 0x4,
  PTR_NULL: 0x5,
  PTR_DEFAULT: 0x6,
  PTR_POSITION: 0x8,
  COLOR_POINTER: 0x9,
  CACHED_POINTER: 0xa,
  POINTER: 0xb,
  LARGE_POINTER: 0xc,
} as const

export interface FastpathHandlers {
  /** order 解析需要跨 PDU 状态（字段是增量传送的），由连接持有 */
  orderState: OrderState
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
  /** 未实现/未知的 update 类型（只报一次，用于诊断） */
  onUnknown?: (code: number, size: number) => void
}

export interface FastpathResult {
  /** 消费掉的字节数；0 表示数据还不够一个完整 PDU */
  consumed: number
}

/**
 * 从流缓冲里切一个 fastpath PDU 并处理。
 *
 * 返回 0 表示"数据不足，等更多字节"。**绝不能在有半包时消费部分字节**，
 * 否则后面的流会永久错位（表现为画面撕裂 + 之后再也对不上）。
 */
export function parseFastpath(buffer: Buffer, h: FastpathHandlers): FastpathResult {
  if (buffer.length < 3) return { consumed: 0 }
  const header = buffer[0] as number
  // action 低 2 位：0 = fastpath。其它值说明不是 fastpath（调用方应另行处理）
  if ((header & 0x03) !== 0) return { consumed: 0 }
  const secFlags = (header & 0xc0) >> 6
  if (secFlags !== 0) {
    // TLS 通道下不该出现 RDP 层加密；出现说明服务端仍启用标准安全层，我们没实现
    throw new Error('收到 RDP 层加密的 fastpath 数据（需要标准 RDP 安全层，本客户端未启用）')
  }

  let pos = 1
  const b1 = buffer[pos] as number
  let total: number
  if ((b1 & 0x80) !== 0) {
    if (buffer.length < pos + 2) return { consumed: 0 }
    total = ((b1 & 0x7f) << 8) | (buffer[pos + 1] as number)
    pos += 2
  } else {
    total = b1
    pos += 1
  }
  if (total < pos + 1) return { consumed: 0 }
  if (buffer.length < total) return { consumed: 0 }

  const end = total
  const cmds: RdpFrameCommand[] = []

  while (pos + 1 <= end) {
    const updateHeader = buffer[pos] as number
    pos += 1
    const updateCode = updateHeader & 0x0f
    const fragmentation = (updateHeader >> 4) & 0x03
    const compression = (updateHeader >> 6) & 0x03
    if (compression !== 0) pos += 1 // compressionFlags
    if (pos + 2 > end) break
    const size = buffer.readUInt16LE(pos)
    pos += 2
    if (pos + size > end) {
      // 数据不完整：不能只处理一半，整个 PDU 丢掉（下一帧会重发该区域）
      break
    }
    const body = buffer.subarray(pos, pos + size)
    pos += size

    if (fragmentation !== 0) {
      // 分片在真实桌面里极少见（大位图才可能），先跳过以免错乱；服务端见我们
      // 声明了 MultifragMaxRequestSize 会尽量不分片。
      h.onUnknown?.(0x1000 + updateCode, size)
      continue
    }

    const r = new ByteReader(body)
    switch (updateCode) {
      case FP_UPDATE.ORDERS: {
        // 绘图指令：填充/滚动/窗口拖动/纯色矩形。服务端把大量"没有位图"的绘制
        // 放在这里，不解析就会出现"大片不刷新的旧内容"。
        parseOrders(
          r,
          h.orderState,
          (cmd) => cmds.push(cmd),
          (name, size) => h.onUnknown?.(0x2000 + (size & 0xff), size),
        )
        break
      }
      case FP_UPDATE.BITMAP: {
        const rects = parseBitmapUpdate(r, true)
        for (const rect of rects) {
          cmds.push({
            k: 'bitmap',
            x: rect.x,
            y: rect.y,
            w: rect.width,
            h: rect.height,
            bpp: rect.bitsPerPixel,
            bottomUp: true,
            compressed: rect.compressed,
            data: rect.data.toString('base64'),
          })
        }
        break
      }
      case FP_UPDATE.PALETTE: {
        const pad = r.u32()
        void pad
        const count = r.u16()
        const start = r.u16()
        const bytes = r.bytes(count * 3)
        cmds.push({ k: 'palette', start, data: bytes.toString('base64') })
        break
      }
      case FP_UPDATE.SYNCHRONIZE: {
        // action(2) + 4 字节保留
        break
      }
      case FP_UPDATE.PTR_POSITION: {
        const x = r.u16()
        const y = r.u16()
        h.onPointer({ cacheIndex: -1, hotX: x, hotY: y })
        break
      }
      case FP_UPDATE.PTR_NULL: {
        h.onPointer({ cacheIndex: -2 })
        break
      }
      case FP_UPDATE.PTR_DEFAULT: {
        h.onPointer({ cacheIndex: -3 })
        break
      }
      case FP_UPDATE.CACHED_POINTER: {
        const cacheIndex = r.u16()
        h.onPointer({ cacheIndex })
        break
      }
      case FP_UPDATE.COLOR_POINTER:
      case FP_UPDATE.POINTER:
      case FP_UPDATE.LARGE_POINTER: {
        const p = parseColorPointer(r)
        if (p) h.onPointer(p)
        break
      }
      default:
        h.onUnknown?.(updateCode, size)
        break
    }
  }

  if (cmds.length > 0) {
    cmds.push({ k: 'end', t: Date.now() })
    h.onFrame(cmds)
  }
  return { consumed: total }
}

/** 彩色/单色指针（[MS-RDPBCGR] 2.2.9.1.1.4.4） */
function parseColorPointer(r: ByteReader): {
  cacheIndex: number
  data?: Buffer
  width?: number
  height?: number
  hotX?: number
  hotY?: number
  bpp?: number
  mask?: Buffer
} | null {
  try {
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
    // dataLen == width*height*4 → 32bpp XOR 掩码（含 alpha）；否则是 1bpp 单色
    const bpp = width > 0 && height > 0 && dataLen >= width * height * 4 ? 32 : 1
    return { cacheIndex, hotX, hotY, width, height, bpp, data: xor, mask }
  } catch {
    return null
  }
}
