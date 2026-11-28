// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

/**
 * Interleaved RLE 解码器单测。
 *
 * 用例全部是**手工算好的字节向量**（不是"用自己写的编码器再解回来"那种自证），
 * 每一条都对应 [MS-RDPBCGR] 3.1.9.2 里的一种 order。RDP 的 RLE 有三个独立的
 * 长度前缀表（常规 / FGBG / LITE）+ 一个 MEGA 表，差一位就是整屏雪花，
 * 所以每种都要单独立一条断言。
 */

import { describe, expect, it } from 'vitest'
import {
  expandToRgba,
  extractCodeId,
  extractRunLength,
  decodeBitmap,
  decodeInterleavedRle,
  RLE_CODE,
} from '@t1000/shared'

/** 取像素（原始像素缓冲，按 bpp 宽度读） */
function px(buf: Uint8Array, i: number, pbytes: number): number {
  const o = i * pbytes
  if (pbytes === 1) return buf[o] ?? 0
  if (pbytes === 2) return (buf[o] ?? 0) | ((buf[o + 1] ?? 0) << 8)
  return (buf[o] ?? 0) | ((buf[o + 1] ?? 0) << 8) | ((buf[o + 2] ?? 0) << 16)
}

describe('extractCodeId', () => {
  it('常规 order 取高 3 位', () => {
    expect(extractCodeId(0x00)).toBe(RLE_CODE.REGULAR_BG_RUN)
    expect(extractCodeId(0x1f)).toBe(RLE_CODE.REGULAR_BG_RUN)
    expect(extractCodeId(0x20)).toBe(RLE_CODE.REGULAR_FG_RUN)
    expect(extractCodeId(0x40)).toBe(RLE_CODE.REGULAR_FGBG_IMAGE)
    expect(extractCodeId(0x63)).toBe(RLE_CODE.REGULAR_COLOR_RUN)
    expect(extractCodeId(0x9f)).toBe(RLE_CODE.REGULAR_COLOR_IMAGE)
  })

  it('LITE order 取高 4 位', () => {
    expect(extractCodeId(0xc5)).toBe(RLE_CODE.LITE_SET_FG_FG_RUN)
    expect(extractCodeId(0xd3)).toBe(RLE_CODE.LITE_SET_FG_FGBG_IMAGE)
    expect(extractCodeId(0xe7)).toBe(RLE_CODE.LITE_DITHERED_RUN)
  })

  it('MEGA / SPECIAL 整字节就是码', () => {
    expect(extractCodeId(0xf0)).toBe(RLE_CODE.MEGA_MEGA_BG_RUN)
    expect(extractCodeId(0xfd)).toBe(RLE_CODE.SPECIAL_WHITE)
    expect(extractCodeId(0xfe)).toBe(RLE_CODE.SPECIAL_BLACK)
    expect(extractCodeId(0xfa)).toBe(RLE_CODE.SPECIAL_FGBG_2)
  })
})

describe('extractRunLength', () => {
  const b = (...n: number[]): Uint8Array => new Uint8Array(n)

  it('常规前缀：低 5 位；为 0 时下一字节 +32', () => {
    // 0x63 = COLOR_RUN | len 3
    expect(extractRunLength(RLE_CODE.REGULAR_COLOR_RUN, b(0x63), 0)).toEqual({ len: 3, adv: 1 })
    // 长度位为 0 → 读下一字节 + 32
    expect(extractRunLength(RLE_CODE.REGULAR_BG_RUN, b(0x00, 0x00), 0)).toEqual({ len: 32, adv: 2 })
    expect(extractRunLength(RLE_CODE.REGULAR_BG_RUN, b(0x00, 0x0f), 0)).toEqual({ len: 47, adv: 2 })
  })

  it('FGBG 前缀：低 5 位 ×8；为 0 时下一字节 +1', () => {
    expect(extractRunLength(RLE_CODE.REGULAR_FGBG_IMAGE, b(0x41), 0)).toEqual({ len: 8, adv: 1 })
    expect(extractRunLength(RLE_CODE.REGULAR_FGBG_IMAGE, b(0x42), 0)).toEqual({ len: 16, adv: 1 })
    expect(extractRunLength(RLE_CODE.REGULAR_FGBG_IMAGE, b(0x40, 0x07), 0)).toEqual({
      len: 8,
      adv: 2,
    })
  })

  it('LITE 前缀：低 4 位；为 0 时下一字节 +16', () => {
    expect(extractRunLength(RLE_CODE.LITE_SET_FG_FG_RUN, b(0xc5), 0)).toEqual({ len: 5, adv: 1 })
    expect(extractRunLength(RLE_CODE.LITE_SET_FG_FG_RUN, b(0xc0, 0x00), 0)).toEqual({
      len: 16,
      adv: 2,
    })
  })

  it('MEGA 前缀：固定 2 字节小端', () => {
    expect(extractRunLength(RLE_CODE.MEGA_MEGA_BG_RUN, b(0xf0, 0x34, 0x12), 0)).toEqual({
      len: 0x1234,
      adv: 3,
    })
  })
})

