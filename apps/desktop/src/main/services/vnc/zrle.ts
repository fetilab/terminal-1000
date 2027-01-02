// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

/**
 * ZRLE（RFC 6143 §7.7.6）解码器：**纯同步实现，不依赖 node:zlib 的一次性解压**。
 *
 * 为什么不能直接 `inflateSync`：
 * TigerVNC / RealVNC 按规范在整条 RFB 连接上复用**同一个 zlib 流**，
 * 每个 ZRLE 矩形只做一次 Z_SYNC_FLUSH（在字节边界结束块，但不结束流）。
 * 后续矩形是同一个 DEFLATE 流的延续，可能回指前面矩形写进 32KB 窗口的数据。
 * Node 的 `inflateSync` 只接受完整 zlib 流，`_processChunk` 又会在一次调用后关闭句柄，
 * 因此这里自带一个支持跨块保持窗口的 DEFLATE 解码器（stored / fixed / dynamic Huffman）。
 *
 * 约定：
 * - 当前像素格式统一为 PREFERRED_PIXEL_FORMAT（32bpp / depth24 / little-endian /
 *   redShift0 greenShift8 blueShift16），CPIXEL 为低 3 字节。
 * - 输出与现有 Hextile/RAW 解码一致：每像素 4 字节 RGBA（alpha 填 255）。
 */

import type { RfbPixelFormat } from './rfb'

const ZRLE_TILE = 64
const WINDOW_SIZE = 32768
const WINDOW_MASK = WINDOW_SIZE - 1
const MAX_CODE_BITS = 15

// ---------------------------------------------------------------------------
// 像素格式 / CPIXEL
// ---------------------------------------------------------------------------

function formatPixelBytes(format: RfbPixelFormat): number {
  return Math.ceil(format.bitsPerPixel / 8)
}

interface CpixelLayout {
  bytes: number
  mode: 'preferred' | 'low3' | 'high3' | 'full'
}

function cpixelLayout(format: RfbPixelFormat): CpixelLayout {
  if (
    format.trueColour &&
    format.bitsPerPixel === 32 &&
    format.depth <= 24 &&
    format.redShift === 0 &&
    format.greenShift === 8 &&
    format.blueShift === 16 &&
    format.redMax === 255 &&
    format.greenMax === 255 &&
    format.blueMax === 255 &&
    !format.bigEndian
  ) {
    return { bytes: 3, mode: 'preferred' }
  }
  if (format.trueColour && format.bitsPerPixel === 32 && format.depth <= 24) {
    const mask =
      (((format.redMax << format.redShift) >>> 0) |
        ((format.greenMax << format.greenShift) >>> 0) |
        ((format.blueMax << format.blueShift) >>> 0)) >>>
      0
    if ((mask & 0xff000000) === 0) return { bytes: 3, mode: 'low3' }
    if ((mask & 0x000000ff) === 0) return { bytes: 3, mode: 'high3' }
  }
  return { bytes: formatPixelBytes(format), mode: 'full' }
}

/** CPIXEL 字节数（RFC 6143：32bpp/24 位真彩可省掉全零或全 1 的字节） */
export function zrleCpixelBytes(format: RfbPixelFormat): number {
  return cpixelLayout(format).bytes
}

function channelTo8(value: number, max: number): number {
  if (max === 255) return value & 0xff
  if (max <= 0) return 0
  return Math.round((value * 255) / max) & 0xff
}

function readPixelValue(data: Buffer, off: number, layout: CpixelLayout, format: RfbPixelFormat): number {
  if (layout.mode === 'preferred') {
    return data[off]! | (data[off + 1]! << 8) | (data[off + 2]! << 16)
  }
  if (layout.mode === 'low3') {
    return (data[off]! | (data[off + 1]! << 8) | (data[off + 2]! << 16)) >>> 0
  }
  if (layout.mode === 'high3') {
    return ((data[off]! << 8) | (data[off + 1]! << 16) | (data[off + 2]! << 24)) >>> 0
  }
  const px = layout.bytes
  let value = 0
  if (format.bigEndian) {
    for (let i = 0; i < px; i += 1) value = value * 256 + data[off + i]!
  } else {
    for (let i = 0; i < px; i += 1) value += data[off + i]! * 2 ** (8 * i)
  }
  return value
}

