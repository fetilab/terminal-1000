// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

/**
 * RDP 数据面：帧命令约定 + 位图解码器（纯函数，主进程/渲染层共用）。
 *
 * ## 为什么解码器放在 shared 而不是渲染层
 * 1. 桌面端与安卓端共用同一份实现（安卓走 WS 桥，同样是"主进程给出字节 → 渲染层解码"）；
 * 2. 纯函数能在 node 下单测（`rdp.test.ts`），不必起浏览器；
 * 3. 帧数基准测试可以脱离界面对"解码一条流"计时，量化解码是否是瓶颈。
 *
 * ## 为什么传压缩数据而不是解好的 RGBA
 * 1080p 一帧 RGBA 是 8MB，走 IPC 直接爆。RDP 自己的 RLE 通常把一屏压到几十 KB，
 * 所以保留**原始压缩数据**传过去，让渲染层解。带宽就等于远端的真实带宽。
 *
 * ## 位图方向（最容易搞错的地方）
 * RDP 的位图更新是**自下而上**（bottom-up）的：流里第一行是图像的**最下面**一行。
 * 而 `ImageData` 是自上而下。这里统一在解码时翻转，渲染层拿到的永远是正立的 RGBA。
 *
 * ## RLE 的两种编码
 * 1. **Interleaved RLE**（[MS-RDPBCGR] 3.1.9.2）：RDP 6.0 之后服务端实际使用的格式，
 *    本文档实现的就是它。支持 8/15/16/24 bpp。
 * 2. 老式 RLE（3.1.9.1）：RDP 4/5 时代的格式，现代服务端不会用（我们声明了
 *    NO_BITMAP_COMPRESSION_HDR + 32bpp，服务端只发 interleaved）。
 */

/* ------------------------------------------------------------------ 帧命令 */

/** 一个位图矩形（位图更新或缓存条目） */
export interface BitmapCommand {
  k: 'bitmap'
  /** 目标位置（像素） */
  x: number
  y: number
  w: number
  h: number
  /** 每像素位数：1/4/8/15/16/24/32 */
  bpp: number
  /** 行序：位图更新是自下而上，缓存回放按存储时的行序 */
  bottomUp: boolean
  /** 数据是 interleaved RLE（否则是按行打包的原始像素） */
  compressed: boolean
  /** 压缩数据（base64）；未压缩时是原始像素 */
  data: string
  /** 若给出，说明这份数据要同时存进位图缓存 */
  cache?: { id: number; index: number }
}

/** 位图缓存回放（MEMBLT） */
export interface MemBltCommand {
  k: 'memblt'
  cacheId: number
  cacheIndex: number
  x: number
  y: number
  w: number
  h: number
  /** 缓存内的源坐标 */
  srcX: number
  /**
   * **线上的原始值**，不是实际 y。规范规定
   * `实际 y = (源位图高度 - 目标高度) - nYSrc`，源位图高度只有持有缓存的
   * 渲染层知道，所以换算放在渲染层做。
   */
  srcY: number
  /** 三元光栅操作；仅 SRCCOPY(0xCC) 与 PATCOPY(0xF0) 常见，其余按 SRCCOPY 处理 */
  rop: number
}

/**
 * 仅依赖目标的位块操作（DSTBLT）。
 *
 * 注意它**没有源**：DSTBLT 的 rop 只作用于目标像素，常见用途是反色
 * （选中虚线框、橡皮筋）和填黑/填白。真正的"屏内搬运"是 SCRBLT。
 * `rop` 是 ROP3 的**索引**（= ROP3 码的 `>> 16` 位，即布尔函数字节）。
 */
export interface DstBltCommand {
  k: 'dstblt'
  x: number
  y: number
  w: number
  h: number
  rop: number
}

/** 屏到屏块拷贝（SCRBLT，与 DSTBLT 同义，语义上源是屏幕） */
export interface ScrBltCommand {
  k: 'scrblt'
  x: number
  y: number
  w: number
  h: number
  srcX: number
  srcY: number
  rop: number
}