describe('decodeInterleavedRle', () => {
  it('SPECIAL_WHITE / SPECIAL_BLACK 各写一个像素', () => {
    const buf = decodeInterleavedRle(new Uint8Array([0xfd, 0xfe, 0xfd, 0xfe]), 4, 1, 8)
    expect([0, 1, 2, 3].map((i) => px(buf, i, 1))).toEqual([0xff, 0x00, 0xff, 0x00])
  })

  it('COLOR_RUN 写固定颜色（BGR 小端）', () => {
    // 0x63 = COLOR_RUN(3) | len 3，随后 3 字节像素 33 22 11 → BGR = 0x112233
    const buf = decodeInterleavedRle(new Uint8Array([0x63, 0x33, 0x22, 0x11]), 3, 1, 24)
    expect([0, 1, 2].map((i) => px(buf, i, 3))).toEqual([0x112233, 0x112233, 0x112233])
  })

  it('第二行的 BG_RUN 复刻上一行（行间差分）', () => {
    // 第 1 行 8 个白点，第 2 行 BG_RUN 长度 8 → 全部取上一行的值（白）
    const src = new Uint8Array([0xfd, 0xfd, 0xfd, 0xfd, 0xfd, 0xfd, 0xfd, 0xfd, 0x08])
    const buf = decodeInterleavedRle(src, 8, 2, 8)
    expect([0, 1, 2, 3, 4, 5, 6, 7].map((i) => px(buf, i, 1))).toEqual(Array(8).fill(0xff))
    expect([8, 9, 10, 11, 12, 13, 14, 15].map((i) => px(buf, i, 1))).toEqual(Array(8).fill(0xff))
  })

  it('首行 FGBG_IMAGE：掩码位写前景色、其余写黑', () => {
    // 0x41 = FGBG_IMAGE(2) | len 1 → runLength 8；掩码 0x0F → 前 4 个前景（白），后 4 个黑
    const buf = decodeInterleavedRle(new Uint8Array([0x41, 0x0f]), 8, 1, 8)
    expect([0, 1, 2, 3].map((i) => px(buf, i, 1))).toEqual([0xff, 0xff, 0xff, 0xff])
    expect([4, 5, 6, 7].map((i) => px(buf, i, 1))).toEqual([0, 0, 0, 0])
  })

  it('第二行 FGBG_IMAGE 与上一行做异或（前景为白 → 取反）', () => {
    // 第一行全白；第二行掩码 0x0F：前 4 个 white^white=0（黑），后 4 个保持白
    const src = new Uint8Array([
      0xfd, 0xfd, 0xfd, 0xfd, 0xfd, 0xfd, 0xfd, 0xfd,
      0x41, 0x0f,
    ])
    const buf = decodeInterleavedRle(src, 8, 2, 8)
    expect([8, 9, 10, 11].map((i) => px(buf, i, 1))).toEqual([0, 0, 0, 0])
    expect([12, 13, 14, 15].map((i) => px(buf, i, 1))).toEqual([0xff, 0xff, 0xff, 0xff])
  })

  it('BG_RUN 后紧跟 BG_RUN 要补一个前景像素（fInsertFgPel）', () => {
    // 一行 8 像素：第一个 BG_RUN 长度 4（首行 → 4 个黑），
    // 第二个 BG_RUN 长度 4：首个像素写 fgPel（白），其余 3 个取上一行（首行 → 黑）
    const src = new Uint8Array([0x04, 0x04])
    const buf = decodeInterleavedRle(src, 8, 1, 8)
    expect([0, 1, 2, 3].map((i) => px(buf, i, 1))).toEqual([0, 0, 0, 0])
    expect(px(buf, 4, 1)).toBe(0xff)
    expect([5, 6, 7].map((i) => px(buf, i, 1))).toEqual([0, 0, 0])
  })

  it('SET_FG 变体从流里读前景色', () => {
    // 0xc4 = LITE_SET_FG_FG_RUN | len 4，随后一字节前景 0x42
    const buf = decodeInterleavedRle(new Uint8Array([0xc4, 0x42]), 4, 1, 8)
    expect([0, 1, 2, 3].map((i) => px(buf, i, 1))).toEqual([0x42, 0x42, 0x42, 0x42])
  })

  it('DITHERED_RUN 交替写两个颜色', () => {
    // 0xe2 = LITE_DITHERED_RUN | len 2 → 4 个像素；两字节 0x11 / 0x22
    const buf = decodeInterleavedRle(new Uint8Array([0xe2, 0x11, 0x22]), 4, 1, 8)
    expect([0, 1, 2, 3].map((i) => px(buf, i, 1))).toEqual([0x11, 0x22, 0x11, 0x22])
  })

  it('MEGA_MEGA_COLOR_IMAGE 逐像素拷 24bpp', () => {
    // 0xf4 + len(2B LE)=2，然后两个 BGR 三元组
    const src = new Uint8Array([0xf4, 0x02, 0x00, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66])
    const buf = decodeInterleavedRle(src, 2, 1, 24)
    expect(px(buf, 0, 3)).toBe(0x332211)
    expect(px(buf, 1, 3)).toBe(0x665544)
  })

  it('16bpp 走 2 字节像素', () => {
    // 0x22 = FG_RUN(1) | len 2（0x20|0x02）；首行写白色 0xFFFF
    const buf = decodeInterleavedRle(new Uint8Array([0x22]), 2, 1, 16)
    expect([0, 1].map((i) => px(buf, i, 2))).toEqual([0xffff, 0xffff])
  })

  it('SPECIAL_FGBG_1 用固定图案 0x03', () => {
    const buf = decodeInterleavedRle(new Uint8Array([0xf9]), 8, 1, 8)
    expect([0, 1, 2, 3, 4, 5, 6, 7].map((i) => px(buf, i, 1))).toEqual([
      0xff, 0xff, 0, 0, 0, 0, 0, 0,
    ])
  })

  it('SPECIAL_FGBG_2 用固定图案 0x05', () => {
    const buf = decodeInterleavedRle(new Uint8Array([0xfa]), 8, 1, 8)
    expect([0, 1, 2, 3, 4, 5, 6, 7].map((i) => px(buf, i, 1))).toEqual([
      0xff, 0, 0xff, 0, 0, 0, 0, 0,
    ])
  })

  it('数据截断时不越界、不抛异常', () => {
    // 声称 100 像素但只给了 3 个 SPECIAL_WHITE
    const buf = decodeInterleavedRle(new Uint8Array([0xfd, 0xfd, 0xfd]), 100, 1, 8)
    expect(buf.length).toBe(100)
    expect(px(buf, 0, 1)).toBe(0xff)
    expect(px(buf, 99, 1)).toBe(0)
  })
})

