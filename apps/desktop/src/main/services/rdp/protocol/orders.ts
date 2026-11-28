// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

/**
 * 绘图指令（orders）解析（[MS-RDPEGDI] 2.2.2）。
 *
 * ## 为什么必须实现
 * 现代服务端（Windows 8+ 尤其明显）把大量绘制放进 order 而不发位图：
 * 滚动、窗口拖动、背景填充、控件的纯色块全是 order。只声明位图更新的客户端
 * 会看到**大片不刷新的旧内容**。所以 order 是"画面正确"的必要条件，不是优化。
 *
 * ## 声明的策略
 * `orderSupport` 只开**真正实现**的五类（见 `caps.ts defaultOrderSupport`）：
 * DSTBLT / PATBLT / SCRBLT / OPAQUERECT / MEMBLT 之外的 MULTI_* 变体。
 * 字形（GLYPH_INDEX）、线段/多边形/椭圆、九宫格都**不声明** ——
 * 服务端会退化成位图更新，画面依然正确，只是字节多一点。
 * 这比"解析了但画错"好得多：错一个字节，整条 order 流会全部错位。
 *
 * ## 三个必须记住的编码规则
 *
 * 1. **字段是增量传送的**：`fieldFlags` 里没置位的字段表示"值没变"，
 *    必须沿用**上一次该 order 类型**的值（不是上一次任意 order 的值）。
 *    初值全为 0。所以解析器必须持有跨 PDU 的状态。
 *
 * 2. **`fieldFlags` 的零字节是从尾部省的**：字段多到需要 2 字节 flags 时，
 *    高位字节全 0 就不发（`controlFlags & 0x40` 标记，省 1 个），
 *    两个都 0 就都不发（`0x80` 标记，省 2 个）。
 *    例（[MS-RDPEGDI] 2.2.2.2.1.1.2 的原文例子）：9 个字段的 order，
 *    线上只带 1 个 flags 字节 `0x20`，且 `controlFlags` 里有 `0x40`。
 *
 * 3. **Coord Field 只有两种宽度**（[MS-RDPEGDI] 2.2.2.2.1.1.1.1）：
 *    - `controlFlags & 0x10`（TS_DELTA_COORDINATES）→ **1 字节有符号增量**
 *    - 否则 → **2 字节有符号绝对值**
 *    注意这跟"Delta-Encoded Rectangles"（CodedDeltaList 里那种 0x80 前缀的
 *    变长编码）**不是一回事**，混用会把坐标解成天文数字。
 */

import { ByteReader } from './buffer'
import type {
  DstBltCommand,
  MemBltCommand,
  PatBltCommand,
  ScrBltCommand,
  SolidRectCommand,
} from '@t1000/shared'

/** PRIMARY_DRAWING_ORDER.controlFlags（[MS-RDPEGDI] 2.2.2.2.1.1.2） */
const FLAG = {
  STANDARD: 0x01,
  SECONDARY: 0x02,
  BOUNDS: 0x04,
  TYPE_CHANGE: 0x08,
  DELTA_COORDS: 0x10,
  ZERO_BOUNDS_DELTAS: 0x20,
  /** fieldFlags 的高位字节为 0 且未发送（省 1 字节） */
  ZERO_FIELD_BYTE_BIT0: 0x40,
  /** fieldFlags 的两个字节都为 0 且都未发送（省 2 字节） */
  ZERO_FIELD_BYTE_BIT1: 0x80,
} as const

/** 字段编码种类 */
type FieldKind =
  | 'coord'
  | 'u8'
  | 'u16'
  /** Generic Color（3 字节，顺序 R,G,B） */
  | 'bgr'
  /** BrushExtra：图案笔刷的 7 字节补充数据（只声明纯色笔刷时不会出现） */
  | 'brush'
  /** nDeltaEntries + CodedDeltaList 合体（MULTI_* 专用） */
  | 'deltas'

interface OrderSpec {
  name: string
  /** 该 order 的 fieldFlags 占几个字节（规范里叫 "Number of field encoding bytes"） */
  fieldBytes: number
  fields: FieldKind[]
}

