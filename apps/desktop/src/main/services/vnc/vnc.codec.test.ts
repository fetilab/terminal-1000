// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

import { describe, expect, it } from 'vitest'
import { decodeHextileRgbaInto } from '@t1000/shared'
import {
  ENCODING_HEXTILE,
  ENCODING_RAW,
  PREFERRED_PIXEL_FORMAT,
  RfbByteReader,
  RfbProtocol,
  decodeHextile,
  encodePixelFormat,
  type RfbEvent,
} from './rfb'

function wireRgba(r: number, g: number, b: number): Buffer {
  return Buffer.from([r, g, b, 0])
}

function expectedRgb(pixels: Uint8Array | Buffer, width: number, height: number): number[] {
  const out: number[] = []
  for (let i = 0; i < width * height; i += 1) {
    out.push(pixels[i * 4]!, pixels[i * 4 + 1]!, pixels[i * 4 + 2]!)
  }
  return out
}

describe('共享 Hextile 解码器（渲染层用）', () => {
  it('背景色 tile → RGBA 且 alpha 补成 255', () => {
    const hextile = Buffer.concat([Buffer.from([2]), wireRgba(10, 20, 30)])
    const out = new Uint8Array(4 * 2 * 4)
    decodeHextileRgbaInto(hextile, 4, 2, out)
    expect(Array.from(out.subarray(0, 4))).toEqual([10, 20, 30, 255])
    for (let i = 3; i < out.length; i += 4) expect(out[i]).toBe(255)
  })

  it('raw tile 与旧的 Buffer 解码器 RGB 一致，alpha 为 255', () => {
    const pixels = Buffer.concat([
      wireRgba(1, 2, 3), wireRgba(4, 5, 6),
      wireRgba(7, 8, 9), wireRgba(10, 11, 12),
    ])
    const hextile = Buffer.concat([Buffer.from([1]), pixels])
    const reader = new RfbByteReader(hextile)
    const old = decodeHextile(reader, PREFERRED_PIXEL_FORMAT, 2, 2)
    expect(old).not.toBeNull()
    const out = new Uint8Array(2 * 2 * 4)
    decodeHextileRgbaInto(hextile, 2, 2, out)
    expect(expectedRgb(out, 2, 2)).toEqual(expectedRgb(old!, 2, 2))
    for (let i = 3; i < out.length; i += 4) expect(out[i]).toBe(255)
  })

  it('彩色子矩形 + 未指定前景/背景沿用上色，与旧解码器 RGB 一致', () => {
    const hextile = Buffer.concat([
      Buffer.from([2 | 4 | 8 | 16]),
      wireRgba(1, 2, 3),
      wireRgba(4, 5, 6),
      Buffer.from([2]),
      wireRgba(9, 8, 7),
      Buffer.from([0x00, 0x01]), // x=0,y=0,w=2,h=2
      wireRgba(11, 12, 13),
      Buffer.from([0x21, 0x10]), // x=2,y=1,w=2,h=1
    ])
    const reader = new RfbByteReader(hextile)
    const old = decodeHextile(reader, PREFERRED_PIXEL_FORMAT, 4, 2)
    expect(old).not.toBeNull()
    const out = new Uint8Array(4 * 2 * 4)
    decodeHextileRgbaInto(hextile, 4, 2, out)
    expect(expectedRgb(out, 4, 2)).toEqual(expectedRgb(old!, 4, 2))
    // (0,0) 被第一个子矩形涂成 9,8,7
    expect(Array.from(out.subarray(0, 4))).toEqual([9, 8, 7, 255])
    // (2,1) 被第二个子矩形涂成 11,12,13
    const idx = (1 * 4 + 2) * 4
    expect(Array.from(out.subarray(idx, idx + 4))).toEqual([11, 12, 13, 255])
  })

  it('截断数据抛错而不是静默画错', () => {
    const out = new Uint8Array(4 * 4)
    expect(() => decodeHextileRgbaInto(new Uint8Array(0), 2, 2, out)).toThrow()
    expect(() => decodeHextileRgbaInto(new Uint8Array([1, 2, 3]), 2, 2, out)).toThrow()
  })
})

