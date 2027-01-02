// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

/**
 * VNC 画面查看器。
 *
 * ## 帧路由（最重要的一条）
 * `VNC_FRAME` 是**每帧一条**的高频事件。它**绝不进全局 store** ——
 * 否则每帧都会让整棵树参与一次状态比对，画面必卡死。
 * 这里组件自己订阅，并且**用 rAF 合帧**：事件到达只入队，下一帧一次性画完。
 * 一次 rAF 里画 N 个矩形，比每个事件各画一次快得多，也不会撕裂。
 *
 * ## 为什么 CopyRect 必须自己搬
 * RFB 的设计是「服务端只告诉你"这块内容等于画布上另一块"」，**服务端不持有帧缓冲**。
 * 所以收到 `copyFrom` 时要在**自己的画布上**把源矩形搬到目标位置
 * （`drawImage` 从同一 canvas 取源，规范保证先复制源区域再绘制）。
 * 指望后端给完整画面是错的 —— 那样带宽会翻几十倍。
 *
 * ## 像素格式
 * 客户端请求的 32bpp true colour 像素格式是 little-endian RGBA（redShift=0,
 * greenShift=8, blueShift=16），与 ImageData 的字节序一致；服务端 padding
 * 字节不保证为 255，绘制前把 alpha 补成不透明即可，省掉整屏 B↔R 换位。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Events,
  VNC_ENCODING_HEXTILE,
  VNC_ENCODING_RAW,
  decodeHextileRgbaInto,
  type ConnectionState,
} from '@t1000/shared'
import { Badge, Banner, EmptyState } from '../../components/Feedback'
import { Button, IconButton } from '../../components/Button'
import { Icon } from '../../components/Icon'
import { toast } from '../../components/Toast'
import { invoke, subscribe } from '../../lib/ipc'
import { errorText } from '../../lib/format'
import { useStoreShallow } from '../../lib/store'
import './vnc.css'
import { copyText } from '../../lib/clipboard'
import { applyRemoteClipboard } from '../../lib/clipboardSync'
import { useSessionClipboardSync } from '../../lib/sessionClipboard'
import { containSize, useElementSize } from '../../lib/fit'
import { useFullscreen } from '../../lib/fullscreen'

interface FrameRect {
  x: number
  y: number
  width: number
  height: number
  pixels?: string | Uint8Array
  /** Electron 编码转发：矩形编码（Raw/Hextile） */
  encoding?: number
  /** Electron 编码转发：未解码的线缆矩形数据 */
  data?: Uint8Array
  copyFrom?: { x: number; y: number }
}

interface FrameMsg {
  sessionId: string
  framebufferWidth: number
  framebufferHeight: number
  rects: FrameRect[]
}

interface CursorMsg {
  sessionId: string
  shape?: {
    width: number
    height: number
    hotspotX: number
    hotspotY: number
    rgba: Uint8Array
  } | null
  x?: number
  y?: number
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false
  }
  return true
}

const STATE_LABEL: Record<string, string> = {
  idle: '空闲',
  connecting: '连接中',
  authenticating: '认证中',
  'verifying-host-key': '校验主机指纹',
  ready: '已连接',
  disconnected: '已断开',
  failed: '失败',
}

/* ── base64 → RGBA 字节 ───────────────────────── */

function base64ToBytes(b64: string): Uint8ClampedArray {
  const bin = atob(b64)
  const out = new Uint8ClampedArray(bin.length)
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i)
  return out
}

/** 帧像素统一转成可写的 RGBA 字节数组（桌面二进制帧 / Android 与测试的 base64 帧） */
function frameBytes(data: string | Uint8Array): Uint8ClampedArray {
  if (typeof data === 'string') return base64ToBytes(data)
  // 复制一份：contextBridge 传过来的 typed array 可能被冻结，而且要原地补 alpha
  return new Uint8ClampedArray(data)
}