function valueToRgbaU32(value: number, format: RfbPixelFormat): number {
  const rRaw = Math.floor(value / 2 ** format.redShift) % (format.redMax + 1)
  const gRaw = Math.floor(value / 2 ** format.greenShift) % (format.greenMax + 1)
  const bRaw = Math.floor(value / 2 ** format.blueShift) % (format.blueMax + 1)
  const r = channelTo8(rRaw, format.redMax)
  const g = channelTo8(gRaw, format.greenMax)
  const b = channelTo8(bRaw, format.blueMax)
  return (0xff000000 | (b << 16) | (g << 8) | r) >>> 0
}

function cpixelToRgbaU32(data: Buffer, off: number, layout: CpixelLayout, format: RfbPixelFormat): number {
  if (layout.mode === 'preferred') {
    const r = data[off]!
    const g = data[off + 1]!
    const b = data[off + 2]!
    return (0xff000000 | (b << 16) | (g << 8) | r) >>> 0
  }
  return valueToRgbaU32(readPixelValue(data, off, layout, format), format)
}

/** 把线缆字节里的一个完整 PIXEL（当前格式）转成标准 RGBA 的 [r,g,b]（光标伪编码用） */
export function readWirePixelRgb(data: Buffer, off: number, format: RfbPixelFormat): [number, number, number] {
  const px = formatPixelBytes(format)
  let value = 0
  if (format.bigEndian) {
    for (let i = 0; i < px; i += 1) value = value * 256 + data[off + i]!
  } else {
    for (let i = 0; i < px; i += 1) value += data[off + i]! * 2 ** (8 * i)
  }
  if (!format.trueColour) return [value & 0xff, (value >> 8) & 0xff, (value >> 16) & 0xff]
  const rRaw = Math.floor(value / 2 ** format.redShift) % (format.redMax + 1)
  const gRaw = Math.floor(value / 2 ** format.greenShift) % (format.greenMax + 1)
  const bRaw = Math.floor(value / 2 ** format.blueShift) % (format.blueMax + 1)
  return [channelTo8(rRaw, format.redMax), channelTo8(gRaw, format.greenMax), channelTo8(bRaw, format.blueMax)]
}

// ---------------------------------------------------------------------------
// 位读取器（DEFLATE 数据元素 LSB-first；Huffman 码按 MSB-first 逐位累加）
// ---------------------------------------------------------------------------

class BitReader {
  pos: number
  private bitBuf = 0
  private bitCount = 0

  constructor(
    private readonly data: Buffer,
    start = 0,
  ) {
    this.pos = start
  }

  get remainingBits(): number {
    return this.bitCount + (this.data.length - this.pos) * 8
  }

  readBit(): number {
    if (this.bitCount === 0) {
      if (this.pos >= this.data.length) throw new Error('ZRLE DEFLATE 数据截断')
      this.bitBuf = this.data[this.pos]!
      this.pos += 1
      this.bitCount = 8
    }
    const bit = this.bitBuf & 1
    this.bitBuf >>>= 1
    this.bitCount -= 1
    return bit
  }

  readBits(n: number): number {
    if (n === 0) return 0
    let out = 0
    let shift = 0
    let left = n
    while (left > 0) {
      if (this.bitCount === 0) {
        if (this.pos >= this.data.length) throw new Error('ZRLE DEFLATE 数据截断')
        this.bitBuf = this.data[this.pos]!
        this.pos += 1
        this.bitCount = 8
      }
      const take = Math.min(left, this.bitCount)
      const mask = (1 << take) - 1
      out |= (this.bitBuf & mask) << shift
      this.bitBuf >>>= take
      this.bitCount -= take
      shift += take
      left -= take
    }
    return out
  }