/**
 * 我们声明支持的 primary order。
 *
 * 每个条目的字段顺序**必须**与规范一致 —— fieldFlags 的位序就是按这个顺序排的，
 * 顺序错一位，后面所有字段都会读错。
 */
export const PRIMARY_ORDERS: Record<number, OrderSpec> = {
  // 5 字段：nLeftRect, nTopRect, nWidth, nHeight, bRop
  0x00: { name: 'DSTBLT', fieldBytes: 1, fields: ['coord', 'coord', 'coord', 'coord', 'u8'] },
  // 12 字段：… bRop, BackColor, ForeColor, BrushOrgX, BrushOrgY, BrushStyle, BrushHatch, BrushExtra
  0x01: {
    name: 'PATBLT',
    fieldBytes: 2,
    fields: ['coord', 'coord', 'coord', 'coord', 'u8', 'bgr', 'bgr', 'u8', 'u8', 'u8', 'u8', 'brush'],
  },
  // 7 字段：… bRop, nXSrc, nYSrc
  0x02: {
    name: 'SCRBLT',
    fieldBytes: 1,
    fields: ['coord', 'coord', 'coord', 'coord', 'u8', 'coord', 'coord'],
  },
  // 7 字段：nLeftRect, nTopRect, nWidth, nHeight, RedOrPaletteIndex, Green, Blue
  0x0a: {
    name: 'OPAQUERECT',
    fieldBytes: 1,
    fields: ['coord', 'coord', 'coord', 'coord', 'u8', 'u8', 'u8'],
  },
  // 9 字段：cacheId, nLeftRect..nHeight, bRop, nXSrc, nYSrc, cacheIndex
  0x0d: {
    name: 'MEMBLT',
    fieldBytes: 2,
    fields: ['u16', 'coord', 'coord', 'coord', 'coord', 'u8', 'coord', 'coord', 'u16'],
  },
  // 7 字段：nLeftRect, nTopRect, nWidth, nHeight, bRop, nDeltaEntries, CodedDeltaList
  0x0f: {
    name: 'MULTI_DSTBLT',
    fieldBytes: 1,
    fields: ['coord', 'coord', 'coord', 'coord', 'u8', 'deltas'],
  },
  // 9 字段：… bRop, nXSrc, nYSrc, nDeltaEntries, CodedDeltaList
  0x11: {
    name: 'MULTI_SCRBLT',
    fieldBytes: 2,
    fields: ['coord', 'coord', 'coord', 'coord', 'u8', 'coord', 'coord', 'deltas'],
  },
  // 9 字段：… RedOrPaletteIndex, Green, Blue, nDeltaEntries, CodedDeltaList
  0x12: {
    name: 'MULTI_OPAQUERECT',
    fieldBytes: 2,
    fields: ['coord', 'coord', 'coord', 'coord', 'u8', 'u8', 'u8', 'deltas'],
  },
}

/** 一个矩形 */
export interface OrderRect {
  x: number
  y: number
  w: number
  h: number
}

export interface OrderState {
  /** 每个 order 类型上一次的字段值（下标与 fields 对应；deltas 不参与） */
  values: Map<number, number[]>
  /** 上一次的 orderType（`controlFlags` 没有 TS_TYPE_CHANGE 时沿用） */
  lastType: number
  /** 跨 order 的边界矩形（left, top, right, bottom），初值全 0 */
  bounds: [number, number, number, number]
}

export function createOrderState(): OrderState {
  return { values: new Map(), lastType: -1, bounds: [0, 0, 0, 0] }
}

export type OrderCommand =
  | DstBltCommand
  | ScrBltCommand
  | PatBltCommand
  | SolidRectCommand
  | MemBltCommand

/** 帧命令出口 */
export type OrderSink = (cmd: OrderCommand) => void
/** 无法渲染的 order（未声明/未实现），只用于诊断 */
export type OrderUnknown = (name: string, orderType: number) => void

