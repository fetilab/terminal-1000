// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

/**
 * 位图更新数据（TS_UPDATE_BITMAP_DATA / TS_BITMAP_DATA，[MS-RDPBCGR] 2.2.9.1.1.3.1.1.3）。
 *
 * 这里**只做结构解析，不解码像素**：切出每个矩形的位置、色深、压缩标志与
 * 一段原始数据（零拷贝 subarray），交给渲染层解 RLE。理由见 `update-types.ts`。
 *
 * 关键字段：
 * - `flags & 0x0001` = BITMAP_COMPRESSION（数据是 RLE）
 * - `flags & 0x0400` = NO_BITMAP_COMPRESSION_HDR（**没有**那 8 字节压缩头）
 * 这两个组合决定了数据起点，是"画面花屏/错位"最常见的根因。
 */

import { writeFileSync } from 'node:fs'
import { ByteReader } from './buffer'

/** 只落盘第一块（排障用，避免刷爆磁盘） */
let dumped = false

export const BITMAP_COMPRESSION = 0x0001
export const NO_BITMAP_COMPRESSION_HDR = 0x0400

export interface BitmapRect {
  x: number
  y: number
  width: number
  height: number
  bitsPerPixel: number
  flags: number
  compressed: boolean
  /** 原始数据（RLE 或未压缩像素） */
  data: Buffer
  /** 未压缩时的行字节数（压缩时来自压缩头，供解码器校验） */
  scanWidth: number
  /** 未压缩总字节数（压缩时来自压缩头） */
  uncompressedSize: number
}

/**
 * 解析一个 UPDATE_BITMAP_DATA。
 *
 * 有两种入口：
 * - 慢速路径：`updateType` 已经被外层读掉（传入 `hasUpdateType: false`）
 * - 快速路径：整个 TS_UPDATE_BITMAP_DATA 都在（`hasUpdateType: true`）
 */
export function parseBitmapUpdate(r: ByteReader, hasUpdateType: boolean): BitmapRect[] {
  if (hasUpdateType) {
    const updateType = r.u16()
    if (updateType !== 0x0001) throw new Error(`期望 UPDATE_BITMAP_DATA(0x0001)，实际 0x${updateType.toString(16)}`)
  }
  const count = r.u16()
  const out: BitmapRect[] = []
  for (let i = 0; i < count; i += 1) {
    const destLeft = r.u16()
    const destTop = r.u16()
    r.u16() // destRight（与 left+width-1 冗余）
    r.u16() // destBottom
    const width = r.u16()
    const height = r.u16()
    const bitsPerPixel = r.u16()
    const flags = r.u16()
    let bitmapLength = r.u16()

    const compressed = (flags & BITMAP_COMPRESSION) !== 0
    let scanWidth = 0
    let uncompressedSize = 0
    if (compressed && (flags & NO_BITMAP_COMPRESSION_HDR) === 0) {
      // TS_CD_HEADER：cbCompFirstRowSize, cbCompMainBodySize, cbScanWidth, cbUncompressedSize。
      //
      // 数据长度取 **cbCompMainBodySize**（对齐 FreeRDP `update_read_bitmap_data`：
      // `bitmapData->bitmapLength = bitmapData->cbCompMainBodySize`）。
      // 不要用 `bitmapLength - 8`：[MS-RDPBCGR] 说 bitmapLength 覆盖"压缩头 + 数据"，
      // 但实际服务端（FreeRDP shadow / Windows）这里给的就是纯压缩数据长度 ——
      // 按 `-8` 算会少读 8 字节，后面所有矩形整体错位，最终表现为
      // `RDP 数据不足：需要 2 字节` 直接抛异常。
      r.u16() // cbCompFirstRowSize（规范说恒为 1，实测服务端给 0，别用）
      const mainBody = r.u16()
      scanWidth = r.u16()
      uncompressedSize = r.u16()
      if (mainBody > 0) bitmapLength = mainBody
      else bitmapLength = Math.max(0, bitmapLength - 8)
    }
    // 直接引用入站缓冲的切片：fastpath/slowpath 在同一个同步回调里立刻
    // base64 编码，不会在 parse 返回后再访问它；省掉每块位图一次拷贝。
    const data = r.bytes(Math.min(bitmapLength, r.remaining))
    if (process.env.T1000_RDP_BITMAP_DUMP !== undefined && !dumped) {
      // 把第一块位图落盘，供离线分析（画面解不出来时最省时间的办法）
      dumped = true
      writeFileSync(process.env.T1000_RDP_BITMAP_DUMP, data)
    }
    if (process.env.T1000_RDP_BITMAP_DEBUG === '1') {
      // 排"位图错位/整块黑"时唯一有效的手段：把结构字段与数据头一起打出来。
      // 只看结构数值就能判断"8 字节压缩头到底在不在"。
      process.stderr.write(
        `[bitmap] ${String(destLeft)},${String(destTop)} ${String(width)}x${String(height)} ` +
          `bpp=${String(bitsPerPixel)} flags=0x${flags.toString(16)} len=${String(bitmapLength)} ` +
          `scanW=${String(scanWidth)} uncomp=${String(uncompressedSize)} ` +
          `head=${data.subarray(0, 12).toString('hex')}\n`,
      )
    }
    out.push({
      x: destLeft,
      y: destTop,
      width,
      height,
      bitsPerPixel,
      flags,
      compressed,
      data,
      scanWidth,
      uncompressedSize,
    })
  }
  return out
}
