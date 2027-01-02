// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

/**
 * 更新服务的纯工具：通道类型、更新源 URL 安全边界、版本比较。
 * 单独成文件，供 index.ts 与 github.ts 共用（避免循环依赖）。
 */

export type UpdateChannel = 'stable' | 'beta' | 'dev'

/** 更新源必须是 https；仅 loopback 允许 http（本地/内网自建源与测试） */
export function isAllowedUpdateUrl(raw: string): { ok: boolean; reason?: string } {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return { ok: false, reason: '更新源不是合法 URL' }
  }
  if (url.protocol === 'https:') return { ok: true }
  if (url.protocol === 'http:') {
    const h = url.hostname
    const loopback = h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]'
    return loopback
      ? { ok: true }
      : { ok: false, reason: '更新源必须使用 https（明文通道会让更新路径暴露给中间人）' }
  }
  return { ok: false, reason: `不支持的协议：${url.protocol}` }
}

/**
 * 比较版本号。
 *
 * 只做**够用的**语义比较，不引依赖：
 * - 按 `.` 切分数字段逐个比
 * - **有预发布标记的版本小于同号的正式版**（`1.0.0-beta` < `1.0.0`）
 *
 * @returns a>b 返回正数，a<b 返回负数，相等返回 0
 */
export function compareVersions(a: string, b: string): number {
  const split = (v: string): { nums: number[]; pre: string | null } => {
    const [core, ...rest] = v.trim().replace(/^v/, '').split('-')
    const nums = (core ?? '').split('.').map((s) => {
      const n = Number.parseInt(s, 10)
      return Number.isFinite(n) ? n : 0
    })
    return { nums, pre: rest.length > 0 ? rest.join('-') : null }
  }
  const A = split(a)
  const B = split(b)
  const len = Math.max(A.nums.length, B.nums.length)
  for (let i = 0; i < len; i += 1) {
    const x = A.nums[i] ?? 0
    const y = B.nums[i] ?? 0
    if (x !== y) return x - y
  }
  // 数字段相同：有预发布标记的更小
  if (A.pre === null && B.pre === null) return 0
  if (A.pre === null) return 1
  if (B.pre === null) return -1
  return A.pre === B.pre ? 0 : A.pre > B.pre ? 1 : -1
}