  alignToByte(): void {
    this.bitBuf = 0
    this.bitCount = 0
  }

  readAlignedU8(): number {
    this.alignToByte()
    if (this.pos >= this.data.length) throw new Error('ZRLE DEFLATE 数据截断')
    const value = this.data[this.pos]!
    this.pos += 1
    return value
  }

  readAlignedBytes(length: number): Buffer {
    this.alignToByte()
    if (this.pos + length > this.data.length) throw new Error('ZRLE DEFLATE 数据截断')
    const out = this.data.subarray(this.pos, this.pos + length)
    this.pos += length
    return out
  }
}

// ---------------------------------------------------------------------------
// Huffman 表（puff 风格 canonical decode）
// ---------------------------------------------------------------------------

interface Huffman {
  counts: Uint16Array
  symbols: Uint16Array
}

function buildHuffman(lengths: Uint8Array, count: number): Huffman {
  const counts = new Uint16Array(MAX_CODE_BITS + 1)
  for (let i = 0; i < count; i += 1) {
    const len = lengths[i]!
    if (len > MAX_CODE_BITS) throw new Error('ZRLE DEFLATE Huffman 码长过大')
    if (len > 0) counts[len] = counts[len]! + 1
  }
  let total = 0
  for (let len = 1; len <= MAX_CODE_BITS; len += 1) total += counts[len]!
  const symbols = new Uint16Array(total)
  const offsets = new Uint16Array(MAX_CODE_BITS + 1)
  let off = 0
  for (let len = 1; len <= MAX_CODE_BITS; len += 1) {
    offsets[len] = off
    off += counts[len]!
  }
  for (let sym = 0; sym < count; sym += 1) {
    const len = lengths[sym]!
    if (len > 0) {
      symbols[offsets[len]!] = sym
      offsets[len] = offsets[len]! + 1
    }
  }
  return { counts, symbols }
}

function decodeSymbol(reader: BitReader, h: Huffman): number {
  let code = 0
  let first = 0
  let index = 0
  for (let len = 1; len <= MAX_CODE_BITS; len += 1) {
    code |= reader.readBit()
    const count = h.counts[len]!
    if (code - count < first) return h.symbols[index + (code - first)]!
    index += count
    first = (first + count) << 1
    code <<= 1
  }
  throw new Error('ZRLE DEFLATE 无效的 Huffman 码')
}

let fixedTablesCache: { lit: Huffman; dist: Huffman } | null = null

function fixedTables(): { lit: Huffman; dist: Huffman } {
  if (fixedTablesCache !== null) return fixedTablesCache
  const litLengths = new Uint8Array(288)
  for (let i = 0; i <= 143; i += 1) litLengths[i] = 8
  for (let i = 144; i <= 255; i += 1) litLengths[i] = 9
  for (let i = 256; i <= 279; i += 1) litLengths[i] = 7
  for (let i = 280; i <= 287; i += 1) litLengths[i] = 8
  const distLengths = new Uint8Array(32)
  distLengths.fill(5)
  fixedTablesCache = {
    lit: buildHuffman(litLengths, litLengths.length),
    dist: buildHuffman(distLengths, distLengths.length),
  }
  return fixedTablesCache
}

// RFC 1951 长度/距离表
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258]
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0]
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577]
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13]
const CODE_LENGTH_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15]

// ---------------------------------------------------------------------------
// 输出缓冲
// ---------------------------------------------------------------------------

class ByteSink {
  private buf: Buffer
  length = 0

  constructor(initial = 4096) {
    this.buf = Buffer.allocUnsafe(Math.max(64, initial))
  }