/** 图案填充（PATBLT，只声明了 SOLIDPATTERNBRUSHONLY，所以只有纯色） */
export interface PatBltCommand {
  k: 'patblt'
  x: number
  y: number
  w: number
  h: number
  /** 0xRRGGBB */
  color: number
  rop: number
}

/** 纯色矩形（OPAQUE_RECT） */
export interface SolidRectCommand {
  k: 'solidrect'
  x: number
  y: number
  w: number
  h: number
  /** 0xRRGGBB */
  color: number
}

/** 颜色表（8bpp/4bpp） */
export interface PaletteCommand {
  k: 'palette'
  /** 起始索引 */
  start: number
  /** RGB 三元组（base64，每项 3 字节，顺序 R,G,B） */
  data: string
}

/** 远端桌面尺寸变化 */
export interface ResizeCommand {
  k: 'resize'
  w: number
  h: number
}

/** 帧边界 */
export interface FrameEndCommand {
  k: 'end'
  /** 服务端时间戳（ms），用于抖动分析 */
  t: number
}

export type RdpFrameCommand =
  | BitmapCommand
  | MemBltCommand
  | DstBltCommand
  | ScrBltCommand
  | PatBltCommand
  | SolidRectCommand
  | PaletteCommand
  | ResizeCommand
  | FrameEndCommand

/** 一帧（主进程 → 渲染层） */
export interface RdpFrameMessage {
  sessionId: string
  desktopWidth: number
  desktopHeight: number
  commands: RdpFrameCommand[]
}

/** 指针形状更新 */
export interface RdpPointerShape {
  /** -1 = 仅位置；-2 = 隐藏；-3 = 恢复默认；>=0 = 缓存索引 */
  cacheIndex: number
  /** XOR 数据（base64）：32bpp 时是 BGRA，1bpp 时是位掩码 */
  data?: string
  width?: number
  height?: number
  /** 1 = 单色（AND/XOR 双掩码），32 = 彩色 */
  bpp?: number
  /** AND 掩码（仅单色指针） */
  mask?: string
  /** 热点（相对形状左上角） */
  hotX?: number
  hotY?: number
}

/* ------------------------------------------------------------- base64 工具 */

/**
 * base64 → 字节。
 *
 * 用 `atob`（Node 16+ 与所有浏览器都有）而不是 Buffer：这段代码要在渲染层跑，
 * 渲染层没有 Buffer。atob 返回的字符串用 charCodeAt 取低 8 位即可。
 */
export function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i) & 0xff
  return out
}

/* --------------------------------------------------------- Interleaved RLE */

/**
 * Interleaved RLE 的 order 码（[MS-RDPBCGR] 3.1.9.2.1）。
 *
 * 注意这些**不是** wire 上的字节：wire 上的首字节要先用 `extractCodeId`
 * 拆出"类别 + 长度位"，得到下面这些码之后才决定怎么解。
 */
export const RLE_CODE = {
  REGULAR_BG_RUN: 0x00,
  MEGA_MEGA_BG_RUN: 0xf0,
  REGULAR_FG_RUN: 0x01,
  MEGA_MEGA_FG_RUN: 0xf1,
  LITE_SET_FG_FG_RUN: 0x0c,
  MEGA_MEGA_SET_FG_RUN: 0xf6,
  LITE_DITHERED_RUN: 0x0e,
  MEGA_MEGA_DITHERED_RUN: 0xf8,
  REGULAR_COLOR_RUN: 0x03,
  MEGA_MEGA_COLOR_RUN: 0xf3,
  REGULAR_FGBG_IMAGE: 0x02,
  MEGA_MEGA_FGBG_IMAGE: 0xf2,
  LITE_SET_FG_FGBG_IMAGE: 0x0d,
  MEGA_MEGA_SET_FGBG_IMAGE: 0xf7,
  REGULAR_COLOR_IMAGE: 0x04,
  MEGA_MEGA_COLOR_IMAGE: 0xf4,
  SPECIAL_FGBG_1: 0xf9,
  SPECIAL_FGBG_2: 0xfa,
  SPECIAL_WHITE: 0xfd,
  SPECIAL_BLACK: 0xfe,
} as const

