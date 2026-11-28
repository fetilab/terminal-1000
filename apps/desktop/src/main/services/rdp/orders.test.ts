// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

/**
 * 绘图指令（primary orders）解析单测。
 *
 * 这里用的字节向量**不是自己编的**，而是 [MS-RDPEGDI] 第 4 章里微软自己给出的
 * 带注释的报文示例（4.1.3 PatBlt、4.1.9 MemBlt、4.1.6 MultiOpaqueRect）。
 * 用规范作者的样例做断言，等于把"字段顺序 + fieldFlags 位序 + 增量语义"
 * 三件事一起校准了 —— 这三件事错任何一件，画面都会整体错位而不会报错。
 */

import { describe, expect, it } from 'vitest'
import { ByteReader } from './protocol/buffer'
import { createOrderState, parseOrders } from './protocol/orders'
import type { OrderCommand } from './protocol/orders'

/** 把若干 order 字节包成一条 ORDERS 更新（numberOrders + pad2Octets） */
function ordersUpdate(...orders: number[][]): ByteReader {
  const bytes = [orders.length & 0xff, (orders.length >> 8) & 0xff, 0x00, 0x00]
  for (const o of orders) bytes.push(...o)
  return new ByteReader(Buffer.from(bytes))
}

function collect(...orders: number[][]): { cmds: OrderCommand[]; unknown: string[] } {
  const cmds: OrderCommand[] = []
  const unknown: string[] = []
  parseOrders(
    ordersUpdate(...orders),
    createOrderState(),
    (c) => cmds.push(c),
    (name) => unknown.push(name),
  )
  return { cmds, unknown }
}

describe('PATBLT（[MS-RDPEGDI] 4.1.3 的官方样例）', () => {
  it('解析出矩形与前景色', () => {
    const { cmds } = collect([
      0x09, 0x01, 0x7f, 0x02,
      0x1a, 0x00, // nLeftRect = 26
      0xc3, 0x01, // nTopRect = 451
      0x0d, 0x00, // nWidth = 13
      0x0d, 0x00, // nHeight = 13
      0xf0, // bRop = 240 (PATCOPY)
      0xff, 0xff, 0x00, // BackColor
      0x5b, 0xef, 0x00, // ForeColor
      0x81, // BrushStyle = BMF_1BPP | TS_CACHED_BRUSH
    ])
    expect(cmds).toEqual([
      { k: 'patblt', x: 26, y: 451, w: 13, h: 13, color: 0x5bef00, rop: 0xf0 },
    ])
  })
})

describe('MEMBLT（[MS-RDPEGDI] 4.1.9 的官方样例）', () => {
  it('fieldFlags 高位字节被省略（controlFlags 带 0x40）时仍能正确解析', () => {
    const { cmds, unknown } = collect([
      0x49, // STANDARD | TYPE_CHANGE | ZERO_FIELD_BYTE_BIT0（flags 只有 1 字节）
      0x0d, // orderType = MEMBLT
      0x97, // fieldFlags 低字节 = 0x97 → 字段 1,2,3,5,8 存在
      0xff, 0x00, // cacheId = 255
      0x02, 0x00, // nLeftRect = 2
      0x06, 0x01, // nTopRect = 262
      0x15, 0x00, // nHeight = 21
      0x15, 0x00, // nYSrc = 21
    ])
    expect(unknown).toEqual([])
    expect(cmds).toEqual([
      {
        k: 'memblt',
        cacheId: 255,
        cacheIndex: 0,
        x: 2,
        y: 262,
        w: 0, // nWidth 未出现 → 沿用初值 0
        h: 21,
        srcX: 0,
        srcY: 21,
        rop: 0,
      },
    ])
  })
})

describe('MULTI_OPAQUERECT（[MS-RDPEGDI] 4.1.6 的官方样例）', () => {
  it('Delta-Encoded Rectangles 逐个累加，颜色字段缺省时沿用上次', () => {
    const { cmds } = collect([
      0x09,
      0x12,
      0xbf, 0x01, // fieldFlags = 0x01bf → 字段 1-6, 8-9
      0x87, 0x01, // nLeftRect = 391
      0x1c, 0x01, // nTopRect = 284
      0xf1, 0x00, // nWidth = 241
      0x12, 0x00, // nHeight = 18
      0x5c, // RedOrPaletteIndex = 0x5c
      0xef, // Green = 0xef
      // Blue 不出现 → 沿用 0
      0x04, // nDeltaEntries = 4
      0x16, 0x00, // CodedDeltaList：2 字节头，22 字节数据
      0x08, 0x40, // zeroBits
      0x81, 0x87, 0x81, 0x1c, 0x80, 0xf1, 0x01,
      0x01, 0x01, 0x10,
      0x80, 0xf0,
      0x01, 0x10,
      0xff, 0x10, 0x10, 0x80, 0xf1, 0x01,
    ])
    expect(cmds).toEqual([
      { k: 'solidrect', x: 391, y: 284, w: 241, h: 1, color: 0x5cef00 },
      { k: 'solidrect', x: 391, y: 285, w: 1, h: 16, color: 0x5cef00 },
      { k: 'solidrect', x: 631, y: 285, w: 1, h: 16, color: 0x5cef00 },
      { k: 'solidrect', x: 391, y: 301, w: 241, h: 1, color: 0x5cef00 },
    ])
  })
})

