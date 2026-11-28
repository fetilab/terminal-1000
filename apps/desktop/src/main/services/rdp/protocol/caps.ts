// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

/**
 * 能力集（Capability Sets，[MS-RDPBCGR] 2.2.7）。
 *
 * 这里是**客户端声明自己能干什么**的地方，服务端会据此决定发什么。
 * 声明了却不实现 = 收到看不懂的数据；不声明则服务端走保守路径（安全但带宽高）。
 * 所以每一项都要与解码器一一对应 —— 这份文件与渲染层的实现是同一份契约。
 *
 * 数值与结构对齐 FreeRDP `libfreerdp/core/capabilities.c`，不凭记忆写：
 * - `CAPSET_TYPE_*` 的编号在 0x0A 与 0x0C 之间跳过了 0x0B（Sound 才是 0x0C），
 *   所以 Input 是 0x0D、VirtualChannel 是 0x14 —— 按"顺序数"推会全错。
 * - 每个 capability set 的 `lengthCapability` **包含**那 4 字节的 type+length 头。
 * - BitmapCache 是 6 个 u32 pad + 3 组 (numEntries, cellSize)，没有第 4 组。
 */

import { ByteWriter } from './buffer'

/** CAPSET_TYPE（freeerdp/libfreerdp/core/capabilities.h） */
export const CAPSTYPE = {
  GENERAL: 0x0001,
  BITMAP: 0x0002,
  ORDER: 0x0003,
  BITMAP_CACHE: 0x0004,
  CONTROL: 0x0005,
  ACTIVATION: 0x0007,
  POINTER: 0x0008,
  SHARE: 0x0009,
  COLOR_CACHE: 0x000a,
  SOUND: 0x000c,
  INPUT: 0x000d,
  FONT: 0x000e,
  BRUSH: 0x000f,
  GLYPH_CACHE: 0x0010,
  OFFSCREEN_CACHE: 0x0011,
  BITMAP_CACHE_HOST_SUPPORT: 0x0012,
  BITMAP_CACHE_V2: 0x0013,
  VIRTUAL_CHANNEL: 0x0014,
  DRAW_NINE_GRID_CACHE: 0x0015,
  DRAW_GDI_PLUS: 0x0016,
  RAIL: 0x0017,
  WINDOW: 0x0018,
  COMP_DESK: 0x0019,
  MULTI_FRAGMENT_UPDATE: 0x001a,
  LARGE_POINTER: 0x001b,
  SURFACE_COMMANDS: 0x001c,
  BITMAP_CODECS: 0x001d,
  FRAME_ACKNOWLEDGE: 0x001e,
} as const

/** TS_GENERAL_CAPABILITYSET.protocolVersion 必须是 0x0200 */
export const CAPS_PROTOCOL_VERSION = 0x0200

/** osMajorType / osMinorType：Windows + Windows NT */
export const OS_MAJOR_WINDOWS = 0x0002
export const OS_MINOR_WINDOWS_NT = 0x0003

/** 通用能力 extraFlags */
export const GENERAL_EXTRA = {
  /** 允许服务端用 fastpath 输出（不声明则只能走慢速路径，带宽高但更简单） */
  FASTPATH_OUTPUT_SUPPORTED: 0x0001,
  LONG_CREDENTIALS_SUPPORTED: 0x0004,
  AUTORECONNECT_SUPPORTED: 0x0008,
  ENC_SALTED_CHECKSUM: 0x0010,
  /** 压缩位图不带 8 字节 TS_CD_HEADER（省 8 字节，但解析要看标志位区分） */
  NO_BITMAP_COMPRESSION_HDR: 0x0400,
} as const

/** orderFlags */
export const ORDERFLAGS = {
  NEGOTIATEORDERSUPPORT: 0x0002,
  ZEROBOUNDSDELTASSUPPORT: 0x0008,
  COLORINDEXSUPPORT: 0x0020,
  SOLIDPATTERNBRUSHONLY: 0x0040,
  ORDERFLAGS_EXTRA_FLAGS: 0x0080,
} as const