/** 各 order 的长度位掩码 */
const MASK_REGULAR_RUNLENGTH = 0x1f
const MASK_LITE_RUNLENGTH = 0x0f
/** SPECIAL_FGBG_1/2 的固定 8 像素图案（每像素 1 bit） */
const MASK_SPECIAL_FGBG_1 = 0x03
const MASK_SPECIAL_FGBG_2 = 0x05

/**
 * 从 wire 首字节取 order 码。
 *
 * ```
 * (h & 0xC0) != 0xC0  → 常规 order：高 3 位是类型（0..4），低 5 位是长度位
 * (h & 0xF0) == 0xF0  → MEGA / SPECIAL：整个字节就是码
 * 其余（0xC0..0xEF）    → LITE order：高 4 位是类型（0x0C/0x0D/0x0E），低 4 位是长度位
 * ```
 */
export function extractCodeId(h: number): number {
  if ((h & 0xc0) !== 0xc0) return h >> 5
  if ((h & 0xf0) === 0xf0) return h
  return h >> 4
}

/**
 * 取 run length。
 *
 * 三种长度前缀，语义各不相同（差一个都是"整屏错位"级别的事故）：
 * - 常规（BG/FG/COLOR RUN、COLOR IMAGE）：低 5 位，为 0 时读下一字节 **+32**
 * - FGBG_IMAGE：低 5 位，为 0 时读下一字节 **+1**，否则 **×8**（长度以 8 像素为组）
 * - LITE：低 4 位，为 0 时读下一字节 **+16**
 * - MEGA：固定 2 字节小端原值
 *
 * `adv` 返回"长度字段本身占了多少字节"，调用方负责把源指针推过去。
 */
export function extractRunLength(code: number, src: Uint8Array, pos: number): { len: number; adv: number } {
  const h = src[pos] ?? 0
  switch (code) {
    case RLE_CODE.REGULAR_FGBG_IMAGE:
    case RLE_CODE.MEGA_MEGA_FGBG_IMAGE:
    case RLE_CODE.LITE_SET_FG_FGBG_IMAGE:
    case RLE_CODE.MEGA_MEGA_SET_FGBG_IMAGE: {
      const masked = h & (code === RLE_CODE.REGULAR_FGBG_IMAGE || code === RLE_CODE.MEGA_MEGA_FGBG_IMAGE
        ? MASK_REGULAR_RUNLENGTH
        : MASK_LITE_RUNLENGTH)
      if (masked === 0) return { len: (src[pos + 1] ?? 0) + 1, adv: 2 }
      return { len: masked * 8, adv: 1 }
    }
    case RLE_CODE.REGULAR_BG_RUN:
    case RLE_CODE.REGULAR_FG_RUN:
    case RLE_CODE.REGULAR_COLOR_RUN:
    case RLE_CODE.REGULAR_COLOR_IMAGE: {
      const masked = h & MASK_REGULAR_RUNLENGTH
      if (masked === 0) return { len: (src[pos + 1] ?? 0) + 32, adv: 2 }
      return { len: masked, adv: 1 }
    }
    case RLE_CODE.LITE_SET_FG_FG_RUN:
    case RLE_CODE.LITE_DITHERED_RUN: {
      const masked = h & MASK_LITE_RUNLENGTH
      if (masked === 0) return { len: (src[pos + 1] ?? 0) + 16, adv: 2 }
      return { len: masked, adv: 1 }
    }
    case RLE_CODE.MEGA_MEGA_BG_RUN:
    case RLE_CODE.MEGA_MEGA_FG_RUN:
    case RLE_CODE.MEGA_MEGA_SET_FG_RUN:
    case RLE_CODE.MEGA_MEGA_DITHERED_RUN:
    case RLE_CODE.MEGA_MEGA_COLOR_RUN:
    case RLE_CODE.MEGA_MEGA_COLOR_IMAGE:
      return { len: (src[pos + 1] ?? 0) | ((src[pos + 2] ?? 0) << 8), adv: 3 }
    default:
      return { len: 0, adv: 0 }
  }
}

/** 一个像素占多少字节（RLE 只支持 8/15/16/24 bpp） */
function rlePixelBytes(bpp: number): number {
  if (bpp <= 8) return 1
  if (bpp <= 16) return 2
  return 3
}