/**
 * 解析一个 ORDERS 更新的主体。
 *
 * 调用方传入的是**已经切好的 update 数据**（fastpath 的 update body / 慢速路径的
 * UPDATE 负载），所以即使这里解析出错，外层字节流也不会失步 —— 最坏结果只是
 * 这一屏的这一小块不更新（下一帧会补），不会把连接搞死。这一点很关键：
 * order 解析是"可失败的"，位图/流解析是不可失败的。
 */
export function parseOrders(
  data: ByteReader,
  state: OrderState,
  sink: OrderSink,
  onUnknown?: OrderUnknown,
): void {
  try {
    parseOrdersInner(data, state, sink, onUnknown)
  } catch {
    // 数据被截断（或服务端发了长度不符的 order）：**只丢这一次更新**。
    // 调用方给的是已切好的 update 数据，所以外层字节流不会失步 ——
    // 下一帧服务端会补这块区域。这里绝不能把异常抛给连接层。
    onUnknown?.('TRUNCATED', -1)
  }
}

function parseOrdersInner(
  data: ByteReader,
  state: OrderState,
  sink: OrderSink,
  onUnknown?: OrderUnknown,
): void {
  const numberOrders = data.u16()
  data.u16() // pad2Octets
  for (let i = 0; i < numberOrders; i += 1) {
    if (data.remaining <= 0) return
    const flags = data.u8()
    if ((flags & FLAG.STANDARD) !== 0) {
      if (!primaryOrder(data, state, flags, sink, onUnknown)) return
    } else if ((flags & FLAG.SECONDARY) !== 0) {
      // 我们没声明任何需要 secondary order 的能力（位图缓存/字形/笔刷），
      // 收到说明是服务端越权发包；直接放弃后续 order（本帧这部分不更新）。
      onUnknown?.('SECONDARY', flags)
      return
    } else {
      onUnknown?.(`BAD-FLAGS-0x${flags.toString(16)}`, flags)
      return
    }
  }
}

/** 解析一个 primary order，返回 false 表示数据不可信、应停止 */
function primaryOrder(
  data: ByteReader,
  state: OrderState,
  flags: number,
  sink: OrderSink,
  onUnknown?: OrderUnknown,
): boolean {
  let orderType = state.lastType
  if ((flags & FLAG.TYPE_CHANGE) !== 0) {
    orderType = data.u8()
    state.lastType = orderType
  }
  if (orderType < 0) return false
  const spec = PRIMARY_ORDERS[orderType]
  if (!spec) {
    // 未声明的 order 却收到了 —— 无法知道它的字节长度，只能停在这里
    onUnknown?.(`order-0x${orderType.toString(16)}`, orderType)
    return false
  }

  // ---- fieldFlags：可能 1 字节、2 字节，也可能完全省略（末尾的 0 字节不发）
  const omitted =
    ((flags & FLAG.ZERO_FIELD_BYTE_BIT0) !== 0 ? 1 : 0) +
    ((flags & FLAG.ZERO_FIELD_BYTE_BIT1) !== 0 ? 2 : 0)
  const present = Math.max(0, spec.fieldBytes - omitted)
  let fieldFlags = 0
  for (let i = 0; i < present; i += 1) fieldFlags |= data.u8() << (8 * i)

  // ---- bounds：有 TS_BOUNDS 且不是"沿用上次"时才在流里
  if ((flags & FLAG.BOUNDS) !== 0 && (flags & FLAG.ZERO_BOUNDS_DELTAS) === 0) {
    readBounds(data, state.bounds)
  }

  // ---- 字段
  const prev = state.values.get(orderType) ?? new Array<number>(spec.fields.length).fill(0)
  const next = prev.slice()
  const deltaCoords = (flags & FLAG.DELTA_COORDS) !== 0
  const rects: OrderRect[] = []

  for (let i = 0; i < spec.fields.length; i += 1) {
    const kind = spec.fields[i] as FieldKind
    const bit = 1 << i
    const isPresent = (fieldFlags & bit) !== 0
    switch (kind) {
      case 'coord': {
        if (!isPresent) break
        // 增量模式下字段是相对"上一次该字段的值"的偏移
        next[i] = deltaCoords ? (prev[i] as number) + data.i8() : data.i16()
        break
      }
      case 'u8': {
        if (isPresent) next[i] = data.u8()
        break
      }
      case 'u16': {
        if (isPresent) next[i] = data.u16()
        break
      }
      case 'bgr': {
        if (isPresent) {
          const r = data.u8()
          const g = data.u8()
          const b = data.u8()
          next[i] = (r << 16) | (g << 8) | b
        }
        break
      }
      case 'brush': {
        // BrushExtra 只在 BS_PATTERN 时出现，固定 7 字节
        if (isPresent) data.bytes(7)
        break
      }
      case 'deltas': {
        // nDeltaEntries 与其后的 CodedDeltaList 是同一位控制的两段，绑在一起读。
        //
        // CodedDeltaList 不是裸的 Delta-Encoded Rectangles，它外面还套了一层
        // **Two-Byte Header Variable Field**（[MS-RDPEGDI] 2.2.2.2.1.1.1.3）：
        // 前 2 字节是小端的 cbData，后面才是数据。漏读这 2 字节会让 zeroBits
        // 整体错位 2 字节 —— 表现为"矩形全部乱飞、尺寸为 0"。
        if (isPresent) {
          const n = data.u8()
          const cbData = data.u16()
          const body = data.bytes(Math.min(cbData, data.remaining))
          rects.push(...readDeltaRects(new ByteReader(body), n))
        }
        break
      }
      default:
        break
    }
  }
  state.values.set(orderType, next)

  emit(spec.name, next, rects, sink, onUnknown)
  return true
}