/** 把 padding 字节补成不透明 alpha（RGBA 字节序已由 PREFERRED_PIXEL_FORMAT 对齐） */
function ensureOpaque(bytes: Uint8ClampedArray): void {
  if (bytes.length % 4 === 0 && bytes.byteOffset % 4 === 0) {
    const words = new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.length / 4)
    for (let i = 0; i < words.length; i += 1) words[i] = ((words[i] ?? 0) | 0xff000000) >>> 0
    return
  }
  for (let i = 3; i < bytes.length; i += 4) bytes[i] = 255
}

/**
 * 判断一帧是否自包含地覆盖了整个画面（所有矩形都是像素数据、无 CopyRect、无重叠漏铺）。
 *
 * 服务器出帧可能快于显示器 rAF（例如 120fps 源 + 60Hz 屏）：如果后续帧已经完整重画整屏，
 * 队列里更早的帧结果必然被覆盖，可以直接丢掉，避免在 rAF 里解码 3~4 个全屏帧。
 */
function coversWholeFrame(
  rects: FrameRect[],
  fw: number,
  fh: number,
  coverageRef: { current: Uint16Array | null },
): boolean {
  if (fw <= 0 || fh <= 0 || rects.length === 0) return false
  let coverage = coverageRef.current
  if (!coverage || coverage.length < fh) {
    coverage = new Uint16Array(fh)
    coverageRef.current = coverage
  }
  coverage.fill(0, 0, fh)
  for (const r of rects) {
    if (r.copyFrom || (!r.data && !r.pixels)) return false
    if (r.x < 0 || r.y < 0 || r.width <= 0 || r.height <= 0) return false
    if (r.x + r.width > fw || r.y + r.height > fh) return false
    for (let y = r.y; y < r.y + r.height; y += 1) {
      const c = (coverage[y] ?? 0) + r.width
      if (c > fw) return false
      coverage[y] = c
    }
  }
  for (let y = 0; y < fh; y += 1) {
    if (coverage[y] !== fw) return false
  }
  return true
}

/* ── X11 keysym ───────────────────────────────── */

/**
 * DOM 键 → X11 keysym。
 *
 * RFB 的键盘事件要的是 **keysym**（X11 的键符号），不是 DOM 的 keyCode，
 * 两者数值不同，直接发 keyCode 在远端会打出完全错误的字符。
 */
const SPECIAL_KEYSYMS: Record<string, number> = {
  Backspace: 0xff08,
  Tab: 0xff09,
  Enter: 0xff0d,
  Escape: 0xff1b,
  Delete: 0xffff,
  Insert: 0xff63,
  Home: 0xff50,
  End: 0xff57,
  PageUp: 0xff55,
  PageDown: 0xff56,
  ArrowLeft: 0xff51,
  ArrowUp: 0xff52,
  ArrowRight: 0xff53,
  ArrowDown: 0xff54,
  Shift: 0xffe1,
  Control: 0xffe3,
  Alt: 0xffe9,
  Meta: 0xffe7,
  CapsLock: 0xffe5,
  F1: 0xffbe,
  F2: 0xffbf,
  F3: 0xffc0,
  F4: 0xffc1,
  F5: 0xffc2,
  F6: 0xffc3,
  F7: 0xffc4,
  F8: 0xffc5,
  F9: 0xffc6,
  F10: 0xffc7,
  F11: 0xffc8,
  F12: 0xffc9,
}

function toKeysym(e: React.KeyboardEvent): number | null {
  const special = SPECIAL_KEYSYMS[e.key]
  if (special !== undefined) return special
  // 可打印字符：Latin-1 范围内 keysym == 码点（超出范围时用 Unicode keysym 约定 0x01000000|cp）
  if (e.key.length === 1) {
    const cp = e.key.codePointAt(0)
    if (cp === undefined) return null
    return cp < 0x100 ? cp : 0x01000000 | cp
  }
  return null
}