/**
 * Interleaved RLE 解压 → 原始像素（**流序**，即第 0 行是图像最下面一行）。
 *
 * 算法要点（[MS-RDPBCGR] 3.1.9.2）：
 * - **逐行差分**：除第一行外，每个像素在流里的值是"与上一行同列像素的异或值"，
 *   所以解码必须严格按顺序、自上而下（流序）进行，不能并行也不能跳行。
 * - **跟随前景像素**（`insertFgPel`）：BG_RUN 之后如果紧接着还是 BG_RUN，
 *   第一个像素要先用前景色填充 —— 这是编码器为了压缩连续背景块做的约定，
 *   漏掉它会让每次背景切换都错一个像素。
 * - **首行特例**：首行没有"上一行"，所以位清零的像素写黑（0）而不是读上一行。
 */
export function decodeInterleavedRle(
  src: Uint8Array,
  width: number,
  height: number,
  bpp: number,
): Uint8Array {
  const pbytes = rlePixelBytes(bpp)
  const out = new Uint8Array(width * height * pbytes)
  if (width === 0 || height === 0) return out
  const total = width * height

  const white = pbytes === 1 ? 0xff : pbytes === 2 ? 0xffff : 0xffffff
  let fgPel = white
  let insertFgPel = false
  let firstLine = true
  let pos = 0
  let sp = 0

  /** 读写一个像素（按 pbytes 宽的 little-endian） */
  const read = (i: number): number => {
    const o = i * pbytes
    if (pbytes === 1) return out[o] ?? 0
    if (pbytes === 2) return (out[o] ?? 0) | ((out[o + 1] ?? 0) << 8)
    return (out[o] ?? 0) | ((out[o + 1] ?? 0) << 8) | ((out[o + 2] ?? 0) << 16)
  }
  const write = (v: number): void => {
    if (pos >= total) {
      pos += 1
      return
    }
    const o = pos * pbytes
    if (pbytes >= 1) out[o] = v & 0xff
    if (pbytes >= 2) out[o + 1] = (v >> 8) & 0xff
    if (pbytes >= 3) out[o + 2] = (v >> 16) & 0xff
    pos += 1
  }
  const readSrc = (): number => {
    const o = sp
    sp += pbytes
    if (pbytes === 1) return src[o] ?? 0
    if (pbytes === 2) return (src[o] ?? 0) | ((src[o + 1] ?? 0) << 8)
    return (src[o] ?? 0) | ((src[o + 1] ?? 0) << 8) | ((src[o + 2] ?? 0) << 16)
  }

  while (sp < src.length && pos < total) {
    if (firstLine && pos >= width) {
      firstLine = false
      insertFgPel = false
    }
    const code = extractCodeId(src[sp] ?? 0)

    // ---- 背景运行：写"上一行的值"（首行写黑），并置位 fgPel 跟随
    if (code === RLE_CODE.REGULAR_BG_RUN || code === RLE_CODE.MEGA_MEGA_BG_RUN) {
      const ex = extractRunLength(code, src, sp)
      if (ex.adv === 0) break
      sp += ex.adv
      let run = ex.len
      if (insertFgPel) {
        if (firstLine) write(fgPel)
        else write(read(pos - width) ^ fgPel)
        run -= 1
      }
      for (let i = 0; i < run; i += 1) {
        if (firstLine) write(0)
        else write(read(pos - width))
      }
      insertFgPel = true
      continue
    }
    insertFgPel = false

    switch (code) {
      case RLE_CODE.REGULAR_FG_RUN:
      case RLE_CODE.MEGA_MEGA_FG_RUN:
      case RLE_CODE.LITE_SET_FG_FG_RUN:
      case RLE_CODE.MEGA_MEGA_SET_FG_RUN: {
        const ex = extractRunLength(code, src, sp)
        if (ex.adv === 0) return out
        sp += ex.adv
        if (code === RLE_CODE.LITE_SET_FG_FG_RUN || code === RLE_CODE.MEGA_MEGA_SET_FG_RUN) fgPel = readSrc()
        for (let i = 0; i < ex.len; i += 1) {
          if (firstLine) write(fgPel)
          else write(read(pos - width) ^ fgPel)
        }
        break
      }
      case RLE_CODE.LITE_DITHERED_RUN:
      case RLE_CODE.MEGA_MEGA_DITHERED_RUN: {
        const ex = extractRunLength(code, src, sp)
        if (ex.adv === 0) return out
        sp += ex.adv
        const a = readSrc()
        const b = readSrc()
        for (let i = 0; i < ex.len; i += 1) {
          write(a)
          write(b)
        }
        break
      }
      case RLE_CODE.REGULAR_COLOR_RUN:
      case RLE_CODE.MEGA_MEGA_COLOR_RUN: {
        const ex = extractRunLength(code, src, sp)
        if (ex.adv === 0) return out
        sp += ex.adv
        const c = readSrc()
        for (let i = 0; i < ex.len; i += 1) write(c)
        break
      }
      case RLE_CODE.REGULAR_FGBG_IMAGE:
      case RLE_CODE.MEGA_MEGA_FGBG_IMAGE:
      case RLE_CODE.LITE_SET_FG_FGBG_IMAGE:
      case RLE_CODE.MEGA_MEGA_SET_FGBG_IMAGE: {
        const ex = extractRunLength(code, src, sp)
        if (ex.adv === 0) return out
        sp += ex.adv
        // 只有这两个变体自带一个前景色像素；其余沿用上一次的 fgPel
        if (code === RLE_CODE.LITE_SET_FG_FGBG_IMAGE || code === RLE_CODE.MEGA_MEGA_SET_FGBG_IMAGE) {
          fgPel = readSrc()
        }
        let run = ex.len
        // 位掩码按 8 像素一组消费；最后一组不足 8 时只写剩下的位数
        while (run > 0) {
          const bits = src[sp] ?? 0
          sp += 1
          const n = Math.min(8, run)
          for (let i = 0; i < n; i += 1) {
            const on = (bits & (1 << i)) !== 0
            if (firstLine) write(on ? fgPel : 0)
            else {
              const prev = read(pos - width)
              write(on ? prev ^ fgPel : prev)
            }
          }
          run -= n
        }
        break
      }
      case RLE_CODE.REGULAR_COLOR_IMAGE:
      case RLE_CODE.MEGA_MEGA_COLOR_IMAGE: {
        const ex = extractRunLength(code, src, sp)
        if (ex.adv === 0) return out
        sp += ex.adv
        for (let i = 0; i < ex.len; i += 1) write(readSrc())
        break
      }
      case RLE_CODE.SPECIAL_FGBG_1:
      case RLE_CODE.SPECIAL_FGBG_2: {
        sp += 1
        const bits = code === RLE_CODE.SPECIAL_FGBG_1 ? MASK_SPECIAL_FGBG_1 : MASK_SPECIAL_FGBG_2
        for (let i = 0; i < 8; i += 1) {
          const on = (bits & (1 << i)) !== 0
          if (firstLine) write(on ? fgPel : 0)
          else {
            const prev = read(pos - width)
            write(on ? prev ^ fgPel : prev)
          }
        }
        break
      }
      case RLE_CODE.SPECIAL_WHITE: {
        sp += 1
        write(white)
        break
      }
      case RLE_CODE.SPECIAL_BLACK: {
        sp += 1
        write(0)
        break
      }
      default:
        // 未知 order：继续解下去只会把后面的字节解成雪花，直接停在这里
        return out
    }
  }

  return out
}