  private ensure(extra: number): void {
    if (this.length + extra <= this.buf.length) return
    let cap = this.buf.length * 2
    while (cap < this.length + extra) cap *= 2
    const next = Buffer.allocUnsafe(cap)
    this.buf.copy(next, 0, 0, this.length)
    this.buf = next
  }

  push(byte: number): void {
    if (this.length === this.buf.length) this.ensure(1)
    this.buf[this.length] = byte
    this.length += 1
  }

  pushBuffer(src: Buffer, start: number, length: number): void {
    this.ensure(length)
    src.copy(this.buf, this.length, start, start + length)
    this.length += length
  }

  finish(): Buffer {
    return this.buf.subarray(0, this.length)
  }
}

// ---------------------------------------------------------------------------
// 跨矩形保持状态的 zlib/DEFLATE 解压器
// ---------------------------------------------------------------------------

export class ZrleInflater {
  private headerParsed = false
  private finished = false
  private readonly window = Buffer.alloc(WINDOW_SIZE)
  private windowPos = 0
  private windowTotal = 0

  /** 喂入一个 ZRLE 矩形的 zlibData，返回该矩形解压后的 tile 数据 */
  decompress(compressed: Buffer, maxOutput = 64 * 1024 * 1024): Buffer {
    if (compressed.length === 0) return Buffer.alloc(0)
    if (this.finished) throw new Error('ZRLE zlib 流已结束，但服务端继续发送数据')

    let start = 0
    if (!this.headerParsed) {
      if (compressed.length < 2) throw new Error('ZRLE zlib 头不完整')
      const cmf = compressed[0]!
      const flg = compressed[1]!
      if ((cmf & 0x0f) !== 8) throw new Error('ZRLE zlib 压缩方法不是 DEFLATE')
      if ((cmf >> 4) > 7) throw new Error('ZRLE zlib 窗口大小非法')
      if (((cmf << 8) | flg) % 31 !== 0) throw new Error('ZRLE zlib 头校验失败')
      if ((flg & 0x20) !== 0) throw new Error('ZRLE 不支持带预设字典的 zlib 流')
      start = 2
      this.headerParsed = true
    }

    const reader = new BitReader(compressed, start)
    const sink = new ByteSink(Math.min(Math.max(compressed.length * 4, 256), 1 << 20))

    while (reader.remainingBits >= 3) {
      const bfinal = reader.readBits(1)
      const btype = reader.readBits(2)
      if (btype === 0) {
        this.inflateStored(reader, sink, maxOutput)
      } else if (btype === 1) {
        const { lit, dist } = fixedTables()
        this.inflateHuffman(reader, sink, lit, dist, maxOutput)
      } else if (btype === 2) {
        const { lit, dist } = this.readDynamicTables(reader)
        this.inflateHuffman(reader, sink, lit, dist, maxOutput)
      } else {
        throw new Error('ZRLE DEFLATE 块类型非法')
      }
      if (sink.length > maxOutput) throw new Error('ZRLE 解压数据超过上限')
      if (bfinal === 1) {
        this.finished = true
        break
      }
    }

    if (!this.finished) {
      const remaining = reader.remainingBits
      if (remaining >= 3) throw new Error('ZRLE DEFLATE 数据尾部未完整解析')
      if (remaining > 0 && reader.readBits(remaining) !== 0) {
        throw new Error('ZRLE DEFLATE 尾部存在非零填充位')
      }
    }

    return sink.finish()
  }

  private appendRaw(src: Buffer, start: number, length: number, sink: ByteSink): void {
    sink.pushBuffer(src, start, length)
    let remaining = length
    let s = start
    while (remaining > 0) {
      const space = WINDOW_SIZE - this.windowPos
      const n = Math.min(space, remaining)
      src.copy(this.window, this.windowPos, s, s + n)
      this.windowPos = (this.windowPos + n) & WINDOW_MASK
      s += n
      remaining -= n
    }
    this.windowTotal = Math.min(WINDOW_SIZE, this.windowTotal + length)
  }

