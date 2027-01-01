// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

/**
 * RDP 帧命令 → Canvas。
 *
 * ## 分工
 * 主进程只把"协议结构"翻译成命令（`shared/src/rdp.ts` 的 `RdpFrameCommand`），
 * 像素解码（RLE）与合成都在这里做。这样跨进程传的是远端真实带宽，
 * 而不是放大几十倍的 RGBA。
 *
 * ## 为什么自己合成而不是让浏览器画
 * RDP 的 order 是**位块操作**（rop），语义是"目标 = f(图案, 源, 目标)"。
 * Canvas 2D 没有通用的三元光栅操作，只能按 rop 分别用 fillRect / drawImage /
 * 合成模式模拟。这里实现了实际会遇到的几种（PATCOPY / BLACKNESS / WHITENESS /
 * DSTINVERT / SRCCOPY / PATINVERT / NOP），其余按 SRCCOPY 兜底 ——
 * 画得"差不多对"远好过画成一团黑。
 */

import {
  base64ToBytes,
  decodeBitmap,
  type RdpFrameCommand,
  type RdpPointerShape,
} from '@t1000/shared'

/** ROP3 索引（= ROP3 码的 `>> 16`，即布尔函数字节） */
export const ROP = {
  BLACKNESS: 0x00,
  WHITENESS: 0xff,
  DSTINVERT: 0x55,
  PATINVERT: 0x5a,
  NOP: 0xaa,
  SRCCOPY: 0xcc,
  PATCOPY: 0xf0,
  SRCAND: 0x88,
  SRCPAINT: 0xee,
  SRCINVERT: 0x66,
  NOTSRCCOPY: 0x33,
  MERGECOPY: 0xc0,
} as const

/** 0xRRGGBB → css */
function cssColor(v: number): string {
  return `#${(v & 0xffffff).toString(16).padStart(6, '0')}`
}

interface CacheEntry {
  canvas: HTMLCanvasElement | OffscreenCanvas
  width: number
  height: number
}

/** 一帧里用到的离屏 canvas 工厂（优先 OffscreenCanvas，省一层 DOM） */
function makeCanvas(w: number, h: number): HTMLCanvasElement | OffscreenCanvas {
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(w, h)
  const c = document.createElement('canvas')
  c.width = w
  c.height = h
  return c
}

export class RdpRenderer {
  private ctx: CanvasRenderingContext2D | null = null
  private canvas: HTMLCanvasElement | null = null
  /** 8bpp/4bpp 用的调色板（RGB 顺序，768 字节） */
  private palette = new Uint8Array(768)
  /** 位图缓存（我们目前没声明 MEMBLT，这里是为将来留的通道） */
  private cache = new Map<string, CacheEntry>()
  /** 按尺寸复用的 ImageData 池，避免每块位图 new 一次 ImageData */
  private scratchPool = new Map<string, ImageData>()

  frames = 0
  rects = 0
  /** 解码耗时累计（ms），用于诊断是不是解码拖慢的 */
  decodeMs = 0

  attach(canvas: HTMLCanvasElement): void {
    this.canvas = canvas
    this.ctx = canvas.getContext('2d', { alpha: false, desynchronized: true })
  }

  detach(): void {
    this.ctx = null
    this.canvas = null
    this.scratchPool.clear()
  }

  resize(w: number, h: number): void {
    const canvas = this.canvas
    if (!canvas) return
    if (canvas.width === w && canvas.height === h) return
    canvas.width = w
    canvas.height = h
    // 改尺寸会清空画布；服务端随后会补全屏帧（reason：reactivation 后我们发 Refresh）
    const ctx = this.ctx
    if (ctx) {
      ctx.fillStyle = '#000'
      ctx.fillRect(0, 0, w, h)
    }
  }

  get size(): { w: number; h: number } {
    return { w: this.canvas?.width ?? 0, h: this.canvas?.height ?? 0 }
  }