/* ------------------------------------------------------- RDP 6.0 planar */

/**
 * RDP 6.0 平面位图解码（[MS-RDPEGDI] 2.2.2.5）。
 *
 * ## 为什么 32bpp 不能走 interleaved RLE
 * 32bpp 会话下服务端用的是这一套：**图像按字节通道拆成 4 个平面**
 * （Alpha、R、G、B），每个平面独立做 RLE，最后再按像素交错还原。
 * 所以拿 interleaved 的逐像素解码器去解，第一行就会撞上不存在 order 码
 * （表现为"解出来全黑"或"直接放弃"）。
 *
 * ## 平面内的编码
 * 逐**扫描行**、逐控制字节：
 * ```
 * ctrl = 一个字节
 * nRun = ctrl & 0x0F     // 低 4 位：运行长度
 * cRaw = ctrl >> 4       // 高 4 位：原始字节数
 * nRun == 1 → nRun = cRaw + 16, cRaw = 0
 * nRun == 2 → nRun = cRaw + 32, cRaw = 0     // 这两条是长度扩展（很反直觉，但必须照做）
 * total = nRun + cRaw
 * ```
 * **首行**写绝对值；**后续行**写 `zigzag` 增量（相对上一行同列像素）：
 * `delta = dv >> 1`，若 `dv` 是奇数则 `delta = ~delta`，`out = prevRow + delta`。
 *
 * 例子（实测的一段真实数据，64 像素宽的一行）：
 * `1f ff` = 1 个原始字节 0xFF + 15 次运行；`d2` = nRun(2) → 13+32 = 45 像素；
 * `03` = 3 像素。合计 16+45+3 = 64 ✓
 */