  private emitByte(byte: number, sink: ByteSink): void {
    sink.push(byte)
    this.window[this.windowPos] = byte
    this.windowPos = (this.windowPos + 1) & WINDOW_MASK
    if (this.windowTotal < WINDOW_SIZE) this.windowTotal += 1
  }

  private copyMatch(distance: number, length: number, sink: ByteSink): void {
    let src = (this.windowPos - distance) & WINDOW_MASK
    for (let i = 0; i < length; i += 1) {
      const byte = this.window[src]!
      sink.push(byte)
      this.window[this.windowPos] = byte
      this.windowPos = (this.windowPos + 1) & WINDOW_MASK
      src = (src + 1) & WINDOW_MASK
      if (this.windowTotal < WINDOW_SIZE) this.windowTotal += 1
    }
  }

  private inflateStored(reader: BitReader, sink: ByteSink, maxOutput: number): void {
    reader.alignToByte()
    const lo = reader.readAlignedU8()
    const hi = reader.readAlignedU8()
    const len = lo | (hi << 8)
    const nlo = reader.readAlignedU8()
    const nhi = reader.readAlignedU8()
    const nlen = nlo | (nhi << 8)
    if (((~len) & 0xffff) !== nlen) throw new Error('ZRLE DEFLATE stored 块长度校验失败')
    if (sink.length + len > maxOutput) throw new Error('ZRLE 解压数据超过上限')
    const bytes = reader.readAlignedBytes(len)
    this.appendRaw(bytes, 0, len, sink)
  }

  private readDynamicTables(reader: BitReader): { lit: Huffman; dist: Huffman } {
    const hlit = reader.readBits(5) + 257
    const hdist = reader.readBits(5) + 1
    const hclen = reader.readBits(4) + 4
    if (hlit > 286 || hdist > 32) throw new Error('ZRLE DEFLATE 动态表长度非法')
    const codeLengths = new Uint8Array(19)
    for (let i = 0; i < hclen; i += 1) {
      codeLengths[CODE_LENGTH_ORDER[i]!] = reader.readBits(3)
    }
    const codeHuff = buildHuffman(codeLengths, 19)
    const lengths = new Uint8Array(hlit + hdist)
    let n = 0
    while (n < lengths.length) {
      const sym = decodeSymbol(reader, codeHuff)
      if (sym < 16) {
        lengths[n] = sym
        n += 1
      } else if (sym === 16) {
        if (n === 0) throw new Error('ZRLE DEFLATE 重复码缺少前值')
        const repeat = 3 + reader.readBits(2)
        const prev = lengths[n - 1]!
        if (n + repeat > lengths.length) throw new Error('ZRLE DEFLATE 码长重复越界')
        for (let i = 0; i < repeat; i += 1) {
          lengths[n] = prev
          n += 1
        }
      } else if (sym === 17) {
        const repeat = 3 + reader.readBits(3)
        if (n + repeat > lengths.length) throw new Error('ZRLE DEFLATE 零重复越界')
        n += repeat
      } else if (sym === 18) {
        const repeat = 11 + reader.readBits(7)
        if (n + repeat > lengths.length) throw new Error('ZRLE DEFLATE 零重复越界')
        n += repeat
      } else {
        throw new Error('ZRLE DEFLATE 码长符号非法')
      }
    }
    if (lengths[256] === 0) throw new Error('ZRLE DEFLATE 缺少块结束码')
    const litLengths = lengths.subarray(0, hlit)
    const distLengths = lengths.subarray(hlit)
    return {
      lit: buildHuffman(litLengths, hlit),
      dist: buildHuffman(distLengths, hdist),
    }
  }

