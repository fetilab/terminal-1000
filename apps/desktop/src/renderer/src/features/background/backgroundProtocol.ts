// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

/**
 * 背景脚本运行时的消息协议与无副作用辅助函数。
 *
 * 主线程（BackgroundScriptRunner）与沙箱 Worker（backgroundWorker）之间只通过
 * 结构化克隆消息通信，没有任何对象引用跨越边界。放在这里是为了让纯函数能在
 * vitest 的 node 环境里直接测试。
 */

/** 画布物理像素尺寸：与旧实现一致，宿主尺寸 × DPR，至少 1px */
export function computeCanvasSize(
  hostWidth: number,
  hostHeight: number,
  devicePixelRatio: number,
): { width: number; height: number } {
  const dpr = Math.max(1, devicePixelRatio || 1)
  return {
    width: Math.max(1, Math.round(hostWidth * dpr)),
    height: Math.max(1, Math.round(hostHeight * dpr)),
  }
}

/**
 * 把主进程 transpileModule 产出的 CommonJS 包成 ES module 文本。
 * Worker 会用 blob URL 动态 import 这段文本（CSP 允许 blob:，但不是 eval）。
 */
export function wrapCommonJsAsModule(js: string): string {
  return (
    'const module = { exports: {} };\n' +
    'const exports = module.exports;\n' +
    js +
    '\nexport default (module.exports && module.exports.default !== undefined) ? module.exports.default : module.exports;\n'
  )
}

/** 单帧连续失败达到该次数后停止渲染 */
export const FRAME_ERROR_LIMIT = 30

/**
 * Worker bootstrap 在加载用户脚本前会把这些全局属性遮蔽为 undefined。
 * 脚本因此无法做网络请求、加载外部代码、访问宿主存储或冒充 Worker 协议。
 */
export const BLOCKED_WORKER_GLOBALS = [
  'fetch',
  'XMLHttpRequest',
  'WebSocket',
  'WebSocketStream',
  'WebTransport',
  'EventSource',
  'importScripts',
  'WebAssembly',
  'indexedDB',
  'caches',
  'navigator',
  'location',
  'BroadcastChannel',
  'Worker',
  'SharedWorker',
  'RTCPeerConnection',
  'postMessage',
  'addEventListener',
  'removeEventListener',
  'dispatchEvent',
  'onmessage',
  'onerror',
  'close',
  'Function',
  'eval',
  'process',
  'require',
  'module',
  'global',
  'Buffer',
  '__dirname',
  '__filename',
] as const

/** Worker 的 OffscreenCanvas 上能拿到的东西仅此而已 */
export interface BackgroundFrameInfo {
  ctx: OffscreenCanvasRenderingContext2D
  canvas: OffscreenCanvas
  width: number
  height: number
  /** 距上一帧的秒数（帧率无关） */
  dt: number
  /** 距脚本启动的秒数 */
  time: number
}

export interface BackgroundInitRequest {
  type: 'init'
  /** 主线程 transfer 过来的控制权画布 */
  canvas: OffscreenCanvas
  /** 主进程编译好的 CommonJS 文本 */
  js: string
  width: number
  height: number
  fps: number
}

export interface BackgroundResizeRequest {
  type: 'resize'
  width: number
  height: number
}

export interface BackgroundDisposeRequest {
  type: 'dispose'
}

export type BackgroundWorkerRequest =
  | BackgroundInitRequest
  | BackgroundResizeRequest
  | BackgroundDisposeRequest

export type BackgroundWorkerResponse =
  | { type: 'ready' }
  | { type: 'fatal'; message: string }
  | { type: 'frame-error'; message: string }
  | { type: 'halted' }
  | { type: 'disposed' }
