// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

import { describe, expect, it } from 'vitest'
import type { MonitorAlertSettings, MonitorHistorySample } from '@t1000/shared'
import {
  ALERT_NOTIFICATION_TITLE,
  createAlertState,
  evaluateAlerts,
  formatAlertBody,
  formatAlertNotification,
  resetAlertState,
} from './alerts'

const BASE_SETTINGS: MonitorAlertSettings = {
  enabled: true,
  cpuPercent: 90,
  memoryPercent: 85,
  diskPercent: 80,
  cooldownSeconds: 300,
}

function sample(overrides: Partial<MonitorHistorySample> = {}): MonitorHistorySample {
  return {
    t: 1_700_000_000_000,
    cpu: 10,
    memPercent: 20,
    diskPercent: 30,
    rxSpeed: 0,
    txSpeed: 0,
    ...overrides,
  }
}

describe('evaluateAlerts 阈值告警', () => {
  it('enabled=false 时无论数值多高都不触发', () => {
    const state = createAlertState()
    expect(
      evaluateAlerts(sample({ cpu: 100, memPercent: 100, diskPercent: 100 }), { ...BASE_SETTINGS, enabled: false }, state, 1000),
    ).toEqual([])
    expect(state.lastFiredAt).toEqual({})
    // undefined 设置也视为未启用（兜底默认 enabled=false）
    expect(evaluateAlerts(sample({ cpu: 100 }), undefined, state, 1000)).toEqual([])
  })

  it('未达到阈值不触发（严格小于阈值）', () => {
    const state = createAlertState()
    const fired = evaluateAlerts(
      sample({ cpu: 89.99, memPercent: 84.9, diskPercent: 79 }),
      BASE_SETTINGS,
      state,
      1000,
    )
    expect(fired).toEqual([])
    expect(state.lastFiredAt).toEqual({})
  })

  it('等于或超过阈值即触发，并返回实测值与阈值', () => {
    const state = createAlertState()
    const fired = evaluateAlerts(
      sample({ cpu: 90, memPercent: 85, diskPercent: 80.5 }),
      BASE_SETTINGS,
      state,
      2000,
    )
    expect(fired.map((a) => a.metric)).toEqual(['cpu', 'memory', 'disk'])
    expect(fired).toEqual([
      { metric: 'cpu', label: 'CPU 使用率', value: 90, threshold: 90, at: 2000 },
      { metric: 'memory', label: '内存使用率', value: 85, threshold: 85, at: 2000 },
      { metric: 'disk', label: '磁盘使用率', value: 80.5, threshold: 80, at: 2000 },
    ])
  })

  it('缺省设置启用时使用兜底阈值 90/90/90 与冷却 300', () => {
    const state = createAlertState()
    expect(evaluateAlerts(sample({ cpu: 89 }), { enabled: true }, state, 1000)).toEqual([])
    const fired = evaluateAlerts(sample({ cpu: 90, memPercent: 91, diskPercent: 95 }), { enabled: true }, state, 1000)
    expect(fired.map((a) => a.threshold)).toEqual([90, 90, 90])
  })

  it('阈值 0 合法：任何非负样本都触发', () => {
    const state = createAlertState()
    const fired = evaluateAlerts(
      sample({ cpu: 0, memPercent: 0.5, diskPercent: 0 }),
      { enabled: true, cpuPercent: 0, memoryPercent: 0, diskPercent: 0, cooldownSeconds: 300 },
      state,
      1000,
    )
    expect(fired.map((a) => a.metric)).toEqual(['cpu', 'memory', 'disk'])
    expect(fired.map((a) => a.threshold)).toEqual([0, 0, 0])
  })

  it('同一指标在冷却期内被抑制，冷却结束后可再次触发', () => {
    const state = createAlertState()
    const t0 = 10_000
    expect(evaluateAlerts(sample({ cpu: 95 }), BASE_SETTINGS, state, t0)).toHaveLength(1)
    // 冷却期内（< 300s）
    expect(evaluateAlerts(sample({ cpu: 96 }), BASE_SETTINGS, state, t0 + 299_000)).toEqual([])
    expect(state.lastFiredAt.cpu).toBe(t0)
    // 恰好满 300s 可以再次触发
    const again = evaluateAlerts(sample({ cpu: 97 }), BASE_SETTINGS, state, t0 + 300_000)
    expect(again).toHaveLength(1)
    expect(again[0]!.value).toBe(97)
    expect(state.lastFiredAt.cpu).toBe(t0 + 300_000)
  })

  it('冷却按指标独立计数：CPU 冷却中不影响内存/磁盘触发', () => {
    const state = createAlertState()
    const t0 = 10_000
    expect(evaluateAlerts(sample({ cpu: 95 }), BASE_SETTINGS, state, t0).map((a) => a.metric)).toEqual(['cpu'])
    const fired = evaluateAlerts(
      sample({ cpu: 95, memPercent: 90, diskPercent: 90 }),
      BASE_SETTINGS,
      state,
      t0 + 1_000,
    )
    expect(fired.map((a) => a.metric)).toEqual(['memory', 'disk'])
  })

  it('cooldownSeconds = 0 时每个超限样本都会触发', () => {
    const state = createAlertState()
    const settings = { ...BASE_SETTINGS, cooldownSeconds: 0 }
    expect(evaluateAlerts(sample({ cpu: 95 }), settings, state, 1000)).toHaveLength(1)
    expect(evaluateAlerts(sample({ cpu: 95 }), settings, state, 1000)).toHaveLength(1)
    expect(evaluateAlerts(sample({ cpu: 95 }), settings, state, 1001)).toHaveLength(1)
  })

  it('resetAlertState 清空冷却记录', () => {
    const state = createAlertState()
    expect(evaluateAlerts(sample({ cpu: 95 }), BASE_SETTINGS, state, 1000)).toHaveLength(1)
    resetAlertState(state)
    expect(state.lastFiredAt).toEqual({})
    expect(evaluateAlerts(sample({ cpu: 95 }), BASE_SETTINGS, state, 1000)).toHaveLength(1)
  })
})

describe('多指标合并通知', () => {
  it('多个指标同时超限只生成一条通知正文，包含所有指标', () => {
    const state = createAlertState()
    const alerts = evaluateAlerts(
      sample({ cpu: 95.24, memPercent: 92, diskPercent: 81 }),
      BASE_SETTINGS,
      state,
      3000,
    )
    expect(alerts).toHaveLength(3)
    const body = formatAlertBody('prod-db', alerts)
    expect(body).toContain('会话 prod-db：')
    expect(body).toContain('CPU 使用率 95.2% 超过阈值 90%')
    expect(body).toContain('内存使用率 92% 超过阈值 85%')
    expect(body).toContain('磁盘使用率 81% 超过阈值 80%')
    // 三个指标之间用分号分隔，而不是拆成多条通知
    expect(body.split('；')).toHaveLength(3)
    const notification = formatAlertNotification('prod-db', alerts)
    expect(notification.title).toBe(ALERT_NOTIFICATION_TITLE)
    expect(notification.body).toBe(body)
  })

  it('会话标签为空时退回「未知会话」', () => {
    const alerts = evaluateAlerts(sample({ cpu: 95 }), BASE_SETTINGS, createAlertState(), 1000)
    expect(formatAlertBody('   ', alerts)).toContain('会话 未知会话：')
  })
})
