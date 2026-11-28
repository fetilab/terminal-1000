// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

/**
 * Display Control 动态通道（[MS-RDPEDISP]）。
 *
 * ## 为什么需要它
 * 静态会话的分辨率在 GCC 里就定死了，要改只能重连。`DisplayControl` 让客户端在
 * 会话中途下发"显示器布局"，服务端据此重排桌面并发起一次反应激活 ——
 * 这就是"把窗口拉大，远端跟着变大"的实现方式。
 *
 * ## 报文只有两种
 * ```
 * DISPLAYCONTROL_HEADER { type(u32), length(u32) }  // length 含这 8 字节
 *   type=5 Caps          { maxNumMonitors, areaFactorA, areaFactorB }   // 各 u32
 *   type=2 MonitorLayout { layoutSize(u32), numMonitors(u32), entries[] }
 * ```
 * 每个 entry 固定 40 字节：
 * `flags, left(i32), top(i32), width, height, physW, physH, orientation,
 *   desktopScaleFactor, deviceScaleFactor`（除 left/top 外都是 u32）。
 *
 * ## 位置铁律
 * **主显示器必须在 (0,0)**，且同一布局里只能有一个 `PRIMARY`。
 * 服务端不满足这两条会静默丢弃整个布局 —— 不报错，只是"改了没反应"。
 */

import { ByteReader, ByteWriter } from '../buffer'

export const DISPLAYCONTROL_TYPE = {
  MONITOR_LAYOUT: 0x00000002,
  CAPS: 0x00000005,
} as const

const MONITOR_FLAG_PRIMARY = 0x00000001
const MONITOR_LAYOUT_ENTRY_SIZE = 40

export interface DisplayControlCaps {
  maxNumMonitors: number
  /** 单屏最大宽度（与 B 相乘得到最大面积上限） */
  maxMonitorAreaFactorA: number
  maxMonitorAreaFactorB: number
}

/** 默认能力：单屏 8K，兼容所有现存服务端 */
export const DEFAULT_DISPLAY_CAPS: DisplayControlCaps = {
  maxNumMonitors: 1,
  maxMonitorAreaFactorA: 8192,
  maxMonitorAreaFactorB: 8192,
}

/** `DISPLAYCONTROL_CAPS_PDU`（客户端→服务端） */
export function encodeCaps(caps: DisplayControlCaps = DEFAULT_DISPLAY_CAPS): Buffer {
  const w = new ByteWriter()
  w.u32(DISPLAYCONTROL_TYPE.CAPS)
  w.u32(8 + 12) // 头部 8 + 三个 u32
  w.u32(caps.maxNumMonitors)
  w.u32(caps.maxMonitorAreaFactorA)
  w.u32(caps.maxMonitorAreaFactorB)
  return w.build()
}

export interface MonitorLayoutRequest {
  width: number
  height: number
  /** 桌面缩放百分比（100 / 125 / 150 / 175 / 200） */
  desktopScaleFactor?: number
  /** 设备缩放百分比（物理 DPI 换算用，一般与桌面一致） */
  deviceScaleFactor?: number
  /** 物理尺寸（毫米）。0 表示"未知"，Windows 会自己按 DPI 推算 */
  physicalWidth?: number
  physicalHeight?: number
}

/**
 * `DISPLAYCONTROL_MONITOR_LAYOUT_PDU`（客户端→服务端）。
 *
 * 单显示器、原点在 (0,0)、标记为主屏 —— 这是最不容易被服务端拒绝的组合。
 * 宽高必须是 200..8192 之间的偶数（Windows 对奇数尺寸和过小尺寸直接拒绝）。
 */
export function encodeMonitorLayout(req: MonitorLayoutRequest): Buffer {
  const width = clampSize(req.width)
  const height = clampSize(req.height)
  const scale = normalizeScale(req.desktopScaleFactor)
  const deviceScale = normalizeScale(req.deviceScaleFactor ?? req.desktopScaleFactor)

  const w = new ByteWriter()
  w.u32(DISPLAYCONTROL_TYPE.MONITOR_LAYOUT)
  w.u32(8 + 8 + MONITOR_LAYOUT_ENTRY_SIZE) // 头 + layoutSize/numMonitors + 一个 entry
  w.u32(MONITOR_LAYOUT_ENTRY_SIZE) // MonitorLayoutSize
  w.u32(1) // NumMonitors
  w.u32(MONITOR_FLAG_PRIMARY)
  w.u32(0) // left
  w.u32(0) // top
  w.u32(width)
  w.u32(height)
  w.u32(normalizePhysical(req.physicalWidth)) // PhysicalWidth
  w.u32(normalizePhysical(req.physicalHeight)) // PhysicalHeight
  w.u32(0) // Orientation = 0（横向）
  w.u32(scale)
  w.u32(deviceScale)
  return w.build()
}

/** 解析服务端可能发来的 DisplayControl 报文（能力集或布局），排障用 */
export function parseDisplayControl(payload: Buffer): {
  type: number
  length: number
  caps?: DisplayControlCaps
  layout?: { width: number; height: number; count: number }
} | null {
  if (payload.length < 8) return null
  const r = new ByteReader(payload)
  const type = r.u32()
  const length = r.u32()
  if (type === DISPLAYCONTROL_TYPE.CAPS && r.remaining >= 12) {
    return {
      type,
      length,
      caps: {
        maxNumMonitors: r.u32(),
        maxMonitorAreaFactorA: r.u32(),
        maxMonitorAreaFactorB: r.u32(),
      },
    }
  }
  if (type === DISPLAYCONTROL_TYPE.MONITOR_LAYOUT && r.remaining >= 8) {
    const layoutSize = r.u32()
    const count = r.u32()
    let width = 0
    let height = 0
    if (layoutSize >= MONITOR_LAYOUT_ENTRY_SIZE && r.remaining >= MONITOR_LAYOUT_ENTRY_SIZE) {
      r.u32() // flags
      r.u32() // left
      r.u32() // top
      width = r.u32()
      height = r.u32()
    }
    return { type, length, layout: { width, height, count } }
  }
  return { type, length }
}

/** 宽高夹到服务端接受的区间，并保证偶数 */
function clampSize(v: number): number {
  const n = Math.round(Number.isFinite(v) ? v : 0)
  const clamped = Math.min(8192, Math.max(200, n))
  return clamped % 2 === 0 ? clamped : clamped + 1
}

/** 缩放只接受 100/125/150/175/200/225/250/300/350/400/450/500 */
function normalizeScale(v: number | undefined): number {
  const allowed = [100, 125, 150, 175, 200, 225, 250, 300, 350, 400, 450, 500]
  if (v === undefined) return 100
  const n = Math.round(v)
  let best = 100
  let bestDiff = Infinity
  for (const a of allowed) {
    const d = Math.abs(a - n)
    if (d < bestDiff) {
      bestDiff = d
      best = a
    }
  }
  return best
}

function normalizePhysical(v: number | undefined): number {
  if (v === undefined) return 0
  const n = Math.round(v)
  return n > 0 ? Math.min(0xffff, n) : 0
}