/** RFB 按钮位掩码：bit0 左、bit1 中、bit2 右 */
function toButtonMask(buttons: number): number {
  let mask = 0
  if (buttons & 1) mask |= 1
  if (buttons & 4) mask |= 2
  if (buttons & 2) mask |= 4
  return mask
}

export interface VncViewerProps {
  sessionId: string | undefined
  title: string
  subtitle?: string
  /** 只读：一个输入事件都不发 */
  viewOnly: boolean
  scaleViewport: boolean
  clipViewport: boolean
  /** 显示模式：follow-window 支持服务端 SetDesktopSize 时按窗口调整；fixed-resolution 固定 */
  displayMode?: 'follow-window' | 'fixed-resolution'
  resolutionWidth?: number
  resolutionHeight?: number
  /** 是否启用与本地系统剪贴板的自动双向同步 */
  clipboardShare: boolean
}

export function VncViewer({
  sessionId,
  title,
  subtitle,
  viewOnly,
  scaleViewport,
  clipViewport,
  displayMode = 'follow-window',
  resolutionWidth,
  resolutionHeight,
  clipboardShare,
}: VncViewerProps): React.JSX.Element {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const stage = useElementSize<HTMLDivElement>()
  const fullscreen = useFullscreen<HTMLDivElement>()
  const ctxRef = useRef<CanvasRenderingContext2D | null>(null)
  /** 远端尺寸；画布按原尺寸，显示缩放交给 CSS */
  const sizeRef = useRef<{ w: number; h: number }>({ w: 0, h: 0 })
  /** 待绘制队列：事件只入队，rAF 里一次性画完 */
  const queueRef = useRef<FrameRect[]>([])
  /** 按尺寸复用 ImageData，避免每帧整屏 new 一块 4MB 缓冲 */
  const imagePoolRef = useRef(new Map<string, ImageData>())
  const coverageRef = useRef<Uint16Array | null>(null)
  const rafRef = useRef(0)
  /** 远端光标缓存：避免服务端重复发同一形状时每帧重建 canvas/dataURL */
  const cursorCacheRef = useRef<{
    width: number
    height: number
    hotspotX: number
    hotspotY: number
    rgba: Uint8Array
    dataUrl: string
  } | null>(null)

  const [state, setState] = useState<ConnectionState>('connecting')
  const [message, setMessage] = useState<string | null>(null)
  const [size, setSize] = useState<{ w: number; h: number } | null>(null)
  const [stats, setStats] = useState({ frames: 0, rects: 0, fps: 0 })
  const [fitMode, setFitMode] = useState(scaleViewport !== false)
  const [hasFrame, setHasFrame] = useState(false)
  const [clipboard, setClipboard] = useState<string | null>(null)
  /** 统计上屏节流：每帧 setState 会把整块工具栏重渲染，必须按 ~4Hz 合并 */
  const statsRef = useRef({ frames: 0, rects: 0, lastAt: 0, lastFrames: 0 })

  const bellMode = useStoreShallow((s) => ({ bell: s.bellMode })).bell
  const ready = state === 'ready'

  /* ── 绘制 ─────────────────────────────────────── */

  const flush = useCallback(() => {
    rafRef.current = 0
    const ctx = ctxRef.current
    const canvas = canvasRef.current
    const rects = queueRef.current
    if (!ctx || !canvas || rects.length === 0) return
    queueRef.current = []

    const imageFor = (w: number, h: number): ImageData => {
      const key = `${String(w)}x${String(h)}`
      let img = imagePoolRef.current.get(key)
      if (!img) {
        img = ctx.createImageData(w, h)
        if (imagePoolRef.current.size >= 32) imagePoolRef.current.clear()
        imagePoolRef.current.set(key, img)
      }
      return img
    }

    let drawn = 0
    for (const r of rects) {
      try {
        if (r.data) {
          if (r.encoding === VNC_ENCODING_HEXTILE) {
            // 主进程只转发 Hextile 线缆字节，渲染层直接解码进复用的 ImageData
            const img = imageFor(r.width, r.height)
            decodeHextileRgbaInto(r.data, r.width, r.height, img.data)
            ctx.putImageData(img, r.x, r.y)
            drawn += 1
          } else if (r.encoding === VNC_ENCODING_RAW) {
            const bytes = new Uint8ClampedArray(r.data)
            ensureOpaque(bytes)
            const img = imageFor(r.width, r.height)
            if (bytes.length !== img.data.length) throw new Error('VNC Raw 像素长度不匹配')
            img.data.set(bytes)
            ctx.putImageData(img, r.x, r.y)
            drawn += 1
          }
        } else if (r.pixels) {
          const bytes = frameBytes(r.pixels)
          ensureOpaque(bytes)
          const img = imageFor(r.width, r.height)
          if (bytes.length !== img.data.length) throw new Error('VNC 像素长度不匹配')
          img.data.set(bytes)
          ctx.putImageData(img, r.x, r.y)
          drawn += 1
        } else if (r.copyFrom) {
          // 从**自身画布**取源区域搬到目标位置。
          // 规范保证先复制源区域再绘制，所以源目标重叠也安全（Chromium 实测正确）。
          ctx.drawImage(
            canvas,
            r.copyFrom.x,
            r.copyFrom.y,
            r.width,
            r.height,
            r.x,
            r.y,
            r.width,
            r.height,
          )
          drawn += 1
        }
      } catch {
        // 单个矩形坏掉（尺寸不匹配/数据截断）不该整帧失败
      }
    }
    const s = statsRef.current
    s.frames += 1
    s.rects += drawn
    const now = performance.now()
    if (s.lastAt === 0) {
      s.lastAt = now
      s.lastFrames = s.frames
      setStats({ frames: s.frames, rects: s.rects, fps: 0 })
    } else if (now - s.lastAt >= 250) {
      const fps = ((s.frames - s.lastFrames) * 1000) / (now - s.lastAt)
      s.lastAt = now
      s.lastFrames = s.frames
      setStats({ frames: s.frames, rects: s.rects, fps: Math.round(fps * 10) / 10 })
    }
  }, [])

  const enqueue = useCallback(
    (rects: FrameRect[], fw: number, fh: number) => {
      if (coversWholeFrame(rects, fw, fh, coverageRef)) {
        // 新帧自包含整屏：之前排队但还没画的帧全被它覆盖，直接替换
        queueRef.current = rects
      } else {
        queueRef.current.push(...rects)
      }
      if (rafRef.current === 0) rafRef.current = requestAnimationFrame(flush)
    },
    [flush],
  )

  /* ── 远端光标（VNC_CURSOR 低频事件） ─────────────── */

  const applyCursor = useCallback((msg: CursorMsg) => {
    const canvas = canvasRef.current
    if (!canvas) return
    // 仅 CursorPos（位置）更新：本地鼠标位置更准，忽略
    if (msg.shape === undefined) return
    if (msg.shape === null) {
      cursorCacheRef.current = null
      canvas.style.cursor = 'crosshair'
      return
    }
    const { width, height, hotspotX, hotspotY } = msg.shape
    if (width <= 0 || height <= 0) {
      cursorCacheRef.current = null
      canvas.style.cursor = 'crosshair'
      return
    }
    const rgba =
      msg.shape.rgba instanceof Uint8Array ? msg.shape.rgba : new Uint8Array(msg.shape.rgba)
    const need = width * height * 4
    if (rgba.length < need) return

    const cached = cursorCacheRef.current
    const sameShape =
      cached !== null &&
      cached.width === width &&
      cached.height === height &&
      sameBytes(cached.rgba, rgba.subarray(0, need))
    let dataUrl: string
    if (sameShape) {
      if (cached.hotspotX === hotspotX && cached.hotspotY === hotspotY) return
      dataUrl = cached.dataUrl
      cached.hotspotX = hotspotX
      cached.hotspotY = hotspotY
    } else {
      const off = document.createElement('canvas')
      off.width = width
      off.height = height
      const octx = off.getContext('2d')
      if (!octx) return
      const img = octx.createImageData(width, height)
      img.data.set(rgba.subarray(0, need))
      octx.putImageData(img, 0, 0)
      dataUrl = off.toDataURL('image/png')
      cursorCacheRef.current = {
        width,
        height,
        hotspotX,
        hotspotY,
        rgba: rgba.slice(0, need),
        dataUrl,
      }
    }
    canvas.style.cursor = `url("${dataUrl}") ${hotspotX} ${hotspotY}, default`
  }, [])

  /* ── 订阅帧（高频路径，不进 store） ───────────── */

  useEffect(() => {
    if (!sessionId) return
    return subscribe(Events.VNC_FRAME, (p: FrameMsg) => {
      if (p.sessionId !== sessionId) return
      const cur = sizeRef.current
      if (cur.w !== p.framebufferWidth || cur.h !== p.framebufferHeight) {
        // 尺寸变化：重建画布（会清空内容，服务端随后会补全屏帧）
        sizeRef.current = { w: p.framebufferWidth, h: p.framebufferHeight }
        const canvas = canvasRef.current
        if (canvas) {
          canvas.width = p.framebufferWidth
          canvas.height = p.framebufferHeight
          ctxRef.current = canvas.getContext('2d')
        }
        setSize({ w: p.framebufferWidth, h: p.framebufferHeight })
      }
      enqueue(p.rects ?? [], p.framebufferWidth, p.framebufferHeight)
      setHasFrame(true)
      // 首帧兜底：握手很快时 VNC_STATE(ready) 可能在订阅前就发完了
      setState((prev) => (prev === 'ready' ? prev : 'ready'))
    })
  }, [sessionId, enqueue])

  useEffect(() => {
    if (!sessionId) return
    const off = subscribe(Events.VNC_CURSOR, (p: CursorMsg) => {
      if (p.sessionId !== sessionId) return
      applyCursor(p)
    })
    return () => {
      off()
      cursorCacheRef.current = null
      const canvas = canvasRef.current
      if (canvas) canvas.style.cursor = ''
    }
  }, [sessionId, applyCursor])

  useEffect(
    () => () => {
      if (rafRef.current) cancelAnimationFrame(rafRef.current)
      imagePoolRef.current.clear()
    },
    [],
  )

  /* ── 状态/错误/剪贴板/响铃 ───────────────────── */

  useEffect(() => {
    if (!sessionId) return
    let cancelled = false
    const offs = [
      subscribe(Events.VNC_STATE, (p) => {
        if (p.sessionId !== sessionId) return
        setState(p.state)
        setMessage(p.message ?? null)
      }),
      subscribe(Events.VNC_ERROR, (p) => {
        if (p.sessionId !== sessionId) return
        setState('failed')
        setMessage(p.message)
      }),
      subscribe(Events.VNC_CLIPBOARD, (p) => {
        if (p.sessionId !== sessionId) return
        setClipboard(p.text)
        if (clipboardShare) void applyRemoteClipboard(p.text)
      }),
      subscribe(Events.VNC_BELL, (p) => {
        if (p.sessionId !== sessionId) return
        // 响铃默认关（有些用户很烦意外响铃），只在设置里开了才真的响
        if (bellMode === 'sound') {
          try {
            const Ctx =
              window.AudioContext ??
              (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
            if (Ctx) {
              const ac = new Ctx()
              const osc = ac.createOscillator()
              const gain = ac.createGain()
              gain.gain.value = 0.04
              osc.frequency.value = 800
              osc.connect(gain).connect(ac.destination)
              osc.start()
              osc.stop(ac.currentTime + 0.08)
            }
          } catch {
            /* 响铃失败无所谓 */
          }
        }
        setMessage('远端发出响铃')
      }),
    ]
    // 订阅建立后补查状态并请求整屏刷新，修复初始事件/静态首帧丢失
    void invoke<'vnc', 'refresh', { sessionId: string }, { state: ConnectionState; error?: string }>(
      'vnc',
      'refresh',
      { sessionId },
    )
      .then((res) => {
        if (cancelled || !res) return
        if (res.state === 'failed') {
          setState('failed')
          setMessage(res.error ?? 'VNC 连接失败')
        } else if (res.state === 'ready') {
          setState('ready')
        }
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
      for (const off of offs) off()
    }
  }, [sessionId, bellMode, clipboardShare])

  /* ── 输入转发 ─────────────────────────────────── */

  /** 画布坐标：把 DOM 坐标换算回**帧缓冲坐标**（画布可能被 CSS 缩放） */
  const toFb = (e: { clientX: number; clientY: number }): { x: number; y: number } | null => {
    const canvas = canvasRef.current
    if (!canvas) return null
    const rect = canvas.getBoundingClientRect()
    if (rect.width === 0 || rect.height === 0) return null
    const x = Math.floor(((e.clientX - rect.left) / rect.width) * canvas.width)
    const y = Math.floor(((e.clientY - rect.top) / rect.height) * canvas.height)
    return {
      x: Math.max(0, Math.min(canvas.width - 1, x)),
      y: Math.max(0, Math.min(canvas.height - 1, y)),
    }
  }

  const pointer = (e: React.MouseEvent<HTMLCanvasElement>): void => {
    if (viewOnly || !sessionId) return
    const pos = toFb(e)
    if (!pos) return
    void invoke<'vnc', 'sendPointer', Record<string, unknown>, unknown>('vnc', 'sendPointer', {
      sessionId,
      buttonMask: toButtonMask(e.buttons),
      x: pos.x,
      y: pos.y,
    }).catch(() => undefined)
  }

  /** 滚轮必须用非被动原生监听，才能 preventDefault 阻止外层滚动并把滚轮交给远端 */
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas || !sessionId || viewOnly || !ready) return
    const onWheelNative = (e: WheelEvent): void => {
      if (e.deltaY === 0) return
      e.preventDefault()
      const pos = toFb(e)
      if (!pos) return
      void invoke<'vnc', 'sendWheel', Record<string, unknown>, unknown>('vnc', 'sendWheel', {
        sessionId,
        x: pos.x,
        y: pos.y,
        delta: e.deltaY < 0 ? 1 : -1,
        buttonMask: toButtonMask(e.buttons),
      }).catch(() => undefined)
    }
    canvas.addEventListener('wheel', onWheelNative, { passive: false })
    return () => canvas.removeEventListener('wheel', onWheelNative)
  }, [sessionId, viewOnly, ready])

  const onKey = (e: React.KeyboardEvent, down: boolean): void => {
    if (viewOnly || !sessionId) return
    const keysym = toKeysym(e)
    if (keysym === null) return
    e.preventDefault()
    void invoke<'vnc', 'sendKey', Record<string, unknown>, unknown>('vnc', 'sendKey', {
      sessionId,
      keysym,
      down,
    }).catch(() => undefined)
  }

  /* ── 显示尺寸 ─────────────────────────────────── */

  const canvasStyle = useMemo<React.CSSProperties>(() => {
    if (!size) return {}
    if (!fitMode) return { width: size.w, height: size.h }
    // 宽高两条边同时约束：取更紧的一条边，完整显示不裁剪
    const fitted = containSize(stage.width, stage.height, size.w, size.h)
    if (fitted) return { width: fitted.width, height: fitted.height }
    return { maxWidth: '100%', maxHeight: '100%' }
  }, [size, fitMode, stage.width, stage.height])

  /* 分辨率协商/动态调整（VNC 需服务端支持 ExtendedDesktopSize/SetDesktopSize） */
  const lastResizeRef = useRef<{ w: number; h: number } | null>(null)
  useEffect(() => {
    lastResizeRef.current = null
  }, [sessionId])

  useEffect(() => {
    if (!sessionId || !ready || !hasFrame) return
    let targetW: number
    let targetH: number
    if (displayMode === 'fixed-resolution') {
      targetW = resolutionWidth ?? 1280
      targetH = resolutionHeight ?? 800
    } else {
      if (stage.width <= 0 || stage.height <= 0) return
      const dpr = window.devicePixelRatio || 1
      targetW = Math.round((stage.width * dpr) / 2) * 2
      targetH = Math.round((stage.height * dpr) / 2) * 2
    }
    targetW = Math.max(320, Math.min(8192, targetW))
    targetH = Math.max(320, Math.min(8192, targetH))
    if (targetW % 2 !== 0) targetW += 1
    if (targetH % 2 !== 0) targetH += 1
    const last = lastResizeRef.current
    if (last && Math.abs(last.w - targetW) <= 4 && Math.abs(last.h - targetH) <= 4) return
    let cancelled = false
    let timer = 0
    let attempts = 0
    const request = (): void => {
      if (cancelled) return
      void invoke<'vnc', 'sendResize', { sessionId: string; width: number; height: number }, { supported: boolean; width: number; height: number }>(
        'vnc',
        'sendResize',
        { sessionId, width: targetW, height: targetH },
      )
        .then((res) => {
          if (cancelled) return
          if (res?.supported) {
            lastResizeRef.current = { w: targetW, h: targetH }
            return
          }
          attempts += 1
          if (attempts < 8) timer = window.setTimeout(request, 500)
        })
        .catch(() => {
          attempts += 1
          if (!cancelled && attempts < 8) timer = window.setTimeout(request, 500)
        })
    }
    timer = window.setTimeout(request, displayMode === 'fixed-resolution' ? 0 : 250)
    return () => {
      cancelled = true
      if (timer) window.clearTimeout(timer)
    }
  }, [sessionId, ready, hasFrame, displayMode, resolutionWidth, resolutionHeight, stage.width, stage.height])

  useSessionClipboardSync({ kind: 'vnc', sessionId, enabled: clipboardShare && !viewOnly, ready })

  return (
    <div className={`vnc${fullscreen.active ? ' vnc--fullscreen' : ''}`} ref={fullscreen.ref}>
      {fullscreen.active ? (
        <div className="vnc-fs-toolbar" role="toolbar" aria-label="全屏工具栏">
          <Button size="sm" variant="outline" onClick={() => void fullscreen.toggle()}>
            退出全屏
          </Button>
          <span className="vnc-fs-toolbar__title">{title}</span>
          <Badge tone={ready ? 'ok' : state === 'failed' ? 'danger' : 'accent'}>
            {STATE_LABEL[state] ?? state}
          </Badge>
          <Button size="sm" variant={fitMode ? 'outline' : 'ghost'} onClick={() => setFitMode((v) => !v)}>
            {fitMode ? '适应窗口' : '原始尺寸'}
          </Button>
          <Button size="sm" variant="ghost" onClick={() => { if (sessionId) void invoke('vnc', 'refresh', { sessionId }).catch(() => undefined) }}>
            刷新画面
          </Button>
          {clipboard !== null ? (
            <Button size="sm" variant="outline" onClick={() => { void copyText(clipboard).then(() => toast.ok('已复制远端剪贴板内容')) }}>
              取回剪贴板
            </Button>
          ) : null}
        </div>
      ) : null}
      <div className="t-toolbar vnc-toolbar">
        <Icon name="eye" size={15} />
        <span className="panel-title">{title}</span>
        <Badge tone={ready ? 'ok' : state === 'failed' ? 'danger' : 'accent'}>
          {STATE_LABEL[state] ?? state}
        </Badge>
        {subtitle ? <span className="term-toolbar__meta">{subtitle}</span> : null}
        {viewOnly ? <Badge tone="warn">只读（不回送键鼠）</Badge> : null}
        {size ? (
          <span className="term-toolbar__meta">
            {size.w}×{size.h} · 已渲染 {stats.frames} 帧 · {stats.fps.toFixed(1)} fps / {stats.rects} 矩形
          </span>
        ) : null}
        <div className="t-toolbar__spacer" />
        <Button size="sm" variant={fitMode ? 'outline' : 'ghost'} onClick={() => setFitMode((v) => !v)} title="在适应窗口和原始尺寸之间切换">
          {fitMode ? '适应窗口' : '原始尺寸'}
        </Button>
        {clipboard !== null ? (
          <Button
            size="sm"
            variant="outline"
            icon="copy"
            title={clipboard.slice(0, 120)}
            onClick={() => {
              void copyText(clipboard).then(() => toast.ok('已复制远端剪贴板内容'))
            }}
          >
            取回剪贴板
          </Button>
        ) : null}
        <IconButton icon="refresh" label="重新连接" onClick={() => window.location.reload()} />
        <IconButton
          icon={fullscreen.active ? 'exit-fullscreen' : 'fullscreen'}
          label={fullscreen.active ? '退出全屏' : '全屏'}
          onClick={() => void fullscreen.toggle()}
        />
      </div>

      {state === 'failed' ? (
        <div style={{ padding: '10px 12px 0' }}>
          <Banner tone="error">连接失败：{message ?? '未知原因'}</Banner>
        </div>
      ) : null}

      <div className="vnc-stage" ref={stage.ref}>
        {/*
          画布尺寸 = 远端帧缓冲尺寸（原尺寸），显示缩放交给 CSS：
          这样 CopyRect / putImageData 的坐标与远端完全一致，不需要到处换算缩放。
        */}
        <canvas
          ref={canvasRef}
          className={`vnc-canvas${ready ? '' : ' vnc-canvas--hidden'}`}
          style={canvasStyle}
          tabIndex={0}
          onMouseDown={(e) => {
            e.currentTarget.focus()
            pointer(e)
          }}
          onMouseUp={pointer}
          onMouseMove={(e) => {
            // 只在按下状态逐像素上报：松开时移动鼠标没必要打爆 IPC
            if (e.buttons !== 0) pointer(e)
          }}
          onContextMenu={(e) => e.preventDefault()}
          onKeyDown={(e) => onKey(e, true)}
          onKeyUp={(e) => onKey(e, false)}
        />

        {!ready ? (
          <div className="vnc-overlay">
            {state === 'failed' ? (
              <EmptyState
                icon="alert-triangle"
                title="画面不可用"
                text={message ?? '连接失败或已断开。'}
              />
            ) : (
              <div className="t-loading">
                <span className="t-spinner" aria-hidden />
                <span>{STATE_LABEL[state] ?? state}…</span>
              </div>
            )}
          </div>
        ) : null}
      </div>

    </div>
  )
}

/** 连接一个 VNC 连接并返回 sessionId（供工作区调用） */
export async function connectVnc(connection: unknown): Promise<{
  sessionId: string
  scaleViewport: boolean
  clipViewport: boolean
} | null> {
  try {
    const res = await invoke<
      'vnc',
      'connect',
      { connection: unknown },
      { sessionId: string; scaleViewport?: boolean; clipViewport?: boolean }
    >('vnc', 'connect', { connection })
    return {
      sessionId: res.sessionId,
      scaleViewport: res.scaleViewport === true,
      clipViewport: res.clipViewport === true,
    }
  } catch (err) {
    toast.error(`VNC 连接失败：${errorText(err)}`)
    return null
  }
}

export default VncViewer
