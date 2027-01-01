// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

/**
 * RDP 6.0 平面位图（32bpp 压缩）解码单测。
 *
 * 用例是**真实服务端报文**：从一个 1280×800 的 RDP 会话里抓下来的第一块
 * 64×64 位图。当时远端整屏是纯色 `#3366cc`，所以这块位图必须解出 64×64 个
 * 完全相同、值为 `#3366cc` 的像素。
 *
 * 这条用例的价值：平面编码的坑全在细节里（控制字节的高低 4 位语义、
 * `nRun==1/2` 的长度扩展、后续行的 zigzag 增量），任何一处理解错，
 * 解出来就是"一片黑"或"雪花"，但**不会报错** —— 只有跟期望像素比对才抓得住。
 */

import { describe, expect, it } from 'vitest'
import { decodeBitmap, decodePlanar } from '@t1000/shared'

/** 真实报文：64×64、32bpp、compressed，整块是 #3366cc */
const SAMPLE_HEX = [
  '101fffd203f211f211f211f211f211f211f211f211f211f211f211f211f211f2' +
  '11f211f211f211f211f211f211f211f211f211f211f211f211f211f211f211f2' +
  '11f211f211f211f211f211f211f211f211f211f211f211f211f211f211f211f2' +
  '11f211f211f211f211f211f211f211f211f211f211f211f211f211f211f211f2' +
  '11f2111f33d203f211f211f211f211f211f211f211f211f211f211f211f211f2' +
  '11f211f211f211f211f211f211f211f211f211f211f211f211f211f211f211f2' +
  '11f211f211f211f211f211f211f211f211f211f211f211f211f211f211f211f2' +
  '11f211f211f211f211f211f211f211f211f211f211f211f211f211f211f211f2' +
  '11f211f2111f66d203f211f211f211f211f211f211f211f211f211f211f211f2' +
  '11f211f211f211f211f211f211f211f211f211f211f211f211f211f211f211f2' +
  '11f211f211f211f211f211f211f211f211f211f211f211f211f211f211f211f2' +
  '11f211f211f211f211f211f211f211f211f211f211f211f211f211f211f211f2' +
  '11f211f211f2111fccd203f211f211f211f211f211f211f211f211f211f211f2' +
  '11f211f211f211f211f211f211f211f211f211f211f211f211f211f211f211f2' +
  '11f211f211f211f211f211f211f211f211f211f211f211f211f211f211f211f2' +
  '11f211f211f211f211f211f211f211f211f211f211f211f211f211f211f211f2' +
  '11f211f211f211f211'
].join('')

function sample(): Uint8Array {
  return new Uint8Array(Buffer.from(SAMPLE_HEX, 'hex'))
}

describe('RDP 6.0 平面位图解码（[MS-RDPEGDI] 2.2.2.5）', () => {
  it('真实报文解出整块 #3366cc', () => {
    const rgba = decodePlanar(sample(), 64, 64)
    expect(rgba.length).toBe(64 * 64 * 4)
    const want = [0x33, 0x66, 0xcc, 255]
    let bad = 0
    for (let i = 0; i < rgba.length; i += 4) {
      if (rgba[i] !== want[0] || rgba[i + 1] !== want[1] || rgba[i + 2] !== want[2] || rgba[i + 3] !== want[3]) {
        bad += 1
      }
    }
    expect(bad).toBe(0)
  })

  it('首字节是平面头（0x10 = 逐平面 RLE、含 alpha 平面）', () => {
    const head = sample()[0] ?? 0
    expect(head & 0x10).toBe(0x10)
    expect(head & 0x20).toBe(0)
    expect(head & 0x07).toBe(0)
  })

  it('alpha 恒为 255（服务端常给 0，直接用会整块透明）', () => {
    const rgba = decodePlanar(sample(), 64, 64)
    for (let i = 3; i < rgba.length; i += 4) expect(rgba[i]).toBe(255)
  })

  it('decodeBitmap 对 32bpp 压缩数据自动选平面解码', () => {
    const rgba = decodeBitmap({
      data: sample(),
      width: 64,
      height: 64,
      bpp: 32,
      compressed: true,
    })
    expect([rgba[0], rgba[1], rgba[2], rgba[3]]).toEqual([0x33, 0x66, 0xcc, 255])
  })

  it('数据截断时不抛异常（宁可少画一块，不能把连接搞死）', () => {
    // 只给 40 字节：连 alpha 平面都解不完，但绝不能抛
    for (const cut of [1, 5, 40, 200]) {
      const rgba = decodePlanar(sample().subarray(0, cut), 64, 64)
      expect(rgba.length).toBe(64 * 64 * 4)
    }
  })

  it('未压缩平面（头里没有 0x10）走裸字节路径', () => {
    // 2×2：header=0x20（bit5 = 无 alpha 平面；bit4 未置 = 不压缩）
    // 之后依次是 R 平面 4 字节、G 平面 4 字节、B 平面 4 字节
    const data = new Uint8Array([0x20, 10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120])
    const rgba = decodePlanar(data, 2, 2)
    const px = (i: number): number[] => [
      rgba[i * 4] ?? -1,
      rgba[i * 4 + 1] ?? -1,
      rgba[i * 4 + 2] ?? -1,
      rgba[i * 4 + 3] ?? -1,
    ]
    expect(px(0)).toEqual([10, 50, 90, 255])
    expect(px(1)).toEqual([20, 60, 100, 255])
    expect(px(3)).toEqual([40, 80, 120, 255])
  })

  it('planar 位图默认按 bottom-up 翻转，bottomUp:false 则保持原序', () => {
    // 1×2，未压缩：源行0=(10,50,90) 是底行，源行1=(20,60,100) 是顶行
    const data = new Uint8Array([0x20, 10, 20, 50, 60, 90, 100])
    const topDown = decodeBitmap({
      data,
      width: 1,
      height: 2,
      bpp: 32,
      compressed: true,
      bottomUp: false,
    })
    expect(Array.from(topDown)).toEqual([10, 50, 90, 255, 20, 60, 100, 255])
    const bottomUp = decodeBitmap({
      data,
      width: 1,
      height: 2,
      bpp: 32,
      compressed: true,
    })
    expect(Array.from(bottomUp)).toEqual([20, 60, 100, 255, 10, 50, 90, 255])
  })
})
