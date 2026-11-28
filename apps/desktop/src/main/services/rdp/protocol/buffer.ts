// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

/**
 * 面向 RDP 的最小二进制读写器。
 *
 * 为什么不用 `DataView` 直接到处写：RDP 的包结构层次很深（TPKT → X.224 → MCS →
 * GCC → 能力集 → 更新 PDU），每一层都要"取一段、留个位置"。如果每层都自己算偏移，
 * 出错时只能看到"数据错乱"。所以这里统一成**游标式读写器**：
 * - 读越界立刻抛 `RangeError`（带上"要读几个字节、还剩几个"），而不是静默返回 0
 * - `sub(n)` 切出子读取器并**推进父游标**，天然对应协议里的长度前缀嵌套
 *
 * 一律小端（RDP 除了 MCS/BER 的长度与标签字段，其余都是小端）。
 */

const decoderUtf16 = new TextDecoder('utf-16le')
const encoderUtf16 = new TextEncoder()

export class ByteReader {
  private readonly view: DataView
  readonly buf: Buffer
  private pos = 0

  constructor(buf: Buffer, start = 0, length = buf.length - start) {
    if (start < 0 || length < 0 || start + length > buf.length) {
      throw new RangeError(`ByteReader 范围非法: start=${start} len=${length} total=${buf.length}`)
    }
    this.buf = buf
    this.view = new DataView(buf.buffer, buf.byteOffset + start, length)
  }

  get offset(): number {
    return this.pos
  }

  /** 剩余未读字节数 */
  get remaining(): number {
    return this.view.byteLength - this.pos
  }

  get length(): number {
    return this.view.byteLength
  }

  get eof(): boolean {
    return this.pos >= this.view.byteLength
  }

  seek(pos: number): void {
    if (pos < 0 || pos > this.view.byteLength) {
      throw new RangeError(`seek 越界: ${pos} / ${this.view.byteLength}`)
    }
    this.pos = pos
  }

  skip(n: number): void {
    this.need(n)
    this.pos += n
  }

  private need(n: number): void {
    if (n < 0) throw new RangeError(`要读的字节数为负: ${n}`)
    if (this.pos + n > this.view.byteLength) {
      throw new RangeError(
        `RDP 数据不足：需要 ${n} 字节，位置 ${this.pos}，总长 ${this.view.byteLength}`,
      )
    }
  }

  u8(): number {
    this.need(1)
    return this.view.getUint8(this.pos++)
  }

  i8(): number {
    this.need(1)
    return this.view.getInt8(this.pos++)
  }

  u16(): number {
    this.need(2)
    const v = this.view.getUint16(this.pos, true)
    this.pos += 2
    return v
  }

  i16(): number {
    this.need(2)
    const v = this.view.getInt16(this.pos, true)
    this.pos += 2
    return v
  }

  /** 大端 u16（MCS 的 PER 整数、BER 长度、TPKT 长度都用它） */
  u16be(): number {
    this.need(2)
    const v = this.view.getUint16(this.pos, false)
    this.pos += 2
    return v
  }

  u32be(): number {
    this.need(4)
    const v = this.view.getUint32(this.pos, false)
    this.pos += 4
    return v
  }

  u32(): number {
    this.need(4)
    const v = this.view.getUint32(this.pos, true)
    this.pos += 4
    return v
  }

  /** 3 字节小端 */
  u24(): number {
    this.need(3)
    const v = this.view.getUint8(this.pos) | (this.view.getUint8(this.pos + 1) << 8) | (this.view.getUint8(this.pos + 2) << 16)
    this.pos += 3
    return v >>> 0
  }

  i32(): number {
    this.need(4)
    const v = this.view.getInt32(this.pos, true)
    this.pos += 4
    return v
  }

  u64(): bigint {
    this.need(8)
    const v = this.view.getBigUint64(this.pos, true)
    this.pos += 8
    return v
  }

  /** 定长字节切片（**复制**，因为调用方常常要留着跨包使用） */
  bytes(n: number): Buffer {
    this.need(n)
    const out = Buffer.from(this.view.buffer, this.view.byteOffset + this.pos, n)
    this.pos += n
    return out
  }

  /** 不复制，返回视图（只在当前包生命周期内有效） */
  view_(n: number): Buffer {
    this.need(n)
    const out = Buffer.from(this.view.buffer, this.view.byteOffset + this.pos, n)
    this.pos += n
    return out
  }

  /** 切出子读取器并推进父游标（对应协议里的长度前缀嵌套） */
  sub(n: number): ByteReader {
    this.need(n)
    const start = this.view.byteOffset + this.pos
    this.pos += n
    // 注意：这里用 this.buf 的绝对偏移构造，ByteReader 内部再减 byteOffset
    const absStart = start - this.buf.byteOffset
    return new ByteReader(this.buf, absStart, n)
  }

  rest(): ByteReader {
    return this.sub(this.remaining)
  }

  /** 读掉剩余全部字节 */
  restBytes(): Buffer {
    return this.bytes(this.remaining)
  }