  private inflateHuffman(
    reader: BitReader,
    sink: ByteSink,
    lit: Huffman,
    dist: Huffman,
    maxOutput: number,
  ): void {
    for (;;) {
      const sym = decodeSymbol(reader, lit)
      if (sym < 256) {
        if (sink.length >= maxOutput) throw new Error('ZRLE 解压数据超过上限')
        this.emitByte(sym, sink)
      } else if (sym === 256) {
        return
      } else if (sym <= 285) {
        const idx = sym - 257
        const extra = LEN_EXTRA[idx]!
        const len = LEN_BASE[idx]! + (extra > 0 ? reader.readBits(extra) : 0)
        const dsym = decodeSymbol(reader, dist)
        if (dsym > 29) throw new Error('ZRLE DEFLATE 距离码非法')
        const dextra = DIST_EXTRA[dsym]!
        const distance = DIST_BASE[dsym]! + (dextra > 0 ? reader.readBits(dextra) : 0)
        if (distance > this.windowTotal) throw new Error('ZRLE DEFLATE 回溯距离超出历史窗口')
        if (sink.length + len > maxOutput) throw new Error('ZRLE 解压数据超过上限')
        this.copyMatch(distance, len, sink)
      } else {
        throw new Error('ZRLE DEFLATE 长度码非法')
      }
    }
  }
}

// ---------------------------------------------------------------------------
// ZRLE tile 解码（RFC 6143 §7.7.6 / §7.7.5）
// ---------------------------------------------------------------------------