/**
 * orderSupport 索引（[MS-RDPEGDI] 2.2.2.1 TS_ORDER_ORDER）。
 *
 * 编码方式是「**每个 order 占一个字节**」，值为 1 表示支持 —— 这是 FreeRDP
 * (`settings.c` 里 `OrderSupport[NEG_MEMBLT_INDEX] = TRUE`) 与 rdesktop 的共同做法，
 * 虽然是 32 字节的"位图"名字，实际按字节下标寻址。
 */
export const ORDER_INDEX = {
  DSTBLT: 0x00,
  PATBLT: 0x01,
  SCRBLT: 0x02,
  MEMBLT: 0x03,
  MEM3BLT: 0x04,
  ATEXTOUT: 0x05,
  AEXTTEXTOUT: 0x06,
  DRAWNINEGRID: 0x07,
  LINETO: 0x08,
  MULTI_DRAWNINEGRID: 0x09,
  OPAQUE_RECT: 0x0a,
  SAVEBITMAP: 0x0b,
  WTEXTOUT: 0x0c,
  MEMBLT_V2: 0x0d,
  MEM3BLT_V2: 0x0e,
  MULTI_DSTBLT: 0x0f,
  MULTI_PATBLT: 0x10,
  MULTI_SCRBLT: 0x11,
  MULTI_OPAQUE_RECT: 0x12,
  FAST_INDEX: 0x13,
  POLYGON_SC: 0x14,
  POLYGON_CB: 0x15,
  POLYLINE: 0x16,
  FAST_GLYPH: 0x18,
  ELLIPSE_SC: 0x19,
  ELLIPSE_CB: 0x1a,
  GLYPH_INDEX: 0x1b,
} as const

/** 输入能力位（TS_INPUT_CAPABILITYSET.inputFlags） */
export const INPUT_FLAG = {
  SCANCODES: 0x0001,
  MOUSEX: 0x0002,
  MOUSEY: 0x0004,
  MOUSE_RELATIVE: 0x0008,
  /** 鼠标滚轮（垂直） */
  MOUSEWHEEL: 0x0010,
  /** 扩展鼠标键（button4/5 = 前进/后退） */
  MOUSE_HWHEEL: 0x0020,
  FASTPATH_INPUT: 0x0100,
  /** fastpath input v2（Unicode 走 fastpath 需要它） */
  FASTPATH_INPUT2: 0x0200,
  UNICODE: 0x0400,
  TSIME: 0x0800,
  MULTIFRAGMENTUPDATE: 0x4000,
  QOE_TIMESTAMPS: 0x0040,
} as const

/** 虚拟通道能力 flags */
export const VCCAPS = {
  SHOWPROTOCOLSTATUS: 0x00000001,
  SKIPCHANNELJOIN: 0x00000002,
} as const

// ---------------------------------------------------------------------------
// 编码
// ---------------------------------------------------------------------------

function capFinish(body: Buffer, type: number): Buffer {
  const w = new ByteWriter()
  w.u16(type)
  w.u16(body.length + 4) // lengthCapability 含头
  w.raw(body)
  return w.build()
}

export function encodeGeneralCapability(opts?: { extraFlags?: number }): Buffer {
  const extraFlags = opts?.extraFlags ?? GENERAL_EXTRA.FASTPATH_OUTPUT_SUPPORTED
  const w = new ByteWriter()
  w.u16(OS_MAJOR_WINDOWS) // osMajorType
  w.u16(OS_MINOR_WINDOWS_NT) // osMinorType
  w.u16(CAPS_PROTOCOL_VERSION) // protocolVersion
  w.u16(0) // pad2OctetsA
  w.u16(0) // generalCompressionTypes
  w.u16(extraFlags) // extraFlags
  w.u16(1) // updateCapabilityFlag
  w.u16(0) // remoteUnshareFlag
  w.u16(0) // generalCompressionLevel
  w.u8(1) // refreshRectSupport（我们实现了 Refresh Rect）
  w.u8(1) // suppressOutputSupport（我们实现了 Suppress Output）
  return capFinish(w.build(), CAPSTYPE.GENERAL)
}

