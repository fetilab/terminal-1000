// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

/**
 * 渲染层可用的 VNC 解码器（纯 Uint8Array，不依赖 Node Buffer）。
 *
 * 桌面 Electron 主进程只转发编码后的矩形数据（Hextile/Raw），由渲染层解码：
 * 每帧 4MB RGBA 的跨进程拷贝变成几 KB~几十 KB 的压缩数据。
 * 像素格式约定为 little-endian RGBA（redShift=0, greenShift=8, blueShift=16），
 * 与 ImageData 字节序一致。
 */

export const VNC_ENCODING_RAW = 0
export const VNC_ENCODING_COPY_RECT = 1
export const VNC_ENCODING_HEXTILE = 5

const HEXTILE_TILE = 16
const RAW_TILE = 1
const BG_SPECIFIED = 2
const FG_SPECIFIED = 4
const ANY_SUBRECTS = 8
const SUBRECTS_COLOURED = 16

class VncDecodeError extends Error {}

/** 把 Hextile 矩形（32bpp RGBA 小端）直接解码到目标 RGBA 缓冲（长度至少 w*h*4） */
export function decodeHextileRgbaInto(
  data: Uint8Array,
  width: number,
  height: number,
  out: Uint8Array | Uint8ClampedArray,
): void {
  if (width <= 0 || height <= 0) return
  const needLen = width * height * 4
  if (out.length < needLen) throw new VncDecodeError('输出缓冲太小')
  if ((out.byteOffset & 3) !== 0) throw new VncDecodeError('输出缓冲未 4 字节对齐')
  const out32 = new Uint32Array(out.buffer, out.byteOffset, width * height)
  const dataLen = data.length
  let pos = 0
  // 默认均为不透明色；每个 tile 都会至少铺一次背景，因此不需要最后再遍历整屏补 alpha
  let background = 0xff000000
  let foreground = 0xff000000

  for (let tileY = 0; tileY < height; tileY += HEXTILE_TILE) {
    const tileHeight = Math.min(HEXTILE_TILE, height - tileY)
    for (let tileX = 0; tileX < width; tileX += HEXTILE_TILE) {
      const tileWidth = Math.min(HEXTILE_TILE, width - tileX)
      if (pos >= dataLen) throw new VncDecodeError('Hextile 数据不完整')
      const subencoding = data[pos]!
      pos += 1

      if ((subencoding & RAW_TILE) !== 0) {
        const size = tileWidth * tileHeight * 4
        if (pos + size > dataLen) throw new VncDecodeError('Hextile raw tile 截断')
        for (let row = 0; row < tileHeight; row += 1) {
          let src = pos + row * tileWidth * 4
          let dst = ((tileY + row) * width + tileX) * 4
          const dstEnd = dst + tileWidth * 4
          while (dst < dstEnd) {
            out[dst] = data[src]!
            out[dst + 1] = data[src + 1]!
            out[dst + 2] = data[src + 2]!
            out[dst + 3] = 255
            src += 4
            dst += 4
          }
        }
        pos += size
        continue
      }

      if ((subencoding & BG_SPECIFIED) !== 0) {
        if (pos + 4 > dataLen) throw new VncDecodeError('Hextile 背景色截断')
        background =
          (data[pos]! | (data[pos + 1]! << 8) | (data[pos + 2]! << 16) | 0xff000000) >>> 0
        pos += 4
      }
      if ((subencoding & FG_SPECIFIED) !== 0) {
        if (pos + 4 > dataLen) throw new VncDecodeError('Hextile 前景色截断')
        foreground =
          (data[pos]! | (data[pos + 1]! << 8) | (data[pos + 2]! << 16) | 0xff000000) >>> 0
        pos += 4
      }

      // 小 tile（16px 宽）用逐像素写入比每行调用 TypedArray.fill 更快（避免大量原生调用）
      const tileRowStart = tileY * width + tileX
      for (let row = 0; row < tileHeight; row += 1) {
        const start = tileRowStart + row * width
        const end = start + tileWidth
        for (let i = start; i < end; i += 1) out32[i] = background
      }
      if ((subencoding & ANY_SUBRECTS) === 0) continue

      if (pos >= dataLen) throw new VncDecodeError('Hextile 子矩形数量截断')
      const subrectCount = data[pos]!
      pos += 1
      for (let s = 0; s < subrectCount; s += 1) {
        let colour = foreground
        if ((subencoding & SUBRECTS_COLOURED) !== 0) {
          if (pos + 4 > dataLen) throw new VncDecodeError('Hextile 子矩形颜色截断')
          colour =
            (data[pos]! | (data[pos + 1]! << 8) | (data[pos + 2]! << 16) | 0xff000000) >>> 0
          pos += 4
        }
        if (pos + 2 > dataLen) throw new VncDecodeError('Hextile 子矩形截断')
        const xy = data[pos]!
        const wh = data[pos + 1]!
        pos += 2
        const subX = (xy >> 4) & 0x0f
        const subY = xy & 0x0f
        const subWidth = ((wh >> 4) & 0x0f) + 1
        const subHeight = (wh & 0x0f) + 1
        const startX = tileX + subX
        const endX = Math.min(startX + subWidth, tileX + tileWidth)
        if (endX <= startX) continue
        const maxY = Math.min(tileY + subY + subHeight, tileY + tileHeight)
        for (let py = tileY + subY; py < maxY; py += 1) {
          const start = py * width + startX
          const end = py * width + endX
          for (let i = start; i < end; i += 1) out32[i] = colour
        }
      }
    }
  }
}