export function decodePlanar(
  src: Uint8Array,
  width: number,
  height: number,
  flipVertical = false,
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(width * height * 4)
  if (width <= 0 || height <= 0 || src.length === 0) return out
  // 默认全不透明：桌面位图的 alpha 通常是 0，直接用会整块"透明"看不见。
  // 用 Uint32 整体填入 0xFF000000：planar 解码只会覆盖每个像素的 RGB 三个字节。
  new Uint32Array(out.buffer).fill(0xff000000)

  const header = src[0] ?? 0
  const cll = header & 0x07
  const hasRle = (header & 0x10) !== 0
  const noAlpha = (header & 0x20) !== 0
  let off = 1
  const planeSize = width * height

  /** 平面解码器：把解出的字节写到 out 的指定通道（0=R 1=G 2=B 3=A） */
  const channel = 0
  void channel

  if (!hasRle) {
    // 未压缩：每个平面是裸字节
    if (!noAlpha) off += planeSize
    for (const ch of [0, 1, 2]) {
      if (off + planeSize > src.length) return out
      for (let i = 0; i < planeSize; i += 1) out[i * 4 + ch] = src[off + i] ?? 0
      off += planeSize
    }
  } else {
    // 平面顺序：Alpha（若有）、R、G、B
    if (!noAlpha) {
      const skip = skipPlaneRle(src, off, width, height)
      off += skip
    }
    for (const ch of [0, 1, 2]) {
      const used = decodePlaneRleInto(src, off, width, height, out, ch)
      off += used
    }
  }

  // CLL（有损压缩级别）：服务端把低 bit 砍掉过，这里左移补回来
  if (cll > 0) {
    for (let i = 0; i < out.length; i += 4) {
      out[i] = ((out[i] ?? 0) << cll) & 0xff
      out[i + 1] = ((out[i + 1] ?? 0) << cll) & 0xff
      out[i + 2] = ((out[i + 2] ?? 0) << cll) & 0xff
    }
  }
  // RDP 位图（含 32bpp planar）是**自下而上**行序；xrdp 会把整屏切成 3 行高的横条，
  // 不翻转会让每个横条内部上下颠倒（复杂内容表现为横向撕裂/文字错位）。
  if (flipVertical && height > 1) {
    const words = new Uint32Array(out.buffer)
    for (let y = 0; y < Math.floor(height / 2); y += 1) {
      const top = y * width
      const bottom = (height - 1 - y) * width
      for (let x = 0; x < width; x += 1) {
        const t = words[top + x] ?? 0
        words[top + x] = words[bottom + x] ?? 0
        words[bottom + x] = t
      }
    }
  }
  return out
}

/** 读一个控制字节并算出 (nRun, cRaw) */
function planarCtrl(src: Uint8Array, pos: number): { nRun: number; cRaw: number; next: number } {
  const ctrl = src[pos] ?? 0
  let nRun = ctrl & 0x0f
  let cRaw = ctrl >> 4
  if (nRun === 1) {
    nRun = cRaw + 16
    cRaw = 0
  } else if (nRun === 2) {
    nRun = cRaw + 32
    cRaw = 0
  }
  return { nRun, cRaw, next: pos + 1 }
}