/** 边界矩形：1 字节描述符 + 若干个 2 字节值或 1 字节增量 */
function readBounds(data: ByteReader, bounds: [number, number, number, number]): void {
  const desc = data.u8()
  for (let i = 0; i < 4; i += 1) {
    const absBit = 1 << i
    const deltaBit = 0x10 << i
    if ((desc & deltaBit) !== 0) bounds[i] = (bounds[i] as number) + data.i8()
    else if ((desc & absBit) !== 0) bounds[i] = data.u16()
    // 两位都没置位 = 沿用上一次的值
  }
}

/**
 * Delta-Encoded Rectangles（[MS-RDPEGDI] 2.2.2.2.1.1.1.5）。
 *
 * 格式：`((n*4)+7)/8` 字节的 zeroBits（**高位在前**，逐字节从 bit7 开始），
 * 每个"非零"坐标再跟一个变长增量：
 * - 首字节高位为 0 → 该字节即增量（0..127）
 * - 首字节高位为 1 → 两字节，值 = `((b0 & 0x7f) << 8) | b1`，按 15 位有符号扩展
 *
 * 矩形是从 (0,0,0,0) 开始**逐个累加**的（每个矩形相对上一个）。
 */
function readDeltaRects(data: ByteReader, count: number): OrderRect[] {
  const out: OrderRect[] = []
  if (count <= 0) return out
  const zeroBytes = data.bytes(Math.ceil((count * 4) / 8))
  const isZero = (i: number): boolean => {
    const byte = zeroBytes[i >> 3] ?? 0
    return (byte & (0x80 >> (i & 7))) !== 0
  }
  let left = 0
  let top = 0
  let w = 0
  let h = 0
  let bit = 0
  for (let i = 0; i < count; i += 1) {
    if (!isZero(bit)) left += readDeltaValue(data)
    bit += 1
    if (!isZero(bit)) top += readDeltaValue(data)
    bit += 1
    // 宽高是**绝对值**，不累加（左/上是累加的）。这点从 [MS-RDPEGDI] 4.1.6
    // 的样例能直接读出来：第 2 个矩形的 Delta Width 是 1，得出的宽度就是 1，
    // 不是 241+1。写成累加会让每个后续矩形越来越宽，最终糊成一片。
    if (!isZero(bit)) w = readDeltaValue(data)
    bit += 1
    if (!isZero(bit)) h = readDeltaValue(data)
    bit += 1
    out.push({ x: left, y: top, w, h })
  }
  return out
}

