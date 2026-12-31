// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

import { describe, expect, it } from 'vitest'
import {
  BLOCKED_WORKER_GLOBALS,
  FRAME_ERROR_LIMIT,
  computeCanvasSize,
  wrapCommonJsAsModule,
} from './backgroundProtocol'

describe('backgroundProtocol · computeCanvasSize', () => {
  it('按 DPR 放大并至少为 1px', () => {
    expect(computeCanvasSize(800, 600, 2)).toEqual({ width: 1600, height: 1200 })
    expect(computeCanvasSize(0, 0, 1)).toEqual({ width: 1, height: 1 })
  })

  it('非法 DPR 按 1 处理', () => {
    expect(computeCanvasSize(100, 50, 0)).toEqual({ width: 100, height: 50 })
    expect(computeCanvasSize(100, 50, Number.NaN)).toEqual({ width: 100, height: 50 })
  })
})

describe('backgroundProtocol · 沙箱约束', () => {
  it('动态背景脚本的 CJS 包装保留默认导出回退语义', () => {
    const wrapped = wrapCommonJsAsModule('exports.default = 42;')
    expect(wrapped).toContain('const module = { exports: {} };')
    expect(wrapped).toContain('const exports = module.exports;')
    expect(wrapped).toContain('export default')
  })

  it('Worker 必须遮蔽网络、代码加载与宿主桥接相关全局', () => {
    const required = [
      'fetch',
      'XMLHttpRequest',
      'WebSocket',
      'EventSource',
      'importScripts',
      'WebAssembly',
      'indexedDB',
      'caches',
      'navigator',
      'postMessage',
      'addEventListener',
      'eval',
      'process',
      'require',
      'module',
    ]
    for (const name of required) {
      expect(BLOCKED_WORKER_GLOBALS).toContain(name)
    }
  })

  it('错误围栏上限保持 30 次', () => {
    expect(FRAME_ERROR_LIMIT).toBe(30)
  })
})