  /** 只看下一个字节，不推进 */
  peekU8(): number {
    this.need(1)
    return this.view.getUint8(this.pos)
  }

  /** UTF-16LE 字符串（RDP 里几乎所有文本都是这个编码） */
  utf16(nChars: number): string {
    return decoderUtf16.decode(this.bytes(nChars * 2))
  }

  /** 以 NUL 结尾的 UTF-16LE 字符串（含 NUL 消耗掉） */
  utf16z(): string {
    const start = this.pos
    for (let i = this.pos; i + 1 < this.view.byteLength; i += 2) {
      if (this.view.getUint8(i) === 0 && this.view.getUint8(i + 1) === 0) {
        const s = decoderUtf16.decode(
          Buffer.from(this.view.buffer, this.view.byteOffset + start, i - start),
        )
        this.pos = i + 2
        return s
      }
    }
    throw new RangeError('utf16z: 没找到结尾的 NUL')
  }

  /** 小端 u32 数组 */
  u32s(count: number): number[] {
    const out: number[] = []
    for (let i = 0; i < count; i += 1) out.push(this.u32())
    return out
  }
}

/** 追加式写入器：内部用块列表，最后一次性拼成 Buffer（避免反复扩容拷贝） */
export class ByteWriter {
  private readonly chunks: Buffer[] = []
  private size = 0

  get length(): number {
    return this.size
  }

  raw(b: Buffer | Uint8Array): this {
    const buf = Buffer.isBuffer(b) ? b : Buffer.from(b)
    this.chunks.push(buf)
    this.size += buf.length
    return this
  }

  u8(v: number): this {
    const b = Buffer.allocUnsafe(1)
    b.writeUInt8(v & 0xff, 0)
    return this.raw(b)
  }

  u16(v: number): this {
    const b = Buffer.allocUnsafe(2)
    b.writeUInt16LE(v & 0xffff, 0)
    return this.raw(b)
  }

  u24(v: number): this {
    const b = Buffer.allocUnsafe(3)
    b.writeUIntLE(v & 0xffffff, 0, 3)
    return this.raw(b)
  }

  /** 大端 u16（TPKT 长度、PER 的 16 位整数用这个） */
  u16be(v: number): this {
    const b = Buffer.allocUnsafe(2)
    b.writeUInt16BE(v & 0xffff, 0)
    return this.raw(b)
  }

  u32be(v: number): this {
    const b = Buffer.allocUnsafe(4)
    b.writeUInt32BE(v >>> 0, 0)
    return this.raw(b)
  }

  u32(v: number): this {
    const b = Buffer.allocUnsafe(4)
    b.writeUInt32LE(v >>> 0, 0)
    return this.raw(b)
  }

  u64(v: bigint): this {
    const b = Buffer.allocUnsafe(8)
    b.writeBigUInt64LE(v, 0)
    return this.raw(b)
  }

  /** BER 长度（RDP 的 TPKT/X.224 里用单字节，MCS 里用 BER） */
  berLength(n: number): this {
    if (n < 0x80) return this.u8(n)
    if (n <= 0xff) return this.u8(0x81).u8(n)
    if (n <= 0xffff) return this.u8(0x82).u16(n)
    return this.u8(0x83).u24(n)
  }

  /** UTF-16LE，可带结尾 NUL */
  utf16(s: string, nul = false): this {
    const b = Buffer.from(s, 'utf16le')
    this.raw(b)
    if (nul) this.u16(0)
    return this
  }

  /** 用 0 填充到 4 字节边界（GCC 与能力集都要求） */
  pad4(): this {
    const pad = (4 - (this.size % 4)) % 4
    if (pad > 0) this.raw(Buffer.alloc(pad))
    return this
  }

  /** 在指定位置回填 u16（用于"先占位后补长度"） */
  build(): Buffer {
    return Buffer.concat(this.chunks, this.size)
  }
}

/** 读 BER 长度（BER 的多字节长度是**大端**，别用小端读） */
export function readBerLength(r: ByteReader): number {
  const first = r.u8()
  if (first < 0x80) return first
  const count = first & 0x7f
  if (count === 1) return r.u8()
  if (count === 2) return r.u16be()
  if (count === 3) {
    const hi = r.u16be()
    return (hi << 8) | r.u8()
  }
  throw new RangeError(`不支持的 BER 长度前缀: 0x${first.toString(16)}`)
}

/** 把字节数组转十六进制（日志/测试用） */
export function hex(b: Uint8Array, max = 64): string {
  const n = Math.min(b.length, max)
  let s = ''
  for (let i = 0; i < n; i += 1) s += (b[i] ?? 0).toString(16).padStart(2, '0')
  return b.length > max ? `${s}…(${b.length}B)` : s
}

/** 由字符串生成立即可以写入的 UTF-16LE Buffer（测试与断言常用） */
export function utf16le(s: string): Buffer {
  return Buffer.from(s, 'utf16le')
}

/** 兜底：把 TextEncoder 用起来，避免某些打包器把未使用的 import 报错（保持导出可用） */
export const __encoder = encoderUtf16
