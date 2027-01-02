// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

/**
 * 监控阈值告警（纯函数模块，不依赖 Electron）。
 *
 * 判定规则：
 * - 设置 `enabled: true` 才评估；其余字段缺省时用兜底默认值；
 * - cpu / memory / disk 三个指标各自独立判断，指标值 **达到或超过** 阈值即触发；
 * - 冷却按「同一会话 + 同一指标」计：距上次触发不足 `cooldownSeconds` 的不再触发，
 *   阈值设置不变的情况下不会每个采样周期刷屏；
 * - 同一拍多个指标同时超限会合并成一条通知正文（由 formatAlertNotification 负责）。
 *
 * 冷却状态由调用方按会话持有（collector 的 SessionState.alertState），
 * 因此本模块天然按「会话 + 指标」隔离。
 */

import {
  normalizeMonitorAlertSettings,
  type MonitorAlertSettings,
  type MonitorHistorySample,
} from '@t1000/shared'

export type MonitorAlertMetric = 'cpu' | 'memory' | 'disk'

export interface MonitorAlert {
  metric: MonitorAlertMetric
  /** 中文指标名，拼通知正文用 */
  label: string
  /** 触发时的实测值（百分比） */
  value: number
  /** 触发阈值（百分比） */
  threshold: number
  /** 触发时刻（epoch ms） */
  at: number
}

/** 同一会话的告警冷却状态：每个指标记录上次触发时刻 */
export interface AlertCooldownState {
  lastFiredAt: Partial<Record<MonitorAlertMetric, number>>
}

/** 一个会话的告警状态容器（collector 创建/清理） */
export function createAlertState(): AlertCooldownState {
  return { lastFiredAt: {} }
}

export function resetAlertState(state: AlertCooldownState): void {
  state.lastFiredAt = {}
}

export const ALERT_METRIC_LABEL: Record<MonitorAlertMetric, string> = {
  cpu: 'CPU 使用率',
  memory: '内存使用率',
  disk: '磁盘使用率',
}

const THRESHOLD_KEY: Record<MonitorAlertMetric, keyof MonitorAlertSettings> = {
  cpu: 'cpuPercent',
  memory: 'memoryPercent',
  disk: 'diskPercent',
}

const METRICS: readonly MonitorAlertMetric[] = ['cpu', 'memory', 'disk']

/**
 * 评估一个样本，返回本次应触发的告警（并就地更新 `state` 的冷却时间）。
 *
 * @param sample   历史样本（cpu / memPercent / diskPercent 均为 0..100）
 * @param settings 告警设置（允许 undefined/部分字段，内部归一化）
 * @param state    该会话的冷却状态（每个会话一份）
 * @param now      当前时刻 epoch ms（可注入，便于单测）
 */
export function evaluateAlerts(
  sample: MonitorHistorySample,
  settings: Partial<MonitorAlertSettings> | null | undefined,
  state: AlertCooldownState,
  now: number,
): MonitorAlert[] {
  const resolved = normalizeMonitorAlertSettings(settings)
  if (!resolved.enabled) return []

  const at = Number.isFinite(now) ? now : Date.now()
  const cooldownMs = resolved.cooldownSeconds * 1000
  const fired: MonitorAlert[] = []

  for (const metric of METRICS) {
    const value =
      metric === 'cpu' ? sample.cpu : metric === 'memory' ? sample.memPercent : sample.diskPercent
    if (!Number.isFinite(value)) continue

    const threshold = resolved[THRESHOLD_KEY[metric]] as number
    if (value < threshold) continue

    const last = state.lastFiredAt[metric]
    if (last !== undefined && at - last < cooldownMs) continue

    state.lastFiredAt[metric] = at
    fired.push({ metric, label: ALERT_METRIC_LABEL[metric], value, threshold, at })
  }

  return fired
}

/** 系统通知标题 */
export const ALERT_NOTIFICATION_TITLE = 'terminal-1000 监控告警'

/** 把一次评估触发的告警拼成一条可读正文（多指标合并） */
export function formatAlertBody(
  sessionLabel: string,
  alerts: readonly MonitorAlert[],
): string {
  const label = sessionLabel.trim() || '未知会话'
  const parts = alerts.map(
    (a) =>
      `${a.label} ${formatPercentNumber(a.value)}% 超过阈值 ${formatPercentNumber(a.threshold)}%`,
  )
  return `会话 ${label}：${parts.join('；')}`
}

/** 通知的标题 + 正文 */
export function formatAlertNotification(
  sessionLabel: string,
  alerts: readonly MonitorAlert[],
): { title: string; body: string } {
  return { title: ALERT_NOTIFICATION_TITLE, body: formatAlertBody(sessionLabel, alerts) }
}

function formatPercentNumber(value: number): string {
  const rounded = Math.round(value * 10) / 10
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1)
}