describe('expandToRgba', () => {
  it('24bpp BGR → RGBA 且 A=255', () => {
    const raw = new Uint8Array([0x11, 0x22, 0x33]) // B=11 G=22 R=33
    const rgba = expandToRgba(raw, 1, 1, 24)
    expect([...rgba]).toEqual([0x33, 0x22, 0x11, 255])
  })

  it('32bpp 强制不透明（服务端 alpha 恒为 0）', () => {
    const raw = new Uint8Array([0x11, 0x22, 0x33, 0x00])
    const rgba = expandToRgba(raw, 1, 1, 32)
    expect([...rgba]).toEqual([0x33, 0x22, 0x11, 255])
  })

  it('16bpp RGB565 展开', () => {
    // 0xF800 = 纯红
    const raw = new Uint8Array([0x00, 0xf8])
    expect([...expandToRgba(raw, 1, 1, 16)]).toEqual([255, 0, 0, 255])
  })

  it('8bpp 查调色板（RGB 顺序）', () => {
    const pal = new Uint8Array([10, 20, 30, 40, 50, 60])
    const rgba = expandToRgba(new Uint8Array([1, 0]), 2, 1, 8, pal)
    expect([...rgba]).toEqual([40, 50, 60, 255, 10, 20, 30, 255])
  })

  it('自适应翻转：bottomUp 时第一行落到图像最后一行', () => {
    // 两行 24bpp：流里第一行红、第二行蓝 → 翻转后 y=0 是蓝
    const raw = new Uint8Array([0x00, 0x00, 0xff, 0xff, 0x00, 0x00])
    const rgba = expandToRgba(raw, 1, 2, 24, null, true)
    expect([...rgba.subarray(0, 4)]).toEqual([0, 0, 255, 255])
    expect([...rgba.subarray(4, 8)]).toEqual([255, 0, 0, 255])
  })
})

describe('decodeBitmap', () => {
  it('24bpp 压缩数据走 interleaved（32bpp 改走平面编码，见 planar.test.ts）', () => {
    // COLOR_RUN 2 像素 BGR=(00,00,ff) → 红
    const data = new Uint8Array([0x62, 0x00, 0x00, 0xff])
    const rgba = decodeBitmap({ data, width: 2, height: 1, bpp: 24, compressed: true })
    expect([...rgba]).toEqual([255, 0, 0, 255, 255, 0, 0, 255])
  })

  it('未压缩 32bpp 自下而上翻转', () => {
    // 流序第一行（图像底行）蓝，第二行（图像顶行）绿
    const data = new Uint8Array([0xff, 0, 0, 0, 0, 0xff, 0, 0])
    const rgba = decodeBitmap({ data, width: 1, height: 2, bpp: 32, compressed: false })
    expect([...rgba.subarray(0, 4)]).toEqual([0, 255, 0, 255])
    expect([...rgba.subarray(4, 8)]).toEqual([0, 0, 255, 255])
  })
})