describe('DSTBLT', () => {
  it('5 个字段全在时按 2 字节坐标读', () => {
    const { cmds } = collect([
      0x09, 0x00, 0x1f,
      0x64, 0x00, // nLeftRect = 100
      0xc8, 0x00, // nTopRect = 200
      0x32, 0x00, // nWidth = 50
      0x1e, 0x00, // nHeight = 30
      0x55, // bRop = DSTINVERT
    ])
    expect(cmds).toEqual([{ k: 'dstblt', x: 100, y: 200, w: 50, h: 30, rop: 0x55 }])
  })

  it('没有 TS_TYPE_CHANGE 时沿用上一个 order 类型，只更新变了字段', () => {
    const { cmds } = collect(
      [0x09, 0x00, 0x1f, 0x64, 0x00, 0xc8, 0x00, 0x32, 0x00, 0x1e, 0x00, 0x55],
      // 只有 bRop（字段 5）变化，且没带 TYPE_CHANGE
      [0x01, 0x10, 0x00],
    )
    expect(cmds).toEqual([
      { k: 'dstblt', x: 100, y: 200, w: 50, h: 30, rop: 0x55 },
      { k: 'dstblt', x: 100, y: 200, w: 50, h: 30, rop: 0x00 },
    ])
  })

  it('fieldFlags 整字节为 0 时线上不发它（BIT0），所有字段沿用', () => {
    const { cmds } = collect(
      [0x09, 0x00, 0x1f, 0x64, 0x00, 0xc8, 0x00, 0x32, 0x00, 0x1e, 0x00, 0x55],
      [0x41], // STANDARD | ZERO_FIELD_BYTE_BIT0，后面一个字节都没有
    )
    expect(cmds).toHaveLength(2)
    expect(cmds[1]).toEqual({ k: 'dstblt', x: 100, y: 200, w: 50, h: 30, rop: 0x55 })
  })

  it('TS_DELTA_COORDINATES 时坐标是 1 字节增量', () => {
    const { cmds } = collect(
      [0x09, 0x00, 0x1f, 0x64, 0x00, 0xc8, 0x00, 0x32, 0x00, 0x1e, 0x00, 0x55],
      // controlFlags 0x19 = STANDARD | TYPE_CHANGE | DELTA_COORDS
      [0x19, 0x00, 0x1f, 0x05, 0xfb, 0x02, 0x02, 0x55],
    )
    // 100+5=105, 200-5=195, 50+2=52, 30+2=32
    expect(cmds[1]).toEqual({ k: 'dstblt', x: 105, y: 195, w: 52, h: 32, rop: 0x55 })
  })
})

describe('SCRBLT', () => {
  it('带源坐标', () => {
    const { cmds } = collect([
      0x09, 0x02, 0x7f,
      0x00, 0x01, // nLeftRect = 256
      0x10, 0x00, // nTopRect = 16
      0x20, 0x00, // nWidth = 32
      0x40, 0x00, // nHeight = 64
      0xcc, // bRop = SRCCOPY
      0x08, 0x00, // nXSrc = 8
      0x18, 0x00, // nYSrc = 24
    ])
    expect(cmds).toEqual([
      { k: 'scrblt', x: 256, y: 16, w: 32, h: 64, srcX: 8, srcY: 24, rop: 0xcc },
    ])
  })
})

describe('容错', () => {
  it('未声明的 order 类型：报告并停止，不抛异常', () => {
    const { cmds, unknown } = collect([0x09, 0x1b /* GLYPH_INDEX */, 0x00, 0x00])
    expect(cmds).toEqual([])
    expect(unknown).toHaveLength(1)
  })

  it('secondary order：报告并停止', () => {
    const { cmds, unknown } = collect([0x02, 0x00, 0x00, 0x00, 0x00, 0x00])
    expect(cmds).toEqual([])
    expect(unknown).toEqual(['SECONDARY'])
  })

  it('数据被截断时不越界', () => {
    const { cmds } = collect([0x09, 0x00, 0x1f, 0x64, 0x00])
    expect(cmds).toEqual([])
  })

  it('numberOrders 为 0 时什么都不做', () => {
    const { cmds } = collect()
    expect(cmds).toEqual([])
  })
})