  /** 执行一条命令；`end` 时结算一帧 */
  apply(cmd: RdpFrameCommand): void {
    const ctx = this.ctx
    if (!ctx) return
    switch (cmd.k) {
      case 'resize': {
        this.resize(cmd.w, cmd.h)
        break
      }
      case 'palette': {
        const bytes = base64ToBytes(cmd.data)
        const start = Math.max(0, Math.min(255, cmd.start)) * 3
        this.palette.set(bytes.subarray(0, Math.max(0, 768 - start)), start)
        break
      }
      case 'bitmap': {
        const t0 = performance.now()
        const img = this.decode(cmd)
        this.decodeMs += performance.now() - t0
        if (!img) break
        if (cmd.cache) this.storeCache(cmd.cache.id, cmd.cache.index, img)
        ctx.putImageData(img, cmd.x, cmd.y)
        this.rects += 1
        break
      }
      case 'memblt': {
        const entry = this.cache.get(`${String(cmd.cacheId)}:${String(cmd.cacheIndex)}`)
        if (!entry) break
        // 线上的 nYSrc 是"从下往上"的：实际 y = (源高 - 目标高) - nYSrc
        const sy = Math.max(0, entry.height - cmd.h - cmd.srcY)
        ctx.drawImage(
          entry.canvas as CanvasImageSource,
          cmd.srcX,
          sy,
          cmd.w,
          cmd.h,
          cmd.x,
          cmd.y,
          cmd.w,
          cmd.h,
        )
        this.rects += 1
        break
      }
      case 'scrblt': {
        // 从自身画布取源。规范的 CopyRect 语义保证"先复制再绘制"，重叠也安全。
        ctx.drawImage(
          this.canvas as CanvasImageSource,
          cmd.srcX,
          cmd.srcY,
          cmd.w,
          cmd.h,
          cmd.x,
          cmd.y,
          cmd.w,
          cmd.h,
        )
        this.rects += 1
        break
      }
      case 'dstblt': {
        // dst-only rop：没有源，只有"对目标做什么"
        if (cmd.w <= 0 || cmd.h <= 0) break
        if (cmd.rop === ROP.DSTINVERT) {
          ctx.save()
          ctx.globalCompositeOperation = 'difference'
          ctx.fillStyle = '#fff'
          ctx.fillRect(cmd.x, cmd.y, cmd.w, cmd.h)
          ctx.restore()
        } else if (cmd.rop === ROP.BLACKNESS) {
          ctx.fillStyle = '#000'
          ctx.fillRect(cmd.x, cmd.y, cmd.w, cmd.h)
        } else if (cmd.rop === ROP.WHITENESS) {
          ctx.fillStyle = '#fff'
          ctx.fillRect(cmd.x, cmd.y, cmd.w, cmd.h)
        }
        // NOP 与其它只依赖目标的 rop 直接忽略
        this.rects += 1
        break
      }
      case 'patblt': {
        if (cmd.w <= 0 || cmd.h <= 0) break
        if (cmd.rop === ROP.DSTINVERT) {
          ctx.save()
          ctx.globalCompositeOperation = 'difference'
          ctx.fillStyle = cssColor(cmd.color)
          ctx.fillRect(cmd.x, cmd.y, cmd.w, cmd.h)
          ctx.restore()
        } else if (cmd.rop === ROP.BLACKNESS) {
          ctx.fillStyle = '#000'
          ctx.fillRect(cmd.x, cmd.y, cmd.w, cmd.h)
        } else if (cmd.rop === ROP.WHITENESS) {
          ctx.fillStyle = '#fff'
          ctx.fillRect(cmd.x, cmd.y, cmd.w, cmd.h)
        } else if (cmd.rop === ROP.NOP) {
          /* 什么都不画 */
        } else {
          // PATCOPY / SRCCOPY / PATINVERT …：纯色笔刷直接铺
          ctx.fillStyle = cssColor(cmd.color)
          ctx.fillRect(cmd.x, cmd.y, cmd.w, cmd.h)
        }
        this.rects += 1
        break
      }
      case 'solidrect': {
        if (cmd.w <= 0 || cmd.h <= 0) break
        ctx.fillStyle = cssColor(cmd.color)
        ctx.fillRect(cmd.x, cmd.y, cmd.w, cmd.h)
        this.rects += 1
        break
      }
      case 'end': {
        this.frames += 1
        break
      }
      default:
        break
    }
  }

