// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

/**
 * 监控历史环形缓冲。
 *
 * 每个监控会话一份，只存紧凑样本（时间戳 + 几个百分比/速率），
 * 满容量后覆盖最旧的样本，内存占用有上界（360 条 × 约 60 字节 ≈ 20KB/会话）。
 * 纯逻辑模块，不依赖 Electron，便于单测。
 */

import type { MonitorHistorySample, MonitorSnapshot } from '@t1000/shared'

/** 默认每个会话保留的样本数（快档 3s 一个 ≈ 18 分钟） */
export const DEFAULT_HISTORY_CAPACITY = 360
/** 单次查询最多返回的样本数 */
export const MAX_HISTORY_LIMIT = 1000

/** 固定容量的环形缓冲：push 满后丢弃最旧样本，始终保持旧 → 新顺序 */
export class MonitorHistoryRing {
  private readonly buffer: MonitorHistorySample[] = []
  private readonly cap: number

  constructor(capacity: number = DEFAULT_HISTORY_CAPACITY) {
    this.cap = Number.isFinite(capacity)
      ? Math.min(10000, Math.max(1, Math.trunc(capacity)))
      : DEFAULT_HISTORY_CAPACITY
  }

  get capacity(): number {
    return this.cap
  }

  get size(): number {
    return this.buffer.length
  }

  push(sample: MonitorHistorySample): void {
    if (this.buffer.length >= this.cap) this.buffer.shift()
    this.buffer.push({ ...sample })
  }

  /** 返回旧 → 新的副本；limit 给定时只取最近 limit 条 */
  toArray(limit?: number): MonitorHistorySample[] {
    let out = this.buffer.map((s) => ({ ...s }))
    if (limit !== undefined && Number.isFinite(limit)) {
      const count = Math.min(this.cap, Math.max(0, Math.trunc(limit)))
      if (count < out.length) out = out.slice(out.length - count)
    }
    return out
  }

  clear(): void {
    this.buffer.length = 0
  }
}

export interface SampleFromSnapshotOptions {
  /** snapshot.at 不可解析时的兜底时刻 */
  now?: number
}

/**
 * 从一份（合并后的）快照提取紧凑样本。
 *
 * 一个监控模块都没有时返回 null（例如"未启用任何卡片"的空快照）——
 * 不把全零的假样本塞进曲线。缺失的模块按 0 记，与面板"无数据"的语义一致。
 */
export function sampleFromSnapshot(
  snapshot: MonitorSnapshot,
  options: SampleFromSnapshotOptions = {},
): MonitorHistorySample | null {
  if (!snapshot.cpu && !snapshot.memory && !snapshot.disk && !snapshot.network) return null

  const parsedAt = Date.parse(snapshot.at)
  const t = Number.isFinite(parsedAt) ? parsedAt : (options.now ?? Date.now())

  const cpu = round2Percent(snapshot.cpu?.usage ?? 0)
  const memPercent =
    snapshot.memory && snapshot.memory.totalBytes > 0
      ? round2Percent((snapshot.memory.usedBytes / snapshot.memory.totalBytes) * 100)
      : 0

  let diskPercent = 0
  if (snapshot.disk) {
    for (const part of snapshot.disk.partitions) {
      if (Number.isFinite(part.usedPercent)) {
        diskPercent = Math.max(diskPercent, part.usedPercent)
      }
    }
  }
  diskPercent = round2Percent(diskPercent)

  return {
    t,
    cpu,
    memPercent,
    diskPercent,
    rxSpeed: round2NonNeg(snapshot.network?.rxSpeed),
    txSpeed: round2NonNeg(snapshot.network?.txSpeed),
  }
}

function round2Percent(value: number): number {
  if (!Number.isFinite(value) || value < 0) return 0
  return Math.round(Math.min(100, value) * 100) / 100
}

function round2NonNeg(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value < 0) return 0
  return Math.round(value * 100) / 100
}