export interface BitmapCaps {
  preferredBitsPerPixel: number
  desktopWidth: number
  desktopHeight: number
  desktopResizeFlag: boolean
  /**
   * 是否声明支持位图 RLE 压缩。默认开启。
   *
   * 两条解码路径都已实现：8/15/16/24bpp 走 interleaved RLE（[MS-RDPBCGR] 3.1.9.2），
   * 32bpp 压缩走 RDP 6.0 平面编码（[MS-RDPEGDI] 2.2.2.5）。
   * 两者都有单测，平面那条还拿了真实服务端的报文做断言。
   */
  bitmapCompression?: boolean
}

export function encodeBitmapCapability(c: BitmapCaps): Buffer {
  const w = new ByteWriter()
  w.u16(c.preferredBitsPerPixel) // preferredBitsPerPixel
  w.u16(1) // receive1BitPerPixel
  w.u16(1) // receive4BitsPerPixel
  w.u16(1) // receive8BitsPerPixel
  w.u16(c.desktopWidth) // desktopWidth
  w.u16(c.desktopHeight) // desktopHeight
  w.u16(0) // pad2Octets
  w.u16(c.desktopResizeFlag ? 1 : 0) // desktopResizeFlag
  w.u16(c.bitmapCompression === false ? 0 : 1) // bitmapCompressionFlag
  w.u8(0) // highColorFlags
  w.u8(0) // drawingFlags（不声明 YCoCg / alpha）
  w.u16(1) // multipleRectangleSupport
  w.u16(0) // pad2OctetsB
  return capFinish(w.build(), CAPSTYPE.BITMAP)
}

/**
 * Order 能力集。
 *
 * `orderSupport` 32 字节，每个 order 一个字节（1=支持）。**只声明真正实现的**：
 * 没声明的服务端会退化成位图更新，画面仍然正确，只是带宽高一些。
 */
export function encodeOrderCapability(opts: {
  orderSupport: Buffer
  orderFlags?: number
  desktopSaveSize?: number
  textANSICodePage?: number
}): Buffer {
  const w = new ByteWriter()
  const td = Buffer.alloc(16)
  td.write('T1000', 0, 'latin1')
  w.raw(td) // terminalDescriptor
  w.u32(0) // pad4OctetsA
  w.u16(1) // desktopSaveXGranularity
  w.u16(20) // desktopSaveYGranularity
  w.u16(0) // pad2OctetsA
  w.u16(1) // maximumOrderLevel
  w.u16(0) // numberFonts
  w.u16(
    opts.orderFlags ??
      (ORDERFLAGS.NEGOTIATEORDERSUPPORT |
        ORDERFLAGS.ZEROBOUNDSDELTASSUPPORT |
        ORDERFLAGS.COLORINDEXSUPPORT |
        ORDERFLAGS.ORDERFLAGS_EXTRA_FLAGS),
  ) // orderFlags
  const support = Buffer.alloc(32)
  opts.orderSupport.copy(support, 0, 0, Math.min(32, opts.orderSupport.length))
  w.raw(support) // orderSupport
  w.u16(0) // textFlags
  w.u16(0) // orderSupportExFlags
  w.u32(0) // pad4OctetsB
  w.u32(opts.desktopSaveSize ?? 230400) // desktopSaveSize（FreeRDP 用 230400）
  w.u16(0) // pad2OctetsC
  w.u16(0) // pad2OctetsD
  w.u16(opts.textANSICodePage ?? 0) // textANSICodePage
  w.u16(0) // pad2OctetsE
  return capFinish(w.build(), CAPSTYPE.ORDER)
}

