// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

/**
 * 动态背景脚本运行时。
 *
 * 脚本以 TypeScript 源码形态存在（内置脚本随包分发、自定义脚本用户自选），
 * 主进程用 typescript 包做类型剥离（transpileModule），渲染层把已转译的
 * CommonJS 与一块 transfer 出去的 OffscreenCanvas 交给**独立 Worker**
 * （backgroundWorker.ts）执行 + 渲染。脚本契约见 docs/background-scripts.md：
 *
 * ```ts
 * export default function frame(api: FrameInfo): void
 * // 或
 * export default { frame(api): void, dispose?(): void }
 * ```
 *
 * 安全边界：脚本在 Worker 全局里运行，拿不到 window/document/window.t1000/IPC/DOM；
 * Worker bootstrap 还会遮蔽网络与会话类全局。**绝不**回退到主线程执行 ——
 * Worker 或 OffscreenCanvas 不可用时直接报错不渲染。
 *
 * 错误围栏：脚本抛错不会影响主界面 —— 单帧异常打一次日志后跳过，连续失败 30 次停机。
 */

import {
  computeCanvasSize,
  type BackgroundFrameInfo,
  type BackgroundWorkerRequest,
  type BackgroundWorkerResponse,
} from './backgroundProtocol'
// 用 `?worker&inline` 让 Vite 把 Worker 打成内联脚本并以 blob URL 启动：
// blob Worker 会继承页面的 CSP（script-src 'self' blob:，无 unsafe-eval），
// 因此在 Worker 里 new Function / eval / data: 动态 import 都会被 CSP 拦下。
// 若直接以 file:// 资源启动 Worker，实测它不继承 CSP，脚本就能用
// `new Function` 拼出含动态 import 的代码绕过全局遮蔽。
import BackgroundWorker from './backgroundWorker?worker&inline'

export type { BackgroundFrameInfo } from './backgroundProtocol'

const COMPILE_CACHE_MAX = 4
const compileCache = new Map<string, { js: string; mtimeMs: number }>()

async function loadCompiled(source: string): Promise<string> {
  const { invoke } = await import('../../lib/ipc')
  const res = await invoke<
    'app',
    'compileBackgroundScript',
    { source: string },
    { js: string; mtimeMs: number; path: string }
  >('app', 'compileBackgroundScript', { source })
  const cached = compileCache.get(source)
  if (cached && cached.mtimeMs === res.mtimeMs) return cached.js
  if (compileCache.size >= COMPILE_CACHE_MAX) {
    const oldest = compileCache.keys().next().value
    if (oldest !== undefined) compileCache.delete(oldest)
  }
  compileCache.set(source, { js: res.js, mtimeMs: res.mtimeMs })
  return res.js
}

/** 一个正在运行的脚本实例（画布 + Worker + 生命周期） */
export class BackgroundScriptRunner {
  private readonly canvas: HTMLCanvasElement
  private worker: Worker | null = null
  private pending: { resolve: () => void; reject: (err: Error) => void } | null = null
  private lastWidth = 0
  private lastHeight = 0
  private disposed = false
  private readonly fps: number
  private resizeObs: ResizeObserver | null = null
  private terminateTimer: ReturnType<typeof setTimeout> | null = null

  constructor(
    private readonly host: HTMLElement,
    private readonly source: string,
    fps: number,
  ) {
    if (typeof Worker === 'undefined') {
      throw new Error('当前环境不支持 Web Worker，无法在沙箱中运行背景脚本')
    }
    if (typeof OffscreenCanvas === 'undefined') {
      throw new Error('当前环境不支持 OffscreenCanvas，无法安全运行背景脚本')
    }
    this.canvas = document.createElement('canvas')
    this.canvas.className = 't1000-dynbg__canvas'
    if (typeof this.canvas.transferControlToOffscreen !== 'function') {
      throw new Error('当前环境不支持 OffscreenCanvas 控制权转移，无法安全运行背景脚本')
    }
    host.appendChild(this.canvas)
    this.fps = fps
  }