function serverInit(width: number, height: number): Buffer {
  const buf = Buffer.alloc(24)
  buf.writeUInt16BE(width, 0)
  buf.writeUInt16BE(height, 2)
  encodePixelFormat(PREFERRED_PIXEL_FORMAT).copy(buf, 4)
  buf.writeUInt32BE(0, 20)
  return buf
}

function frameUpdate(width: number, height: number, encoding: number, payload: Buffer): Buffer {
  const head = Buffer.alloc(4 + 12)
  head.writeUInt8(0, 0)
  head.writeUInt16BE(1, 2)
  head.writeUInt16BE(0, 4)
  head.writeUInt16BE(0, 6)
  head.writeUInt16BE(width, 8)
  head.writeUInt16BE(height, 10)
  head.writeInt32BE(encoding, 12)
  return Buffer.concat([head, payload])
}

function handshake(width: number, height: number): Buffer {
  return Buffer.concat([
    Buffer.from('RFB 003.008\n', 'latin1'),
    Buffer.from([1, 1]),
    Buffer.from([0, 0, 0, 0]),
    serverInit(width, height),
  ])
}

describe('RfbProtocol forwardEncoded（Electron 转发模式）', () => {
  it('Hextile 矩形只转发线缆字节，不展开像素；流分片时能等齐再解析', () => {
    const width = 4
    const height = 2
    const hextile = Buffer.concat([Buffer.from([2]), wireRgba(10, 20, 30)])
    const whole = Buffer.concat([handshake(width, height), frameUpdate(width, height, ENCODING_HEXTILE, hextile)])
    const protocol = new RfbProtocol({ authType: 'none', forwardEncoded: true })

    const first = protocol.feed(whole.subarray(0, whole.length - 1))
    expect(first.some((e) => e.type === 'frame')).toBe(false)
    const rest = protocol.feed(whole.subarray(whole.length - 1))
    const frame = rest.find((e): e is Extract<RfbEvent, { type: 'frame' }> => e.type === 'frame')
    expect(frame).toBeDefined()
    const rect = frame!.rects[0]!
    expect(rect.encoding).toBe(ENCODING_HEXTILE)
    expect(rect.pixels).toBeUndefined()
    expect(rect.data?.equals(hextile)).toBe(true)
    const out = new Uint8Array(width * height * 4)
    decodeHextileRgbaInto(rect.data!, width, height, out)
    expect(Array.from(out.subarray(0, 4))).toEqual([10, 20, 30, 255])
  })

  it('Raw 矩形转发原始像素数据', () => {
    const pixels = Buffer.from([1, 2, 3, 0, 4, 5, 6, 0, 7, 8, 9, 0, 10, 11, 12, 0])
    const whole = Buffer.concat([handshake(2, 2), frameUpdate(2, 2, ENCODING_RAW, pixels)])
    const protocol = new RfbProtocol({ authType: 'none', forwardEncoded: true })
    const events = protocol.feed(whole)
    const frame = events.find((e): e is Extract<RfbEvent, { type: 'frame' }> => e.type === 'frame')
    expect(frame?.rects[0]?.encoding).toBe(ENCODING_RAW)
    expect(frame?.rects[0]?.data?.equals(pixels)).toBe(true)
    expect(frame?.rects[0]?.pixels).toBeUndefined()
  })

  it('非转发模式仍然展开像素（Node/Android 兼容）', () => {
    const hextile = Buffer.concat([Buffer.from([2]), wireRgba(10, 20, 30)])
    const whole = Buffer.concat([handshake(4, 2), frameUpdate(4, 2, ENCODING_HEXTILE, hextile)])
    const protocol = new RfbProtocol({ authType: 'none' })
    const events = protocol.feed(whole)
    const frame = events.find((e): e is Extract<RfbEvent, { type: 'frame' }> => e.type === 'frame')
    expect(frame?.rects[0]?.data).toBeUndefined()
    expect(Array.from(frame!.rects[0]!.pixels!.subarray(0, 3))).toEqual([10, 20, 30])
  })
})