/** Delta-Encoded Rectangles 里的单个变长有符号值 */
function readDeltaValue(data: ByteReader): number {
  const b0 = data.u8()
  if ((b0 & 0x80) === 0) return b0
  const v = ((b0 & 0x7f) << 8) | data.u8()
  return v >= 0x4000 ? v - 0x8000 : v
}

/** 把字段值翻译成帧命令 */
function emit(
  name: string,
  v: number[],
  rects: OrderRect[],
  sink: OrderSink,
  onUnknown?: OrderUnknown,
): void {
  const [left, top, width, height] = v as [number, number, number, number]
  switch (name) {
    case 'DSTBLT': {
      // dst-only rop：没有源，最常见的用途是反色（选中虚线框）与填黑/填白
      sink({ k: 'dstblt', x: left, y: top, w: width, h: height, rop: (v[4] as number) ?? 0 })
      break
    }
    case 'SCRBLT': {
      sink({
        k: 'scrblt',
        x: left,
        y: top,
        w: width,
        h: height,
        srcX: (v[5] as number) ?? 0,
        srcY: (v[6] as number) ?? 0,
        rop: (v[4] as number) ?? 0,
      })
      break
    }
    case 'PATBLT': {
      // 只声明了 SOLIDPATTERNBRUSHONLY，所以图案就是 ForeColor
      sink({
        k: 'patblt',
        x: left,
        y: top,
        w: width,
        h: height,
        color: (v[6] as number) ?? 0,
        rop: (v[4] as number) ?? 0,
      })
      break
    }
    case 'OPAQUERECT': {
      sink({
        k: 'solidrect',
        x: left,
        y: top,
        w: width,
        h: height,
        color: ((v[4] as number) << 16) | ((v[5] as number) << 8) | ((v[6] as number) ?? 0),
      })
      break
    }
    case 'MEMBLT': {
      // MEMBLT 的字段比别的 order**多一个前导 cacheId**，所以坐标不是 v[0..3]
      const cacheId = v[0] ?? 0
      sink({
        k: 'memblt',
        // cacheId 高字节是颜色表项、低字节是缓存 ID
        cacheId: cacheId & 0xff,
        cacheIndex: (v[8] as number) ?? 0,
        x: (v[1] as number) ?? 0,
        y: (v[2] as number) ?? 0,
        w: (v[3] as number) ?? 0,
        h: (v[4] as number) ?? 0,
        srcX: (v[6] as number) ?? 0,
        // nYSrc 是**反的**：实际 y = (源位图高度 - 目标高度) - nYSrc，
        // 源位图高度渲染层才知道，所以把原始值传下去由它换算
        srcY: (v[7] as number) ?? 0,
        rop: (v[5] as number) ?? 0,
      })
      break
    }
    case 'MULTI_DSTBLT': {
      const rop = (v[4] as number) ?? 0
      for (const r of rects) sink({ k: 'dstblt', x: r.x, y: r.y, w: r.w, h: r.h, rop })
      break
    }
    case 'MULTI_SCRBLT': {
      const rop = (v[4] as number) ?? 0
      const srcX = (v[5] as number) ?? 0
      const srcY = (v[6] as number) ?? 0
      for (const r of rects) {
        sink({ k: 'scrblt', x: r.x, y: r.y, w: r.w, h: r.h, srcX, srcY, rop })
      }
      break
    }
    case 'MULTI_OPAQUERECT': {
      const color = ((v[4] as number) << 16) | ((v[5] as number) << 8) | ((v[6] as number) ?? 0)
      for (const r of rects) sink({ k: 'solidrect', x: r.x, y: r.y, w: r.w, h: r.h, color })
      break
    }
    default:
      onUnknown?.(name, -1)
      break
  }
}