/** 只走一遍平面、不产出像素（用于跳过 alpha 平面） */
function skipPlaneRle(src: Uint8Array, start: number, width: number, height: number): number {
  let pos = start
  for (let y = 0; y < height; y += 1) {
    let x = 0
    while (x < width) {
      const c = planarCtrl(src, pos)
      pos = c.next
      const total = c.nRun + c.cRaw
      if (total <= 0 || x + total > width || pos + c.cRaw > src.length) return pos - start
      pos += c.cRaw
      x += total
    }
  }
  return pos - start
}

/**
 * 解一个平面，把结果写进 `out` 的第 `ch` 个通道（stride 4）。
 * 返回消耗的源字节数。
 */
function decodePlaneRleInto(
  src: Uint8Array,
  start: number,
  width: number,
  height: number,
  out: Uint8ClampedArray,
  ch: number,
): number {
  let pos = start
  const rowBytes = width * 4

  // 首行：绝对值
  {
    let x = 0
    let pixel = 0
    let outPos = ch
    while (x < width) {
      const c = planarCtrl(src, pos)
      pos = c.next
      const total = c.nRun + c.cRaw
      if (total <= 0 || x + total > width || pos + c.cRaw > src.length) return pos - start
      for (let i = 0; i < c.cRaw; i += 1) {
        pixel = src[pos] ?? 0
        pos += 1
        out[outPos] = pixel
        outPos += 4
        x += 1
      }
      for (let i = 0; i < c.nRun; i += 1) {
        out[outPos] = pixel
        outPos += 4
        x += 1
      }
    }
  }

  // 后续行：相对上一行的 zigzag 增量
  for (let y = 1; y < height; y += 1) {
    let x = 0
    let delta = 0
    let outPos = y * rowBytes + ch
    let prevPos = outPos - rowBytes
    while (x < width) {
      const c = planarCtrl(src, pos)
      pos = c.next
      const total = c.nRun + c.cRaw
      if (total <= 0 || x + total > width || pos + c.cRaw > src.length) return pos - start
      for (let i = 0; i < c.cRaw; i += 1) {
        const dv = src[pos] ?? 0
        pos += 1
        // zigzag：最低位是符号位
        delta = dv >> 1
        if ((dv & 1) !== 0) delta = ~delta & 0xff
        const prev = out[prevPos] ?? 0
        out[outPos] = (prev + delta) & 0xff
        prevPos += 4
        outPos += 4
        x += 1
      }
      for (let i = 0; i < c.nRun; i += 1) {
        const prev = out[prevPos] ?? 0
        out[outPos] = (prev + delta) & 0xff
        prevPos += 4
        outPos += 4
        x += 1
      }
    }
  }
  void rowBytes
  return pos - start
}

/* -------------------------------------------------------------- RGBA 展开 */

/**
 * 原始像素 → RGBA（可直接 `putImageData`）。
 *
 * - `1/4/8` bpp：调色板索引（1bpp 黑白）；没有调色板时按灰度铺开
 * - `15/16` bpp：RGB555 / RGB565
 * - `24/32` bpp：BGR(A) → RGBA（R 与 B 换位，A 固定 255）
 */