/** Bitmap Cache：6 个 u32 pad + 3 组 (numEntries, cellSize) */
export function encodeBitmapCacheCapability(bpp: number): Buffer {
  const w = new ByteWriter()
  for (let i = 0; i < 6; i++) w.u32(0) // pad1..pad6
  const cell = (px: number): number => Math.min(0xffff, bpp * px)
  w.u16(200).u16(cell(256)) // 前面几档放小图块
  w.u16(600).u16(cell(1024))
  w.u16(1000).u16(cell(4096))
  return capFinish(w.build(), CAPSTYPE.BITMAP_CACHE)
}

export function encodePointerCapability(colorPointerCacheSize: number, pointerCacheSize: number): Buffer {
  const w = new ByteWriter()
  w.u16(1) // colorPointerFlag（规范说恒为 TRUE）
  w.u16(colorPointerCacheSize)
  w.u16(pointerCacheSize)
  return capFinish(w.build(), CAPSTYPE.POINTER)
}

export function encodeInputCapability(flags: number, keyboardLayout: number): Buffer {
  const w = new ByteWriter()
  w.u16(flags) // inputFlags
  w.u16(0) // pad2OctetsA
  w.u32(keyboardLayout) // keyboardLayout
  w.u32(4) // keyboardType（IBM 增强 101/102）
  w.u32(0) // keyboardSubType
  w.u32(12) // keyboardFunctionKey
  w.raw(Buffer.alloc(64)) // imeFileName
  return capFinish(w.build(), CAPSTYPE.INPUT)
}

export function encodeVirtualChannelCapability(flags: number, chunkSize = 1600): Buffer {
  const w = new ByteWriter()
  w.u32(flags) // flags
  w.u32(chunkSize) // VCChunkSize
  return capFinish(w.build(), CAPSTYPE.VIRTUAL_CHANNEL)
}

/**
 * 我们声明的 order 支持（与 `protocol/orders.ts` 的解析表一一对应）。
 *
 * **不含 MEMBLT**：它是"从位图缓存里回放"，需要先实现位图缓存（Cache Bitmap
 * 二级 order + 缓存条目存储）。不声明时服务端会把该位图直接作为位图更新发过来，
 * 画面完全一致，只是字节多一些。等缓存做完了再打开。
 */
export function defaultOrderSupport(): Buffer {
  const b = Buffer.alloc(32)
  for (const idx of [
    ORDER_INDEX.DSTBLT,
    ORDER_INDEX.PATBLT,
    ORDER_INDEX.SCRBLT,
    ORDER_INDEX.OPAQUE_RECT,
    ORDER_INDEX.MULTI_DSTBLT,
    ORDER_INDEX.MULTI_SCRBLT,
    ORDER_INDEX.MULTI_OPAQUE_RECT,
  ]) {
    b[idx] = 1
  }
  return b
}

export interface ClientCapabilityOptions {
  width: number
  height: number
  colorDepth: number
  keyboardLayout: number
  /** 传空 Buffer 表示"什么 order 都不声明"，只走位图更新（排障用） */
  orderSupport?: Buffer
  /** 是否声明 fastpath 输出（服务端用 fastpath 发包，带宽更低） */
  fastpathOutput?: boolean
  /** 是否声明位图 RLE 压缩（见 `BitmapCaps.bitmapCompression`） */
  bitmapCompression?: boolean
  pointerCacheSize?: number
}

/** 组装 Confirm Active 里的整套能力集 */
export function encodeClientCapabilities(o: ClientCapabilityOptions): Buffer {
  const orderSupport = o.orderSupport ?? defaultOrderSupport()
  const extraFlags = o.fastpathOutput === false ? 0 : GENERAL_EXTRA.FASTPATH_OUTPUT_SUPPORTED
  return Buffer.concat([
    encodeGeneralCapability({ extraFlags }),
    encodeBitmapCapability({
      preferredBitsPerPixel: o.colorDepth,
      desktopWidth: o.width,
      desktopHeight: o.height,
      desktopResizeFlag: true,
      bitmapCompression: o.bitmapCompression !== false,
    }),
    encodeOrderCapability({ orderSupport }),
    encodeBitmapCacheCapability(Math.ceil(o.colorDepth / 8)),
    encodePointerCapability(o.pointerCacheSize ?? 25, o.pointerCacheSize ?? 25),
    encodeInputCapability(
      INPUT_FLAG.SCANCODES |
        INPUT_FLAG.MOUSEX |
        INPUT_FLAG.MOUSEY |
        INPUT_FLAG.MOUSEWHEEL |
        INPUT_FLAG.MOUSE_HWHEEL |
        INPUT_FLAG.FASTPATH_INPUT |
        INPUT_FLAG.FASTPATH_INPUT2 |
        INPUT_FLAG.UNICODE |
        INPUT_FLAG.MULTIFRAGMENTUPDATE,
      o.keyboardLayout,
    ),
    encodeVirtualChannelCapability(VCCAPS.SHOWPROTOCOLSTATUS, 1600),
  ])
}