  /** 解一个位图命令；失败返回 null（坏一块不该整帧失败） */
  private decode(cmd: Extract<RdpFrameCommand, { k: 'bitmap' }>): ImageData | null {
    const ctx = this.ctx
    if (!ctx) return null
    if (cmd.w <= 0 || cmd.h <= 0) return null
    try {
      const rgba = decodeBitmap({
        data: base64ToBytes(cmd.data),
        width: cmd.w,
        height: cmd.h,
        bpp: cmd.bpp,
        compressed: cmd.compressed,
        bottomUp: cmd.bottomUp,
        palette: cmd.bpp <= 8 ? this.palette : null,
      })
      const key = `${String(cmd.w)}x${String(cmd.h)}`
      let img = this.scratchPool.get(key)
      if (!img) {
        img = ctx.createImageData(cmd.w, cmd.h)
        // 尺寸种类有限（常见是整屏与若干个面板矩形）；做个上限避免异常流无限增长
        if (this.scratchPool.size >= 32) this.scratchPool.clear()
        this.scratchPool.set(key, img)
      }
      img.data.set(rgba)
      return img
    } catch {
      return null
    }
  }

  private storeCache(id: number, index: number, img: ImageData): void {
    const entry = makeCanvas(img.width, img.height)
    const c2d = entry.getContext('2d') as
      | CanvasRenderingContext2D
      | OffscreenCanvasRenderingContext2D
      | null
    if (!c2d) return
    c2d.putImageData(img, 0, 0)
    this.cache.set(`${String(id)}:${String(index)}`, {
      canvas: entry,
      width: img.width,
      height: img.height,
    })
  }

  reset(): void {
    this.cache.clear()
    this.palette.fill(0)
    this.frames = 0
    this.rects = 0
    this.decodeMs = 0
    const ctx = this.ctx
    if (ctx && this.canvas) {
      ctx.fillStyle = '#000'
      ctx.fillRect(0, 0, this.canvas.width, this.canvas.height)
    }
  }
}

/**
 * 远端指针形状 → CSS `cursor`。
 *
 * RDP 自己不"画"鼠标（除非服务端把指针烧进画面），指针是独立形状，
 * 由客户端合成。浏览器里最省事的做法就是转成 PNG 数据 URL 挂到 CSS 上 ——
 * 这样光标跟随由合成器负责，不会因为网络延迟看起来"拖影"。
 */
export function pointerToCursor(shape: RdpPointerShape): { css: string; hidden: boolean } {
  if (shape.cacheIndex === -2) return { css: 'none', hidden: true }
  if (shape.cacheIndex === -3 || !shape.data || !shape.width || !shape.height) {
    return { css: 'default', hidden: false }
  }
  try {
    const w = shape.width
    const h = shape.height
    const xor = base64ToBytes(shape.data)
    const mask = shape.mask ? base64ToBytes(shape.mask) : null
    // 光标必须用**真 DOM canvas**：OffscreenCanvas 没有 toDataURL
    const canvas = document.createElement('canvas')
    canvas.width = w
    canvas.height = h
    const ctx = canvas.getContext('2d') as
      | CanvasRenderingContext2D
      | OffscreenCanvasRenderingContext2D
      | null
    if (!ctx) return { css: 'default', hidden: false }
    const img = ctx.createImageData(w, h)
    const color = shape.bpp === 32
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        const o = (y * w + x) * 4
        if (color) {
          const s = (y * w + x) * 4
          img.data[o] = xor[s + 2] ?? 0
          img.data[o + 1] = xor[s + 1] ?? 0
          img.data[o + 2] = xor[s] ?? 0
          // 32bpp 指针的 alpha 常常全 0（历史包袱），全透明等于什么都没画，
          // 所以只在真的有 alpha 时才用它
          const a = xor[s + 3] ?? 0
          img.data[o + 3] = a === 0 ? 255 : a
        } else {
          // 单色指针：AND 掩码决定"透明/保留底色"，XOR 掩码决定"反色/前景"
          const bit = 7 - (x & 7)
          const andByte = mask ? (mask[(y * ((w + 7) >> 3) + (x >> 3))] ?? 0xff) : 0xff
          const xorByte = xor[(y * ((w + 7) >> 3) + (x >> 3))] ?? 0
          const andBit = (andByte >> bit) & 1
          const xorBit = (xorByte >> bit) & 1
          if (andBit === 1 && xorBit === 0) img.data[o + 3] = 0
          else {
            const v = xorBit === 1 ? 255 : 0
            img.data[o] = v
            img.data[o + 1] = v
            img.data[o + 2] = v
            img.data[o + 3] = 255
          }
        }
      }
    }
    ctx.putImageData(img, 0, 0)
    const url = canvas.toDataURL('image/png')
    if (!url) return { css: 'default', hidden: false }
    return { css: `url(${url}) ${String(shape.hotX ?? 0)} ${String(shape.hotY ?? 0)}, default`, hidden: false }
  } catch {
    return { css: 'default', hidden: false }
  }
}
