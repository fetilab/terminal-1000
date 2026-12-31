// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

/**
 * 动态背景脚本沙箱 Worker。
 *
 * 隔离模型：
 * - 独立 Worker 全局：没有 window / document / window.t1000 / preload / IPC；
 * - 只拿到主线程 transfer 来的 OffscreenCanvas 与一段已转译的脚本文本；
 * - bootstrap 先保存自己要用的 postMessage / 定时器 / 动态 import 引用，
 *   然后把 fetch / XHR / WebSocket / navigator / storage 等危险全局遮蔽为
 *   undefined（见 BLOCKED_WORKER_GLOBALS），脚本再做网络或读宿主数据都只会
 *   得到 undefined 或 ReferenceError；
 * - 脚本以 blob URL 动态 import 加载（CSP 允许 blob:，不是 eval / new Function）。
 *   转译产物是 CommonJS，脚本里的 import() 会被 TS 改写成 require()，而 Worker
 *   里没有 require。
 *
 * 错误围栏：单帧异常上报一次日志，连续失败 FRAME_ERROR_LIMIT 次后停止循环。
 */

import {
  BLOCKED_WORKER_GLOBALS,
  FRAME_ERROR_LIMIT,
  wrapCommonJsAsModule,
  type BackgroundFrameInfo,
  type BackgroundInitRequest,
  type BackgroundResizeRequest,
  type BackgroundWorkerRequest,
  type BackgroundWorkerResponse,
} from './backgroundProtocol'

interface BackgroundModule {
  frame?: (api: BackgroundFrameInfo) => void
  dispose?: () => void
}

interface WorkerScopeLike {
  postMessage(message: unknown, transfer?: Transferable[]): void
  addEventListener(type: 'message', listener: (ev: MessageEvent) => void): void
  close(): void
  requestAnimationFrame?: (cb: () => void) => number
  cancelAnimationFrame?: (id: number) => void
}

const scope = globalThis as unknown as WorkerScopeLike

// 必须在遮蔽全局之前捕获所有宿主能力；脚本在独立的模块作用域里，拿不到这些变量。
const hostPostMessage = scope.postMessage.bind(scope)
const hostAddEventListener = scope.addEventListener.bind(scope)
const hostClose = scope.close.bind(scope)
const hostRaf = typeof scope.requestAnimationFrame === 'function' ? scope.requestAnimationFrame.bind(scope) : null
const hostCancelRaf =
  typeof scope.cancelAnimationFrame === 'function' ? scope.cancelAnimationFrame.bind(scope) : null
const hostSetTimeout = setTimeout.bind(globalThis)
const hostClearTimeout = clearTimeout.bind(globalThis)
const hostNow = performance.now.bind(performance)
// 必须在这里捕获绑定后的函数本身 —— 不能留到调用时再取 URL.createObjectURL，
// 那时它已经被 blockUrlFactory() 遮蔽成 undefined 了。
const hostCreateObjectURL = URL.createObjectURL.bind(URL)
const hostRevokeObjectURL = URL.revokeObjectURL.bind(URL)
const createBlobUrl = (text: string): string =>
  hostCreateObjectURL(new Blob([text], { type: 'text/javascript' }))
const revokeBlobUrl = (url: string): void => hostRevokeObjectURL(url)

/** 把全局属性固定为 undefined（不可写、不可删），原型上的访问器会被遮蔽 */
function hardBlock(name: string): void {
  try {
    Object.defineProperty(globalThis, name, {
      value: undefined,
      writable: false,
      configurable: false,
      enumerable: false,
    })
  } catch {
    try {
      ;(globalThis as unknown as Record<string, unknown>)[name] = undefined
    } catch {
      /* 非关键：已经尽力遮蔽 */
    }
  }
}

/** 脚本拿不到 blob URL 工厂，避免自己拼模块再 import（纵深防御） */
function blockUrlFactory(): void {
  try {
    Object.defineProperty(URL, 'createObjectURL', {
      value: undefined,
      writable: false,
      configurable: false,
    })
  } catch {
    try {
      ;(URL as unknown as { createObjectURL?: unknown }).createObjectURL = undefined
    } catch {
      /* 忽略 */
    }
  }
  try {
    Object.defineProperty(URL, 'revokeObjectURL', {
      value: undefined,
      writable: false,
      configurable: false,
    })
  } catch {
    try {
      ;(URL as unknown as { revokeObjectURL?: unknown }).revokeObjectURL = undefined
    } catch {
      /* 忽略 */
    }
  }
}

/**
 * 只遮蔽 globalThis 自有属性不够：脚本可以沿原型链取回原始 fetch/WebSocket
 * （`Object.getPrototypeOf(globalThis).fetch`）。这里把原型链上的同名属性
 * 也固定为 undefined（不可写、不可删）。WebIDL 属性均为 configurable。
 */