export function expandToRgba(
  raw: Uint8Array,
  width: number,
  height: number,
  bpp: number,
  palette?: Uint8Array | null,
  flipVertical = false,
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(width * height * 4)
  if (width <= 0 || height <= 0) return out

  // 热路径：32/24 bpp 用 Uint32Array 整像素写入，避免逐通道 switch 和函数调用。
  // 输出内存序为 R,G,B,A，小端 word = A<<24 | B<<16 | G<<8 | R。
  if (bpp === 32 || bpp === 24) {
    const srcStride = bpp === 32 ? 4 : 3
    const out32 = new Uint32Array(out.buffer)
    for (let row = 0; row < height; row += 1) {
      const y = flipVertical ? height - 1 - row : row
      let si = row * width * srcStride
      let di = y * width
      for (let x = 0; x < width; x += 1) {
        const b = raw[si] ?? 0
        const g = raw[si + 1] ?? 0
        const r = raw[si + 2] ?? 0
        out32[di] = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0
        si += srcStride
        di += 1
      }
    }
    return out
  }

  const pal = (i: number, ch: number): number => {
    if (!palette || palette.length < 3) return i & 0xff
    const o = i * 3
    if (o + 2 >= palette.length) return 0
    return palette[o + ch] ?? 0
  }
  const writeAt = (x: number, y: number, r: number, g: number, b: number, a: number): void => {
    const o = ((y * width + x) * 4) | 0
    out[o] = r
    out[o + 1] = g
    out[o + 2] = b
    out[o + 3] = a
  }

  for (let row = 0; row < height; row += 1) {
    const y = flipVertical ? height - 1 - row : row
    for (let x = 0; x < width; x += 1) {
      let r = 0
      let g = 0
      let b = 0
      let a = 255
      switch (bpp) {
        case 1: {
          const byte = raw[((row * width + x) >> 3) | 0] ?? 0
          const on = (byte & (0x80 >> (x & 7))) !== 0
          r = g = b = on ? 255 : 0
          break
        }
        case 4: {
          const byte = raw[((row * width + x) >> 1) | 0] ?? 0
          const idx = (x & 1) === 0 ? (byte >> 4) & 0x0f : byte & 0x0f
          r = pal(idx, 0)
          g = pal(idx, 1)
          b = pal(idx, 2)
          break
        }
        case 8: {
          const idx = raw[row * width + x] ?? 0
          r = pal(idx, 0)
          g = pal(idx, 1)
          b = pal(idx, 2)
          break
        }
        case 15:
        case 16: {
          const o = (row * width + x) * 2
          const v = (raw[o] ?? 0) | ((raw[o + 1] ?? 0) << 8)
          if (bpp === 15) {
            r = ((v >> 10) & 0x1f) << 3
            g = ((v >> 5) & 0x1f) << 3
            b = (v & 0x1f) << 3
          } else {
            // RGB565：低位补高位，避免暗部发灰
            const r5 = (v >> 11) & 0x1f
            const g6 = (v >> 5) & 0x3f
            const b5 = v & 0x1f
            r = (r5 << 3) | (r5 >> 2)
            g = (g6 << 2) | (g6 >> 4)
            b = (b5 << 3) | (b5 >> 2)
          }
          break
        }
        case 24: {
          const o = (row * width + x) * 3
          b = raw[o] ?? 0
          g = raw[o + 1] ?? 0
          r = raw[o + 2] ?? 0
          break
        }
        default: {
          const o = (row * width + x) * 4
          b = raw[o] ?? 0
          g = raw[o + 1] ?? 0
          r = raw[o + 2] ?? 0
          // 服务端给的 alpha 恒为 0（RLE 不带 alpha），必须自己补成不透明，
          // 否则整块画面"透明"到背景上看不见
          a = 255
          break
        }
      }
      writeAt(x, y, r, g, b, a)
    }
  }
  return out
}

/**
 * 解一个 BPP（位图更新 / 缓存条目）→ 正立的 RGBA。
 *
 * `compressed` 为真时按 interleaved RLE 解；否则按行打包的原始像素读。
 * 两者都是**自下而上**（流序第一行 = 图像最后一行），所以都要翻转。
 */
export function decodeBitmap(o: {
  data: Uint8Array
  width: number
  height: number
  bpp: number
  compressed: boolean
  bottomUp?: boolean
  palette?: Uint8Array | null
}): Uint8ClampedArray {
  const { width, height, compressed } = o
  if (width <= 0 || height <= 0) return new Uint8ClampedArray(0)
  const bpp = o.bpp
  let raw: Uint8Array
  let rawBpp = bpp
  if (compressed && bpp >= 32) {
    // 32bpp 压缩走的是 RDP 6.0 平面编码（见 decodePlanar），不是 interleaved RLE
    return decodePlanar(o.data, width, height, o.bottomUp !== false)
  }
  if (compressed) {
    // interleaved RLE 只覆盖 8/15/16/24 bpp
    rawBpp = bpp < 8 ? 8 : bpp
    raw = decodeInterleavedRle(o.data, width, height, rawBpp)
  } else {
    raw = o.data
  }
  return expandToRgba(raw, width, height, rawBpp, o.palette ?? null, o.bottomUp !== false)
}
