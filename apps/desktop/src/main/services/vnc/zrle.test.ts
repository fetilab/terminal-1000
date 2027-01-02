// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

import { describe, expect, it } from 'vitest'
import { constants, createDeflate, deflateSync } from 'node:zlib'
import { PREFERRED_PIXEL_FORMAT } from './rfb'
import { ZrleInflater, decodeZrleTiles, zrleCpixelBytes } from './zrle'

const cp = (r: number, g: number, b: number): Buffer => Buffer.from([r, g, b])

function singleInflate(tileData: Buffer): Buffer {
  const inflater = new ZrleInflater()
  const out = inflater.decompress(deflateSync(tileData))
  expect(out.equals(tileData)).toBe(true)
  return out
}

function decodeTiles(tileData: Buffer, width: number, height: number): Buffer {
  const inflated = new ZrleInflater().decompress(deflateSync(tileData))
  return decodeZrleTiles(inflated, width, height, PREFERRED_PIXEL_FORMAT)
}

function pixel(buf: Buffer, width: number, x: number, y: number): number[] {
  const o = (y * width + x) * 4
  return [buf[o]!, buf[o + 1]!, buf[o + 2]!, buf[o + 3]!]
}

/** 用 Node 的真实 zlib 流 + Z_SYNC_FLUSH 生成共享同一个流的分片 */
async function deflateFlushChunks(parts: Buffer[]): Promise<Buffer[]> {
  const deflate = createDeflate({ level: 6 })
  const pending: Buffer[] = []
  deflate.on('data', (chunk: Buffer) => pending.push(chunk))
  const chunks: Buffer[] = []
  for (const part of parts) {
    deflate.write(part)
    await new Promise<void>((resolve) => {
      deflate.flush(constants.Z_SYNC_FLUSH, () => resolve())
    })
    chunks.push(Buffer.concat(pending.splice(0)))
  }
  await new Promise<void>((resolve) => deflate.end(() => resolve()))
  if (pending.length > 0) chunks.push(Buffer.concat(pending.splice(0)))
  return chunks
}

describe('ZRLE 的 DEFLATE 流解压器', () => {
  it('CPIXEL 规则：32bpp/24 位真彩取 3 字节；16bpp 仍是 2 字节', () => {
    expect(zrleCpixelBytes(PREFERRED_PIXEL_FORMAT)).toBe(3)
    expect(
      zrleCpixelBytes({
        bitsPerPixel: 16,
        depth: 16,
        bigEndian: false,
        trueColour: true,
        redMax: 31,
        greenMax: 63,
        blueMax: 31,
        redShift: 11,
        greenShift: 5,
        blueShift: 0,
      }),
    ).toBe(2)
  })

  it('单段 zlib 流（含 final 块）能完整解压', () => {
    const data = Buffer.from('ZRLE single rect payload 1234567890'.repeat(20))
    const inflater = new ZrleInflater()
    expect(inflater.decompress(deflateSync(data)).equals(data)).toBe(true)
  })

  it('同一连接跨矩形复用 zlib 流：第二段可回溯第一段的字典', async () => {
    const part1 = Buffer.from('ABCD'.repeat(100))
    const part2 = Buffer.from('ABCD'.repeat(100) + 'WXYZ'.repeat(30))
    const [chunk1, chunk2] = await deflateFlushChunks([part1, part2])
    expect(chunk1).toBeDefined()
    expect(chunk2).toBeDefined()
    const inflater = new ZrleInflater()
    expect(inflater.decompress(chunk1!).equals(part1)).toBe(true)
    expect(inflater.decompress(chunk2!).equals(part2)).toBe(true)
  })
})