  async start(): Promise<void> {
    const js = await loadCompiled(this.source)
    if (this.disposed) return
    const { width, height } = computeCanvasSize(
      this.host.clientWidth,
      this.host.clientHeight,
      window.devicePixelRatio || 1,
    )
    this.lastWidth = width
    this.lastHeight = height
    this.canvas.width = width
    this.canvas.height = height
    const offscreen = this.canvas.transferControlToOffscreen()
    const worker = new BackgroundWorker({ name: 'background-script' })
    this.worker = worker
    worker.onmessage = (ev: MessageEvent<BackgroundWorkerResponse>): void => {
      this.handleMessage(ev.data)
    }
    worker.onerror = (ev: ErrorEvent): void => {
      const message = ev.message || 'Worker 运行时异常'
      console.error('[背景脚本] Worker 异常：', message)
      this.pending?.reject(new Error(message))
      this.pending = null
      this.terminateWorker()
    }
    this.resizeObs = new ResizeObserver(() => this.measure())
    this.resizeObs.observe(this.host)
    await new Promise<void>((resolve, reject) => {
      if (this.disposed) {
        reject(Object.assign(new Error('背景脚本已停止'), { name: 'AbortError' }))
        return
      }
      this.pending = { resolve, reject }
      worker.postMessage(
        {
          type: 'init',
          canvas: offscreen,
          js,
          width,
          height,
          fps: this.fps,
        } satisfies BackgroundWorkerRequest,
        [offscreen],
      )
    })
  }

  private handleMessage(msg: BackgroundWorkerResponse): void {
    switch (msg.type) {
      case 'ready':
        this.pending?.resolve()
        this.pending = null
        return
      case 'fatal':
        this.pending?.reject(new Error(msg.message))
        this.pending = null
        this.terminateWorker()
        return
      case 'frame-error':
        console.error('[背景脚本] 运行失败，连续失败 30 次后停机：', msg.message)
        return
      case 'halted':
        console.error('[背景脚本] 连续失败，已停止渲染')
        return
      case 'disposed':
        this.terminateWorker()
        return
      default:
        return
    }
  }

  /** 画布按宿主的物理像素尺寸铺满（cover 裁切语义在脚本里自己处理） */
  private measure(): void {
    if (this.disposed) return
    const { width, height } = computeCanvasSize(
      this.host.clientWidth,
      this.host.clientHeight,
      window.devicePixelRatio || 1,
    )
    if (width === this.lastWidth && height === this.lastHeight) return
    this.lastWidth = width
    this.lastHeight = height
    this.post({ type: 'resize', width, height })
  }

  private post(msg: BackgroundWorkerRequest): void {
    if (!this.worker) return
    try {
      this.worker.postMessage(msg)
    } catch {
      /* Worker 已终止 */
    }
  }

  private terminateWorker(): void {
    if (this.terminateTimer !== null) {
      clearTimeout(this.terminateTimer)
      this.terminateTimer = null
    }
    const worker = this.worker
    this.worker = null
    if (!worker) return
    try {
      worker.terminate()
    } catch {
      /* 忽略 */
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.resizeObs?.disconnect()
    this.resizeObs = null
    if (this.pending) {
      const pending = this.pending
      this.pending = null
      pending.reject(Object.assign(new Error('背景脚本已停止'), { name: 'AbortError' }))
    }
    const worker = this.worker
    if (worker) {
      // 先让 Worker 跑脚本的 dispose 钩子并自行 close；200ms 内没退出就强杀。
      try {
        worker.postMessage({ type: 'dispose' } satisfies BackgroundWorkerRequest)
      } catch {
        /* 忽略 */
      }
      this.terminateTimer = setTimeout(() => this.terminateWorker(), 200)
    }
    this.canvas.remove()
  }
}