/** 能力集个数（Confirm Active 的 numberCapabilities 必须是它的精确值） */
export const CLIENT_CAPABILITY_COUNT = 7

// ---------------------------------------------------------------------------
// 解析服务端能力集（Demand Active 里带的是一串 TS_CAPS_SET）
// ---------------------------------------------------------------------------

export interface ServerCaps {
  /** 服务端桌面尺寸（可能与我们请求的不同） */
  desktopWidth: number
  desktopHeight: number
  colorDepth: number
  /** 服务端是否用 RLE 压缩位图 */
  bitmapCompression: boolean
  multipleRectangleSupport: boolean
  /** 服务端支持的输入标志（决定能不能发 unicode / fastpath） */
  inputFlags: number
  /** 服务端 order 支持 */
  orderSupport: Buffer
  /** 服务端声明的虚拟通道 flags（SKIPCHANNELJOIN 等） */
  vcFlags: number
  /** 服务端要求的指针缓存大小 */
  pointerCacheSize: number
  colorPointerCacheSize: number
  /** 原始能力集类型列表（诊断/日志用） */
  types: number[]
}

/** 解析 Demand Active 中的能力集串 */
export function parseServerCapabilities(buf: Buffer): ServerCaps {
  const out: ServerCaps = {
    desktopWidth: 0,
    desktopHeight: 0,
    colorDepth: 0,
    bitmapCompression: false,
    multipleRectangleSupport: false,
    inputFlags: 0,
    orderSupport: Buffer.alloc(32),
    vcFlags: 0,
    pointerCacheSize: 0,
    colorPointerCacheSize: 0,
    types: [],
  }
  let pos = 0
  while (pos + 4 <= buf.length) {
    const type = buf.readUInt16LE(pos)
    const len = buf.readUInt16LE(pos + 2)
    if (len < 4 || pos + len > buf.length) break
    const body = buf.subarray(pos + 4, pos + len)
    out.types.push(type)
    switch (type) {
      case CAPSTYPE.BITMAP:
        if (body.length >= 22) {
          out.colorDepth = body.readUInt16LE(0)
          out.desktopWidth = body.readUInt16LE(8)
          out.desktopHeight = body.readUInt16LE(10)
          out.bitmapCompression = body.readUInt16LE(16) !== 0
          out.multipleRectangleSupport = body.readUInt16LE(20) !== 0
        }
        break
      case CAPSTYPE.INPUT:
        if (body.length >= 2) out.inputFlags = body.readUInt16LE(0)
        break
      case CAPSTYPE.ORDER:
        // orderSupport 紧跟在 terminalDescriptor(16)+pad4(4)+4×2+orderFlags(2) = 32 之后
        if (body.length >= 32 + 32) out.orderSupport = Buffer.from(body.subarray(32, 64))
        break
      case CAPSTYPE.VIRTUAL_CHANNEL:
        if (body.length >= 4) out.vcFlags = body.readUInt32LE(0)
        break
      case CAPSTYPE.POINTER:
        if (body.length >= 6) {
          out.colorPointerCacheSize = body.readUInt16LE(2)
          out.pointerCacheSize = body.readUInt16LE(4)
        }
        break
      default:
        break
    }
    pos += len
  }
  return out
}