/** 把一整个矩形的解压后 tile 数据解码成 RGBA（length = width*height*4，alpha=255） */
export function decodeZrleTiles(
  data: Buffer,
  width: number,
  height: number,
  format: RfbPixelFormat,
): Buffer {
  const out = Buffer.alloc(width * height * 4)
  if (width <= 0 || height <= 0) {
    if (data.length !== 0) throw new Error('ZRLE 空矩形不应携带 tile 数据')
    return out
  }
  const layout = cpixelLayout(format)
  const cp = layout.bytes
  const out32 = (out.byteOffset & 3) === 0 ? new Uint32Array(out.buffer, out.byteOffset, width * height) : null
  const put = (pixelIndex: number, rgba: number): void => {
    if (out32 !== null) {
      out32[pixelIndex] = rgba
    } else {
      const o = pixelIndex * 4
      out[o] = rgba & 0xff
      out[o + 1] = (rgba >>> 8) & 0xff
      out[o + 2] = (rgba >>> 16) & 0xff
      out[o + 3] = (rgba >>> 24) & 0xff
    }
  }

  let pos = 0
  const need = (n: number): void => {
    if (pos + n > data.length) throw new Error('ZRLE tile 数据截断')
  }
  const readColor = (): number => {
    need(cp)
    const color = cpixelToRgbaU32(data, pos, layout, format)
    pos += cp
    return color
  }

  for (let tileY = 0; tileY < height; tileY += ZRLE_TILE) {
    const tileHeight = Math.min(ZRLE_TILE, height - tileY)
    for (let tileX = 0; tileX < width; tileX += ZRLE_TILE) {
      const tileWidth = Math.min(ZRLE_TILE, width - tileX)
      need(1)
      const subencoding = data[pos]!
      pos += 1
      const totalPixels = tileWidth * tileHeight

      if (subencoding === 0) {
        // Raw CPIXELs
        need(totalPixels * cp)
        for (let row = 0; row < tileHeight; row += 1) {
          const base = (tileY + row) * width + tileX
          for (let col = 0; col < tileWidth; col += 1) {
            const color = cpixelToRgbaU32(data, pos, layout, format)
            pos += cp
            put(base + col, color)
          }
        }
        continue
      }

      if (subencoding === 1) {
        // Solid
        const color = readColor()
        for (let row = 0; row < tileHeight; row += 1) {
          const base = (tileY + row) * width + tileX
          for (let col = 0; col < tileWidth; col += 1) put(base + col, color)
        }
        continue
      }

      if (subencoding >= 2 && subencoding <= 16) {
        // Packed palette：1/2/4 bit 索引，逐行按字节对齐，MSB-first
        const paletteSize = subencoding
        const palette = new Uint32Array(paletteSize)
        for (let i = 0; i < paletteSize; i += 1) palette[i] = readColor()
        const bits = paletteSize === 2 ? 1 : paletteSize <= 4 ? 2 : 4
        const rowBytes = Math.ceil((tileWidth * bits) / 8)
        need(rowBytes * tileHeight)
        const indexMask = (1 << bits) - 1
        for (let row = 0; row < tileHeight; row += 1) {
          const rowStart = pos
          pos += rowBytes
          const base = (tileY + row) * width + tileX
          for (let col = 0; col < tileWidth; col += 1) {
            const bitOffset = col * bits
            const byte = data[rowStart + (bitOffset >> 3)]!
            const shift = 8 - bits - (bitOffset & 7)
            const index = (byte >> shift) & indexMask
            if (index >= paletteSize) throw new Error('ZRLE palette 索引越界')
            put(base + col, palette[index]!)
          }
        }
        continue
      }

      if (subencoding === 128) {
        // Plain RLE：CPIXEL + 长度（255 进位），可跨行
        let written = 0
        let tileRow = 0
        let tileCol = 0
        while (written < totalPixels) {
          const color = readColor()
          let run = 1
          for (;;) {
            need(1)
            const b = data[pos]!
            pos += 1
            run += b
            if (b !== 255) break
          }
          if (written + run > totalPixels) throw new Error('ZRLE RLE 游程超出 tile')
          for (let i = 0; i < run; i += 1) {
            put((tileY + tileRow) * width + tileX + tileCol, color)
            tileCol += 1
            if (tileCol === tileWidth) {
              tileCol = 0
              tileRow += 1
            }
          }
          written += run
        }
        continue
      }

      if (subencoding >= 130) {
        // Palette RLE（TigerVNC 的 Indexed RLE 走这条路径）
        const paletteSize = subencoding - 128
        const palette = new Uint32Array(paletteSize)
        for (let i = 0; i < paletteSize; i += 1) palette[i] = readColor()
        let written = 0
        let tileRow = 0
        let tileCol = 0
        while (written < totalPixels) {
          need(1)
          const code = data[pos]!
          pos += 1
          let index: number
          let run: number
          if ((code & 0x80) !== 0) {
            index = code & 0x7f
            run = 1
            for (;;) {
              need(1)
              const b = data[pos]!
              pos += 1
              run += b
              if (b !== 255) break
            }
          } else {
            index = code
            run = 1
          }
          if (index >= paletteSize) throw new Error('ZRLE palette RLE 索引越界')
          if (written + run > totalPixels) throw new Error('ZRLE palette RLE 游程超出 tile')
          const color = palette[index]!
          for (let i = 0; i < run; i += 1) {
            put((tileY + tileRow) * width + tileX + tileCol, color)
            tileCol += 1
            if (tileCol === tileWidth) {
              tileCol = 0
              tileRow += 1
            }
          }
          written += run
        }
        continue
      }

      throw new Error(`不支持的 ZRLE subencoding: ${subencoding}`)
    }
  }

  if (pos !== data.length) throw new Error('ZRLE 解压数据存在多余字节')
  return out
}

// ---------------------------------------------------------------------------
// 像素格式转换辅助（供 rfb.ts 光标解析）
// ---------------------------------------------------------------------------

export function pixelFormatToRgbaU32(data: Buffer, off: number, format: RfbPixelFormat): number {
  const px = formatPixelBytes(format)
  let value = 0
  if (format.bigEndian) {
    for (let i = 0; i < px; i += 1) value = value * 256 + data[off + i]!
  } else {
    for (let i = 0; i < px; i += 1) value += data[off + i]! * 2 ** (8 * i)
  }
  return valueToRgbaU32(value, format)
}
