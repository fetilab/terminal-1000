// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

import { describe, expect, it } from 'vitest'
import type { MonitorHistorySample, MonitorSnapshot } from '@t1000/shared'
import {
  DEFAULT_HISTORY_CAPACITY,
  MonitorHistoryRing,
  sampleFromSnapshot,
} from './history'

function makeSample(n: number, overrides: Partial<MonitorHistorySample> = {}): MonitorHistorySample {
  return {
    t: 1_700_000_000_000 + n * 1000,
    cpu: n,
    memPercent: n,
    diskPercent: n,
    rxSpeed: n,
    txSpeed: n,
    ...overrides,
  }
}

describe('MonitorHistoryRing 环形缓冲', () => {
  it('默认容量 360、初始为空', () => {
    const ring = new MonitorHistoryRing()
    expect(ring.capacity).toBe(DEFAULT_HISTORY_CAPACITY)
    expect(ring.capacity).toBe(360)
    expect(ring.size).toBe(0)
    expect(ring.toArray()).toEqual([])
  })

  it('未满时按 push 顺序（旧 → 新）保存，并返回副本', () => {
    const ring = new MonitorHistoryRing(5)
    ring.push(makeSample(1))
    ring.push(makeSample(2))
    ring.push(makeSample(3))
    expect(ring.size).toBe(3)
    const arr = ring.toArray()
    expect(arr.map((s) => s.cpu)).toEqual([1, 2, 3])
    // 外部修改返回值不影响缓冲内部
    arr[0]!.cpu = 999
    expect(ring.toArray()[0]!.cpu).toBe(1)
  })

  it('满容量后覆盖最旧样本，顺序保持旧 → 新', () => {
    const ring = new MonitorHistoryRing(3)
    for (let i = 1; i <= 5; i++) ring.push(makeSample(i))
    expect(ring.size).toBe(3)
    expect(ring.capacity).toBe(3)
    expect(ring.toArray().map((s) => s.cpu)).toEqual([3, 4, 5])
  })

  it('limit 只取最近 limit 条，并保持旧 → 新顺序', () => {
    const ring = new MonitorHistoryRing(5)
    for (let i = 1; i <= 5; i++) ring.push(makeSample(i))
    expect(ring.toArray(2).map((s) => s.cpu)).toEqual([4, 5])
    expect(ring.toArray(10).map((s) => s.cpu)).toEqual([1, 2, 3, 4, 5])
    expect(ring.toArray(0)).toEqual([])
    expect(ring.toArray(1).map((s) => s.cpu)).toEqual([5])
  })

  it('clear 清空缓冲但保留容量', () => {
    const ring = new MonitorHistoryRing(4)
    ring.push(makeSample(1))
    ring.push(makeSample(2))
    ring.clear()
    expect(ring.size).toBe(0)
    expect(ring.capacity).toBe(4)
    expect(ring.toArray()).toEqual([])
    ring.push(makeSample(7))
    expect(ring.toArray().map((s) => s.cpu)).toEqual([7])
  })

  it('非法容量被规整到合法范围', () => {
    expect(new MonitorHistoryRing(0).capacity).toBe(1)
    expect(new MonitorHistoryRing(-10).capacity).toBe(1)
    expect(new MonitorHistoryRing(Number.NaN).capacity).toBe(DEFAULT_HISTORY_CAPACITY)
    expect(new MonitorHistoryRing(999_999).capacity).toBe(10000)
  })
})

describe('sampleFromSnapshot 提取紧凑样本', () => {
  const base: MonitorSnapshot = {
    sessionId: 's1',
    at: '2026-01-02T03:04:05.000Z',
    cpu: { usage: 42.345, cores: [] },
    memory: { totalBytes: 1000, usedBytes: 512, freeBytes: 488 },
    network: { interfaces: [], rxTotalBytes: 10, txTotalBytes: 20, rxSpeed: 1234.5, txSpeed: 678.9 },
    disk: {
      partitions: [
        { mount: '/', totalBytes: 100, usedBytes: 50, availableBytes: 50, usedPercent: 50 },
        { mount: '/data', totalBytes: 100, usedBytes: 80, availableBytes: 20, usedPercent: 80 },
      ],
      readSpeed: 0,
      writeSpeed: 0,
    },
  }

  it('提取 CPU / 内存 / 最大磁盘分区 / 网络速率，并按两位小数取整', () => {
    const sample = sampleFromSnapshot(base)
    expect(sample).not.toBeNull()
    expect(sample!.t).toBe(Date.parse(base.at))
    expect(sample!.cpu).toBe(42.35)
    expect(sample!.memPercent).toBe(51.2)
    expect(sample!.diskPercent).toBe(80)
    expect(sample!.rxSpeed).toBe(1234.5)
    expect(sample!.txSpeed).toBe(678.9)
  })

  it('没有任何可绘制模块时返回 null（不塞全零假样本）', () => {
    expect(sampleFromSnapshot({ sessionId: 's1', at: base.at })).toBeNull()
    expect(sampleFromSnapshot({ sessionId: 's1', at: base.at, system: { hostname: 'h' } })).toBeNull()
  })

  it('缺失模块按 0 记', () => {
    const sample = sampleFromSnapshot({
      sessionId: 's1',
      at: base.at,
      cpu: { usage: 10, cores: [] },
    })
    expect(sample).toEqual({
      t: Date.parse(base.at),
      cpu: 10,
      memPercent: 0,
      diskPercent: 0,
      rxSpeed: 0,
      txSpeed: 0,
    })
  })

  it('越界/非法数值被夹紧，at 不可解析时用 now 兜底', () => {
    const sample = sampleFromSnapshot(
      {
        sessionId: 's1',
        at: 'not-a-date',
        cpu: { usage: 140, cores: [] },
        memory: { totalBytes: 100, usedBytes: 250, freeBytes: 0 },
        network: { interfaces: [], rxTotalBytes: 0, txTotalBytes: 0, rxSpeed: -5, txSpeed: Number.NaN },
        disk: {
          partitions: [
            { mount: '/', totalBytes: 1, usedBytes: 1, availableBytes: 0, usedPercent: 120 },
            { mount: '/x', totalBytes: 1, usedBytes: 0, availableBytes: 1, usedPercent: -3 },
          ],
          readSpeed: 0,
          writeSpeed: 0,
        },
      },
      { now: 12345 },
    )
    expect(sample).not.toBeNull()
    expect(sample!.t).toBe(12345)
    expect(sample!.cpu).toBe(100)
    expect(sample!.memPercent).toBe(100)
    expect(sample!.diskPercent).toBe(100)
    expect(sample!.rxSpeed).toBe(0)
    expect(sample!.txSpeed).toBe(0)
  })
})