function hardenProtoChain(): void {
  let proto: object | null = Object.getPrototypeOf(globalThis) as object | null
  let guard = 0
  while (proto && proto !== Object.prototype && guard < 8) {
    for (const name of BLOCKED_WORKER_GLOBALS) {
      if (Object.prototype.hasOwnProperty.call(proto, name)) {
        try {
          Object.defineProperty(proto, name, {
            value: undefined,
            writable: false,
            configurable: false,
            enumerable: false,
          })
        } catch {
          try {
            ;(proto as Record<string, unknown>)[name] = undefined
          } catch {
            /* 忽略 */
          }
        }
      }
    }
    proto = Object.getPrototypeOf(proto) as object | null
    guard += 1
  }
}

let canvas: OffscreenCanvas | null = null
let ctx: OffscreenCanvasRenderingContext2D | null = null
let mod: BackgroundModule | null = null
let fps = 30
let width = 1
let height = 1
let started = false
let halted = false
let disposed = false
let rafId: number | null = null
let timerId: ReturnType<typeof setTimeout> | null = null
let startedAt = 0
let lastFrameAt = 0
let consecutiveErrors = 0
let errorLogged = false

function report(msg: BackgroundWorkerResponse): void {
  hostPostMessage(msg)
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

async function loadScript(js: string): Promise<BackgroundModule> {
  const url = createBlobUrl(wrapCommonJsAsModule(js))
  try {
    const loaded = (await import(/* @vite-ignore */ url)) as { default?: unknown }
    const def = loaded.default
    if (typeof def === 'function') return { frame: def as (api: BackgroundFrameInfo) => void }
    return (def ?? {}) as BackgroundModule
  } finally {
    revokeBlobUrl(url)
  }
}

function resizeTo(nextWidth: number, nextHeight: number): void {
  width = Math.max(1, Math.floor(nextWidth))
  height = Math.max(1, Math.floor(nextHeight))
  if (!canvas) return
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width
    canvas.height = height
  }
}

function scheduleNextFrame(): void {
  if (!started || disposed || halted) return
  if (hostRaf) {
    rafId = hostRaf(frameStep)
    return
  }
  timerId = hostSetTimeout(frameStep, Math.max(1, Math.floor(1000 / fps)))
}

function frameStep(): void {
  if (!started || disposed || halted) return
  scheduleNextFrame()
  const now = hostNow()
  const interval = 1000 / fps
  if (now - lastFrameAt < interval) return
  const dt = Math.min(0.25, (now - lastFrameAt) / 1000)
  lastFrameAt = now
  const frame = mod?.frame
  if (!frame || !ctx || !canvas) return
  try {
    frame({
      ctx,
      canvas,
      width: canvas.width,
      height: canvas.height,
      dt,
      time: (now - startedAt) / 1000,
    })
    consecutiveErrors = 0
  } catch (err) {
    consecutiveErrors += 1
    if (!errorLogged) {
      errorLogged = true
      report({ type: 'frame-error', message: errorText(err) })
    }
    if (consecutiveErrors >= FRAME_ERROR_LIMIT) {
      halted = true
      report({ type: 'halted' })
    }
  }
}

function disposeSession(): void {
  if (disposed) return
  disposed = true
  started = false
  if (rafId !== null && hostCancelRaf) hostCancelRaf(rafId)
  rafId = null
  if (timerId !== null) hostClearTimeout(timerId)
  timerId = null
  try {
    mod?.dispose?.()
  } catch {
    /* dispose 钩子失败不影响 Worker 退出 */
  }
  mod = null
  canvas = null
  ctx = null
  report({ type: 'disposed' })
  hostClose()
}

async function initSession(msg: BackgroundInitRequest): Promise<void> {
  if (disposed) return
  canvas = msg.canvas
  fps = msg.fps > 0 ? msg.fps : 30
  resizeTo(msg.width, msg.height)
  ctx = canvas.getContext('2d')
  if (!ctx) {
    report({ type: 'fatal', message: '背景脚本画布初始化失败' })
    return
  }
  try {
    mod = await loadScript(msg.js)
  } catch (err) {
    report({ type: 'fatal', message: errorText(err) })
    return
  }
  if (disposed) return
  started = true
  startedAt = hostNow()
  lastFrameAt = startedAt
  report({ type: 'ready' })
  if (typeof mod?.frame === 'function') scheduleNextFrame()
}

hostAddEventListener('message', (ev: MessageEvent<BackgroundWorkerRequest>): void => {
  const msg = ev.data
  if (!msg || typeof msg !== 'object') return
  if (msg.type === 'init') {
    void initSession(msg)
  } else if (msg.type === 'resize') {
    const resize = msg as BackgroundResizeRequest
    resizeTo(resize.width, resize.height)
  } else if (msg.type === 'dispose') {
    disposeSession()
  }
})

// 先注册完消息监听，再遮蔽危险全局；之后任何脚本都无法使用宿主能力。
for (const name of BLOCKED_WORKER_GLOBALS) hardBlock(name)
hardenProtoChain()
blockUrlFactory()