describe('ZRLE tile 解码', () => {
  it('raw tile（subencoding 0）→ RGBA，alpha=255', () => {
    const tile = Buffer.concat([
      Buffer.from([0]),
      cp(255, 0, 0),
      cp(0, 255, 0),
      cp(0, 0, 255),
      cp(255, 255, 255),
    ])
    const out = decodeTiles(tile, 2, 2)
    expect(pixel(out, 2, 0, 0)).toEqual([255, 0, 0, 255])
    expect(pixel(out, 2, 1, 0)).toEqual([0, 255, 0, 255])
    expect(pixel(out, 2, 0, 1)).toEqual([0, 0, 255, 255])
    expect(pixel(out, 2, 1, 1)).toEqual([255, 255, 255, 255])
  })

  it('solid tile（subencoding 1）铺满整个 tile', () => {
    const tile = Buffer.concat([Buffer.from([1]), cp(10, 20, 30)])
    const out = decodeTiles(tile, 3, 2)
    for (let y = 0; y < 2; y += 1) {
      for (let x = 0; x < 3; x += 1) expect(pixel(out, 3, x, y)).toEqual([10, 20, 30, 255])
    }
  })

  it('palette 2 色（1-bit，按行字节对齐，MSB-first）', () => {
    const tile = Buffer.concat([
      Buffer.from([2]),
      cp(0, 0, 0),
      cp(255, 255, 255),
      Buffer.from([0xa8]), // 1010 1000 → 1,0,1,0,1
      Buffer.from([0x50]), // 0101 0000 → 0,1,0,1,0
    ])
    const out = decodeTiles(tile, 5, 2)
    const row0 = [1, 0, 1, 0, 1].map((i) => (i === 1 ? [255, 255, 255, 255] : [0, 0, 0, 255]))
    const row1 = [0, 1, 0, 1, 0].map((i) => (i === 1 ? [255, 255, 255, 255] : [0, 0, 0, 255]))
    for (let x = 0; x < 5; x += 1) {
      expect(pixel(out, 5, x, 0)).toEqual(row0[x])
      expect(pixel(out, 5, x, 1)).toEqual(row1[x])
    }
  })

  it('palette 4 色（2-bit）与 5 色（4-bit，RFC 规定 5..16 用 4 bit）', () => {
    const palette4 = [cp(1, 0, 0), cp(2, 0, 0), cp(3, 0, 0), cp(4, 0, 0)]
    const tile4 = Buffer.concat([
      Buffer.from([4]),
      ...palette4,
      Buffer.from([0x1b]), // 00 01 10 11
    ])
    const out4 = decodeTiles(tile4, 4, 1)
    expect(pixel(out4, 4, 0, 0)).toEqual([1, 0, 0, 255])
    expect(pixel(out4, 4, 1, 0)).toEqual([2, 0, 0, 255])
    expect(pixel(out4, 4, 2, 0)).toEqual([3, 0, 0, 255])
    expect(pixel(out4, 4, 3, 0)).toEqual([4, 0, 0, 255])

    const palette5 = [cp(10, 0, 0), cp(20, 0, 0), cp(30, 0, 0), cp(40, 0, 0), cp(50, 0, 0)]
    const tile5 = Buffer.concat([
      Buffer.from([5]),
      ...palette5,
      Buffer.from([0x04, 0x20]), // 0000 0100 0010 0000 → 索引 0,4,2 + padding
    ])
    const out5 = decodeTiles(tile5, 3, 1)
    expect(pixel(out5, 3, 0, 0)).toEqual([10, 0, 0, 255])
    expect(pixel(out5, 3, 1, 0)).toEqual([50, 0, 0, 255])
    expect(pixel(out5, 3, 2, 0)).toEqual([30, 0, 0, 255])
  })

  it('多 tile 与非 64 倍数裁边（66x2）', () => {
    const tile = Buffer.concat([
      Buffer.from([1]),
      cp(255, 0, 0),
      Buffer.from([1]),
      cp(0, 0, 255),
    ])
    const out = decodeTiles(tile, 66, 2)
    expect(pixel(out, 66, 0, 0)).toEqual([255, 0, 0, 255])
    expect(pixel(out, 66, 63, 1)).toEqual([255, 0, 0, 255])
    expect(pixel(out, 66, 64, 0)).toEqual([0, 0, 255, 255])
    expect(pixel(out, 66, 65, 1)).toEqual([0, 0, 255, 255])
  })

  it('plain RLE（subencoding 128）：游程可跨行，255 进位', () => {
    const tile = Buffer.concat([
      Buffer.from([128]),
      cp(255, 0, 0),
      Buffer.from([2]), // length 1+2=3
      cp(0, 255, 0),
      Buffer.from([4]), // length 1+4=5
    ])
    const out = decodeTiles(tile, 4, 2)
    const flat = [0, 1, 2, 3, 4, 5, 6, 7]
    for (const i of flat) {
      const x = i % 4
      const y = Math.floor(i / 4)
      expect(pixel(out, 4, x, y)).toEqual(i < 3 ? [255, 0, 0, 255] : [0, 255, 0, 255])
    }

    const bigTile = Buffer.concat([
      Buffer.from([128]),
      cp(0, 0, 255),
      Buffer.from([255, 0]), // length 1+255+0=256
    ])
    const big = decodeTiles(bigTile, 16, 16)
    for (let i = 0; i < 256; i += 1) {
      expect(pixel(big, 16, i % 16, Math.floor(i / 16))).toEqual([0, 0, 255, 255])
    }
  })

  it('palette RLE（130..255）也能解码（TigerVNC 的 Indexed RLE）', () => {
    const tile = Buffer.concat([
      Buffer.from([130]), // paletteSize = 2
      cp(255, 0, 0),
      cp(0, 255, 0),
      Buffer.from([0x00]), // 单像素 index 0
      Buffer.from([0x81, 0x02]), // 游程：index 1，length=1+2=3
    ])
    const out = decodeTiles(tile, 2, 2)
    expect(pixel(out, 2, 0, 0)).toEqual([255, 0, 0, 255])
    expect(pixel(out, 2, 1, 0)).toEqual([0, 255, 0, 255])
    expect(pixel(out, 2, 0, 1)).toEqual([0, 255, 0, 255])
    expect(pixel(out, 2, 1, 1)).toEqual([0, 255, 0, 255])
  })

  it('截断/非法 subencoding/索引越界/多余字节都抛错', () => {
    const inflate = (data: Buffer): Buffer => new ZrleInflater().decompress(deflateSync(data))
    expect(() => decodeZrleTiles(inflate(Buffer.from([1, 10, 20])), 2, 2, PREFERRED_PIXEL_FORMAT)).toThrow()
    expect(() => decodeZrleTiles(inflate(Buffer.from([17])), 2, 2, PREFERRED_PIXEL_FORMAT)).toThrow()
    const badPalette = Buffer.concat([
      Buffer.from([3]), // 3 色 palette → 2-bit 索引
      cp(0, 0, 0),
      cp(255, 255, 255),
      cp(255, 0, 0),
      Buffer.from([0xc0]), // 索引 3（越界）+ 0
    ])
    expect(() => decodeZrleTiles(inflate(badPalette), 2, 1, PREFERRED_PIXEL_FORMAT)).toThrow()
    const trailing = Buffer.concat([Buffer.from([1]), cp(1, 2, 3), Buffer.from([0])])
    expect(() => decodeZrleTiles(inflate(trailing), 2, 2, PREFERRED_PIXEL_FORMAT)).toThrow()
  })
})
