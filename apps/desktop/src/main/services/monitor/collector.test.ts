// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

/**
 * collector 单测：用可注入时钟 + 假采集通道驱动分档调度，不连任何主机。
 *
 * 覆盖验收点：
 * - 脚本只上传一次（版本一致完全跳过；版本不一致只装一次）
 * - 分档轮询：fast 3s 先出、medium 10s、slow 30s 互不干扰
 * - 关掉的卡片不产生采集命令；全部关掉时一次远端调用都不发
 * - 连续失败达阈值自动暂停并停掉定时器
 * - 并发取快照合并成同一次采集
 * - 缓存新鲜度、setCards 生效、stop 后静默
 */

import { describe, expect, it } from 'vitest'
import { MONITOR_TIER_INTERVALS, type MonitorCardConfig, type MonitorSnapshot } from '@t1000/shared'
import type { ExecResult } from '../session-registry'
import {
  MonitorCollector,
  defaultSettings,
  type CollectorAlertOptions,
  type CollectorClock,
  type CollectorEvents,
  type CollectorTransport,
  type MonitorStatus,
} from './collector'
import {
  HEREDOC_MARKER,
  PS_SCRIPT_VERSION,
  SCRIPT_VERSION,
  WIN_SCRIPT_NAME,
  decodePsCommand,
  detectPlatformCommand,
  windowsInstallCommands,
  windowsVersionCheckCommand,
} from './scripts'

const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

/** 受控时钟：定时器只在 advance() 时按到期顺序触发 */
class ManualClock implements CollectorClock {
  private current = 1_700_000_000_000
  private seq = 0
  private readonly timers = new Map<number, { at: number; fn: () => void }>()

  now(): number {
    return this.current
  }

  setTimeout(fn: () => void, ms: number): unknown {
    const id = ++this.seq
    this.timers.set(id, { at: this.current + ms, fn })
    return id
  }

  clearTimeout(handle: unknown): void {
    if (typeof handle === 'number') this.timers.delete(handle)
  }

  get pendingTimers(): number {
    return this.timers.size
  }

  async advance(ms: number): Promise<void> {
    const target = this.current + ms
    for (;;) {
      let nextId = -1
      let nextAt = Number.POSITIVE_INFINITY
      for (const [id, t] of this.timers) {
        if (t.at <= target && t.at < nextAt) {
          nextAt = t.at
          nextId = id
        }
      }
      if (nextId < 0) break
      const entry = this.timers.get(nextId)
      this.timers.delete(nextId)
      if (!entry) break
      this.current = entry.at
      entry.fn()
      await settle()
    }
    this.current = target
  }
}

/** 一次「所有模块都正常返回」的采集输出 */
const COLLECT_STDOUT = JSON.stringify({
  system: { hostname: 'test-host', distro: 'debian', loadAvg: [0.1, 0.2, 0.3] },
  cpu: { usage: 5, cores: [{ index: 0, usage: 5 }] },
  memory: { totalBytes: 1000, usedBytes: 400, freeBytes: 300, cachedBytes: 300 },
  network: { interfaces: [{ name: 'eth0', rxBytes: 10, txBytes: 20 }], rxSpeed: 1, txSpeed: 2 },
  disk: {
    partitions: [
      { mount: '/', totalBytes: 100, usedBytes: 50, availableBytes: 50, usedPercent: 50 },
    ],
    readSpeed: 0,
    writeSpeed: 0,
  },
  process: [{ pid: 1, command: 'init', cpu: 0, memory: 0 }],
  gpu: [],
})

const VERSION_CHECK_MARKER = 'cat "$HOME/.t1000-monitor/VERSION"'
const COLLECT_MARKER = 'T1000_PROC_LIMIT='

class FakeTransport implements CollectorTransport {
  readonly calls: { sessionId: string; command: string; timeoutMs?: number }[] = []
  /** 远端 VERSION 内容；null = 文件不存在 */
  remoteVersion: string | null = SCRIPT_VERSION
  failWith: Error | null = null
  /** 让安装命令失败（拿不到成功哨兵） */
  installFails = false
  stdout = COLLECT_STDOUT
  stderr = ''
  /** 挂起采集命令，用于测试订阅合并 */
  blocked = false
  private pending: (() => void)[] = []

  get versionChecks(): string[] {
    return this.calls.filter((c) => c.command.includes(VERSION_CHECK_MARKER)).map((c) => c.command)
  }

  get installs(): string[] {
    return this.calls.filter((c) => c.command.includes(HEREDOC_MARKER)).map((c) => c.command)
  }

  get collects(): string[] {
    return this.calls.filter((c) => c.command.startsWith(COLLECT_MARKER)).map((c) => c.command)
  }

  get lastCollect(): string {
    return this.collects[this.collects.length - 1] ?? ''
  }

  releaseAll(): void {
    const waiting = this.pending
    this.pending = []
    for (const release of waiting) release()
  }

  async exec(sessionId: string, command: string, timeoutMs?: number): Promise<ExecResult> {
    this.calls.push({ sessionId, command, timeoutMs })
    if (this.failWith) throw this.failWith

    if (this.blocked && command.startsWith(COLLECT_MARKER)) {
      await new Promise<void>((resolve) => this.pending.push(resolve))
    }

    if (command.includes(VERSION_CHECK_MARKER)) {
      return this.remoteVersion === null
        ? { stdout: '__T1000_MISSING__\n', stderr: '', code: 0 }
        : { stdout: `${this.remoteVersion}\n`, stderr: '', code: 0 }
    }
    if (command.includes(HEREDOC_MARKER)) {
      return this.installFails
        ? { stdout: '', stderr: 'mkdir: Permission denied', code: 1 }
        : { stdout: '__T1000_OK__\n', stderr: '', code: 0 }
    }
    return { stdout: this.stdout, stderr: this.stderr, code: 0 }
  }
}

interface Recorded {
  snapshots: { sessionId: string; snapshot: MonitorSnapshot }[]
  statuses: { sessionId: string; status: MonitorStatus; message?: string }[]
  errors: { sessionId: string; message: string }[]
  events: CollectorEvents
}

function recorder(): Recorded {
  const snapshots: Recorded['snapshots'] = []
  const statuses: Recorded['statuses'] = []
  const errors: Recorded['errors'] = []
  return {
    snapshots,
    statuses,
    errors,
    events: {
      onSnapshot: (sessionId, snapshot) => snapshots.push({ sessionId, snapshot }),
      onStatus: (sessionId, status, message) =>
        statuses.push({ sessionId, status, ...(message === undefined ? {} : { message }) }),
      onError: (sessionId, message) => errors.push({ sessionId, message }),
    },
  }
}

function setup(options: CollectorAlertOptions = {}): {
  clock: ManualClock
  transport: FakeTransport
  rec: Recorded
  collector: MonitorCollector
} {
  const clock = new ManualClock()
  const transport = new FakeTransport()
  const rec = recorder()
  const collector = new MonitorCollector(transport, rec.events, clock, options)
  return { clock, transport, rec, collector }
}

/** 取采集命令里的模块参数（脚本路径之后的部分） */
function moduleArgs(command: string): string[] {
  const marker = 'collect.sh"'
  const i = command.indexOf(marker)
  if (i < 0) return []
  return command
    .slice(i + marker.length)
    .trim()
    .split(/\s+/)
    .filter(Boolean)
}

function withEnabledOnly(kinds: string[]): MonitorCardConfig[] {
  return defaultSettings().cards.map((c) => ({ ...c, enabled: kinds.includes(c.kind) }))
}

describe('脚本分发（只上传一次）', () => {
  it('远端版本一致：只读一次 VERSION，永不上传', async () => {
    const { clock, transport, collector } = setup()
    await collector.start('s1')

    expect(transport.versionChecks).toHaveLength(1)
    expect(transport.installs).toHaveLength(0)
    expect(transport.collects).toHaveLength(1)

    await clock.advance(9_000) // 3 个快档节拍
    expect(transport.collects.length).toBeGreaterThan(1)
    expect(transport.versionChecks).toHaveLength(1) // 不再回远端读版本
    expect(transport.installs).toHaveLength(0)
  })

  it('远端版本落后：上传一次，之后不再重复上传', async () => {
    const { clock, transport, collector } = setup()
    transport.remoteVersion = '0'

    await collector.start('s1')
    expect(transport.versionChecks).toHaveLength(1)
    expect(transport.installs).toHaveLength(1)
    // 顺序：读版本 → 安装 → 采集
    const kinds = transport.calls.map((c) =>
      c.command === detectPlatformCommand()
        ? 'detect'
        : c.command.includes(VERSION_CHECK_MARKER)
          ? 'version'
          : c.command.includes(HEREDOC_MARKER)
            ? 'install'
            : 'collect',
    )
    expect(kinds).toEqual(['detect', 'version', 'install', 'collect'])

    await clock.advance(9_000)
    expect(transport.installs).toHaveLength(1)
    expect(transport.versionChecks).toHaveLength(1)
  })

  it('远端完全没有脚本（VERSION 缺失）：走安装', async () => {
    const { transport, collector } = setup()
    transport.remoteVersion = null
    await collector.start('s1')
    expect(transport.installs).toHaveLength(1)
    expect(transport.collects).toHaveLength(1)
  })

  it('安装失败计入失败次数并上报', async () => {
    const { transport, rec, collector } = setup()
    transport.remoteVersion = '0'
    transport.installFails = true

    const snap = await collector.start('s1')
    expect(snap).toBeNull()
    expect(transport.installs).toHaveLength(1)
    expect(rec.errors[0]?.message).toContain('安装失败')
    expect(collector.getStatus('s1')).toBe('starting')
  })
})

describe('分档轮询', () => {
  it('首采覆盖全部模块，之后 fast 档按 3s 独立刷新', async () => {
    const { clock, transport, collector } = setup()
    await collector.start('s1')

    expect(moduleArgs(transport.lastCollect)).toEqual([
      'system',
      'cpu',
      'memory',
      'network',
      'disk',
      'process',
      'gpu',
    ])

    await clock.advance(MONITOR_TIER_INTERVALS.fast)
    expect(moduleArgs(transport.lastCollect)).toEqual(['cpu'])

    await clock.advance(MONITOR_TIER_INTERVALS.fast)
    expect(moduleArgs(transport.lastCollect)).toEqual(['cpu'])

    await clock.advance(MONITOR_TIER_INTERVALS.fast)
    expect(moduleArgs(transport.lastCollect)).toEqual(['cpu'])
  })

  it('medium 档到 10s 才采，且与 fast 档互不干扰', async () => {
    const { clock, transport, collector } = setup()
    await collector.start('s1')
    await clock.advance(9_000) // 到 T+9s，只有 fast 跑过

    await clock.advance(1_000) // T+10s：medium 到期，fast 刚跑过 1s
    expect(moduleArgs(transport.lastCollect)).toEqual(['system', 'memory', 'network', 'process'])

    await clock.advance(2_000) // T+12s：fast 又到期
    expect(moduleArgs(transport.lastCollect)).toEqual(['cpu'])
  })

  it('slow 档到 30s 才采（含磁盘与 GPU）', async () => {
    const { clock, transport, collector } = setup()
    await collector.start('s1')
    const afterFirst = transport.collects.length // 首采覆盖全部档，从这之后才算数

    await clock.advance(29_000)
    for (const cmd of transport.collects.slice(afterFirst)) {
      expect(cmd).not.toContain('disk')
      expect(cmd).not.toContain('gpu')
    }

    await clock.advance(1_000) // T+30s
    const args = moduleArgs(transport.lastCollect)
    expect(args).toContain('disk')
    expect(args).toContain('gpu')
  })

  it('只启用 slow 卡片时，节拍就变成 30s（不做无谓空转）', async () => {
    const { clock, transport, collector } = setup()
    await collector.start('s1', { cards: withEnabledOnly(['disk']) })
    expect(transport.collects).toHaveLength(1)

    await clock.advance(29_000)
    expect(transport.collects).toHaveLength(1)

    await clock.advance(1_000)
    expect(transport.collects).toHaveLength(2)
    expect(moduleArgs(transport.lastCollect)).toEqual(['disk'])
  })
})

describe('按卡片开关采集', () => {
  it('关掉的卡片不产生采集命令', async () => {
    const { transport, collector } = setup()
    await collector.start('s1', { cards: withEnabledOnly(['system', 'cpu', 'memory', 'network']) })

    expect(moduleArgs(transport.lastCollect)).toEqual(['system', 'cpu', 'memory', 'network'])
    expect(transport.lastCollect).not.toContain('disk')
    expect(transport.lastCollect).not.toContain('gpu')
    expect(transport.lastCollect).not.toContain('process')
  })

  it('全部关掉：一次远端调用都不发，并给出警告', async () => {
    const { clock, transport, collector } = setup()
    const snapshot = await collector.start('s1', { cards: withEnabledOnly([]) })

    expect(transport.calls).toHaveLength(0)
    expect(transport.collects).toHaveLength(0)
    expect(snapshot?.warnings?.[0]).toContain('没有启用的监控卡片')

    await clock.advance(60_000)
    expect(transport.calls).toHaveLength(0)
  })

  it('setCards 之后按新配置采集', async () => {
    const { transport, collector } = setup()
    await collector.start('s1')
    collector.setCards(withEnabledOnly(['system', 'memory']), 's1')

    await collector.refresh('s1')
    expect(moduleArgs(transport.lastCollect)).toEqual(['system', 'memory'])
    expect(transport.lastCollect).not.toContain('cpu')
  })

  it('processLimit 透传到采集命令', async () => {
    const { transport, collector } = setup()
    await collector.start('s1', { processLimit: 3 })
    expect(transport.lastCollect).toContain('T1000_PROC_LIMIT=3')
  })
})

describe('失败与暂停', () => {
  it('连续 3 次失败后自动暂停，且不再发起任何远端调用', async () => {
    const { clock, transport, rec, collector } = setup()
    transport.failWith = new Error('远端命令超时 (8000ms)')

    await collector.start('s1') // 第 1 次失败
    expect(collector.getStatus('s1')).toBe('starting')
    expect(rec.errors).toHaveLength(1)
    expect(rec.errors[0]?.message).toContain('超时')

    await clock.advance(MONITOR_TIER_INTERVALS.fast) // 第 2 次
    expect(collector.getStatus('s1')).toBe('starting')

    await clock.advance(MONITOR_TIER_INTERVALS.fast) // 第 3 次 → 暂停
    expect(collector.getStatus('s1')).toBe('paused')
    expect(rec.errors).toHaveLength(3)

    const paused = rec.statuses.filter((s) => s.status === 'paused')
    expect(paused).toHaveLength(1)
    expect(paused[0]?.message).toContain('已自动暂停')

    const callsAtPause = transport.calls.length
    await clock.advance(120_000)
    expect(transport.calls.length).toBe(callsAtPause)
    expect(clock.pendingTimers).toBe(0)
  })

  it('阈值可配：设为 1 时首次失败即暂停', async () => {
    const { transport, rec, collector } = setup()
    transport.failWith = new Error('boom')
    await collector.start('s1', { failurePauseThreshold: 1 })
    expect(collector.getStatus('s1')).toBe('paused')
    expect(rec.errors).toHaveLength(1)
  })

  it('成功后失败计数清零（不会攒够阈值）', async () => {
    const { clock, transport, rec, collector } = setup()
    transport.failWith = new Error('偶发失败')
    await collector.start('s1') // 1 次失败
    transport.failWith = null
    await clock.advance(MONITOR_TIER_INTERVALS.fast) // 成功
    expect(collector.getStatus('s1')).toBe('running')

    transport.failWith = new Error('再失败')
    await clock.advance(MONITOR_TIER_INTERVALS.fast) // 1 次失败（计数从 0 开始）
    expect(collector.getStatus('s1')).toBe('running')
    expect(rec.errors).toHaveLength(2)
  })

  it('暂停后手动 refresh 能恢复调度', async () => {
    const { clock, transport, collector } = setup()
    transport.failWith = new Error('boom')
    await collector.start('s1', { failurePauseThreshold: 1 })
    expect(collector.getStatus('s1')).toBe('paused')

    transport.failWith = null
    await collector.refresh('s1')
    expect(collector.getStatus('s1')).toBe('running')

    const before = transport.collects.length
    await clock.advance(MONITOR_TIER_INTERVALS.fast)
    expect(transport.collects.length).toBeGreaterThan(before)
  })

  it('stop 之后彻底静默', async () => {
    const { clock, transport, collector } = setup()
    await collector.start('s1')
    collector.stop('s1')
    expect(collector.getStatus('s1')).toBe('stopped')

    const calls = transport.calls.length
    await clock.advance(120_000)
    expect(transport.calls.length).toBe(calls)
  })
})

describe('快照获取', () => {
  it('并发 force 取快照合并成同一次采集', async () => {
    const { transport, collector } = setup()
    await collector.start('s1')
    const before = transport.collects.length

    transport.blocked = true
    const p1 = collector.snapshot('s1', { force: true })
    const p2 = collector.snapshot('s1', { force: true })
    await settle()
    expect(transport.collects.length).toBe(before + 1)

    transport.releaseAll()
    const [a, b] = await Promise.all([p1, p2])
    expect(a).toBe(b)
    expect(transport.collects.length).toBe(before + 1)
  })

  it('默认取快照吃缓存，不产生新命令', async () => {
    const { transport, collector } = setup()
    await collector.start('s1')
    const before = transport.collects.length

    const snapshot = await collector.snapshot('s1')
    expect(transport.collects.length).toBe(before)
    expect(snapshot).toBe(collector.peek('s1'))
    expect(snapshot.system?.hostname).toBe('test-host')
  })

  it('stderr 作为警告保留，不影响快照', async () => {
    const { transport, collector } = setup()
    transport.stderr = 'df: /run/user/1000: Permission denied\n'
    await collector.start('s1')
    const snapshot = collector.peek('s1')
    expect(snapshot?.warnings).toContain('df: /run/user/1000: Permission denied')
    expect(snapshot?.cpu?.usage).toBe(5)
  })

  it('未启动的会话取快照只回空警告，不碰远端', async () => {
    const { transport, collector } = setup()
    expect(collector.getStatus('unknown')).toBe('idle')

    const snapshot = await collector.snapshot('unknown')
    expect(snapshot.warnings?.[0]).toContain('未运行')
    expect(transport.calls).toHaveLength(0)
  })
})

describe('生命周期', () => {
  it('重复 start 幂等，返回当前快照', async () => {
    const { transport, collector } = setup()
    const first = await collector.start('s1')
    const second = await collector.start('s1')
    expect(second).toBe(first)
    expect(transport.collects).toHaveLength(1)
  })

  it('状态事件顺序：starting → running', async () => {
    const { rec, collector } = setup()
    await collector.start('s1')
    expect(rec.statuses.map((s) => s.status)).toEqual(['starting', 'running'])
  })

  it('dispose 清掉所有定时器', async () => {
    const { clock, collector } = setup()
    await collector.start('s1')
    collector.dispose()
    expect(clock.pendingTimers).toBe(0)
  })

  it('forget 移除会话状态', async () => {
    const { collector } = setup()
    await collector.start('s1')
    collector.forget('s1')
    expect(collector.getStatus('s1')).toBe('idle')
    expect(collector.peek('s1')).toBeNull()
  })
})

/* ── 分档快照合并 / 代理通道 ─────────────────────────────────────────────── */

/**
 * 只回"本次请求的模块"的通道，用来验证分档合并。
 * 真实脚本就是这么干的：`collect.sh cpu` 只输出 `{"cpu":...}`。
 */
class PerModuleTransport implements CollectorTransport {
  collects: string[] = []
  versionChecks = 0

  async exec(_sessionId: string, command: string): Promise<ExecResult> {
    if (command.startsWith('powershell.exe')) {
      // 平台探测（EncodedCommand）命令：回答非 Windows → 走 POSIX 路径，不计入 collects
      return { stdout: 'Linux\n', stderr: '', code: 0 }
    }
    if (command.includes('VERSION')) {
      this.versionChecks += 1
      return { stdout: `${SCRIPT_VERSION}\n`, stderr: '', code: 0 }
    }
    this.collects.push(command)
    // 采集命令形如 `T1000_PROC_LIMIT=8 ... sh "$HOME/.../collect.sh" cpu memory`
    const modules = (command.split(/\.sh"?\s+/).at(-1) ?? '').trim().split(/\s+/)
    const out: Record<string, unknown> = {}
    for (const mod of modules) {
      if (mod === 'cpu') out.cpu = { usage: 7, cores: [] }
      if (mod === 'memory') out.memory = { totalBytes: 100, usedBytes: 40, freeBytes: 60 }
      if (mod === 'disk')
        out.disk = { partitions: [{ mount: '/', totalBytes: 10, usedBytes: 5, availableBytes: 5, usedPercent: 50 }] }
    }
    return { stdout: JSON.stringify(out), stderr: '', code: 0 }
  }
}

describe('分档采集的快照合并', () => {
  it('fast 拍只采了 cpu，但面板上其它卡片的数据仍在（不再闪烁/消失）', async () => {
    const clock = new ManualClock()
    const transport = new PerModuleTransport()
    const rec = recorder()
    const collector = new MonitorCollector(transport, rec.events, clock)
    const cards: MonitorCardConfig[] = [
      { kind: 'cpu', enabled: true, order: 0, tier: 'fast' },
      { kind: 'memory', enabled: true, order: 1, tier: 'medium' },
      { kind: 'disk', enabled: true, order: 2, tier: 'slow' },
    ]
    await collector.start('s1', { cards })

    // 首拍覆盖所有档位
    const first = collector.peek('s1')
    expect(first?.cpu).toBeTruthy()
    expect(first?.memory).toBeTruthy()
    expect(first?.disk).toBeTruthy()

    await clock.advance(MONITOR_TIER_INTERVALS.fast)
    const afterFast = collector.peek('s1')
    expect(afterFast?.cpu).toBeTruthy()
    // 关键断言：本拍没采的模块沿用上一拍，而不是被抹掉
    expect(afterFast?.memory).toBeTruthy()
    expect(afterFast?.disk).toBeTruthy()
    // 最后一条命令确实只有 cpu
    expect(transport.collects.at(-1)?.trim().endsWith('cpu')).toBe(true)
  })

  it('关掉卡片后旧数据立即从快照里摘掉', async () => {
    const clock = new ManualClock()
    const transport = new PerModuleTransport()
    const rec = recorder()
    const collector = new MonitorCollector(transport, rec.events, clock)
    await collector.start('s1', {
      cards: [
        { kind: 'cpu', enabled: true, order: 0, tier: 'fast' },
        { kind: 'memory', enabled: true, order: 1, tier: 'medium' },
      ],
    })
    expect(collector.peek('s1')?.memory).toBeTruthy()

    collector.setCards(
      [
        { kind: 'cpu', enabled: true, order: 0, tier: 'fast' },
        { kind: 'memory', enabled: false, order: 1, tier: 'medium' },
      ],
      's1',
    )
    expect(collector.peek('s1')?.memory).toBeUndefined()
    // 新配置立即触发一次补采（不用等 10 秒的 medium 档）
    await settle()
    expect(transport.collects.length).toBeGreaterThanOrEqual(2)
  })
})

describe('代理通道优先', () => {
  const AGENT_JSON = JSON.stringify({
    cpu: { usage: 42, cores: [] },
    memory: { totalBytes: 100, usedBytes: 60, freeBytes: 40 },
  })

  it('代理可用时不跑任何采集脚本，快照标记 source=agent', async () => {
    const clock = new ManualClock()
    const transport: CollectorTransport = {
      exec: async (_sessionId, command) => {
        // 平台探测是采集前的唯一一次 exec；POSIX 探明后其余命令必须走代理
        if (command === detectPlatformCommand()) {
          return { stdout: 'Linux\n', stderr: '', code: 0 }
        }
        throw new Error('代理可用时不应该 exec 采集脚本')
      },
      agentSample: async () => ({ json: AGENT_JSON, version: '2' }),
    }
    const rec = recorder()
    const collector = new MonitorCollector(transport, rec.events, clock)
    const snap = await collector.start('s1')
    expect(snap?.cpu?.usage).toBe(42)
    expect(snap?.source).toBe('agent')
    expect(snap?.agentVersion).toBe('2')
  })

  it('代理返回 null 时自动回退脚本模式（服务器没装代理不影响监控）', async () => {
    const clock = new ManualClock()
    const transport = new PerModuleTransport()
    const withAgent: CollectorTransport = {
      exec: (s, c, t) => transport.exec(s, c),
      agentSample: async () => null,
    }
    const rec = recorder()
    const collector = new MonitorCollector(withAgent, rec.events, clock)
    const snap = await collector.start('s1', {
      cards: [{ kind: 'cpu', enabled: true, order: 0, tier: 'fast' }],
    })
    expect(snap?.cpu?.usage).toBe(7)
    expect(snap?.source).toBe('script')
    expect(transport.collects.length).toBe(1)
  })
})

/* ── Windows 平台（PowerShell 采集）──────────────────────────────────────── */

const WIN_COLLECT_STDOUT = JSON.stringify({
  system: { hostname: 'win-host', distro: 'Microsoft Windows 11 Pro', kernel: '10.0.22631' },
  cpu: {
    usage: 12,
    cores: [{ index: 0, usage: 12 }],
    model: 'Fake CPU',
    logicalCount: 4,
    physicalCount: 2,
  },
  memory: { totalBytes: 8000, usedBytes: 4000, freeBytes: 4000 },
})

/** Windows 假通道：按命令形态回答探测/版本/安装/采集 */
class WinFakeTransport implements CollectorTransport {
  readonly calls: { sessionId: string; command: string; timeoutMs?: number }[] = []
  winRemoteVersion: string | null = PS_SCRIPT_VERSION
  installFails = false
  collectFails = false
  stdout = WIN_COLLECT_STDOUT
  agentSampleCalls = 0
  private agentJson: string | null = null

  withAgent(json: string): this {
    this.agentJson = json
    return this
  }

  async agentSample(): Promise<{ json: string; version: string } | null> {
    this.agentSampleCalls += 1
    return this.agentJson ? { json: this.agentJson, version: '9' } : null
  }

  get detectCalls(): number {
    return this.calls.filter((c) => c.command === detectPlatformCommand()).length
  }

  get versionChecks(): number {
    return this.calls.filter((c) => c.command === windowsVersionCheckCommand()).length
  }

  get installs(): string[] {
    const cmds = windowsInstallCommands()
    return this.calls.filter((c) => cmds.includes(c.command)).map((c) => c.command)
  }

  get collects(): string[] {
    const cmds = windowsInstallCommands()
    return this.calls
      .filter(
        (c) =>
          c.command !== detectPlatformCommand() &&
          c.command !== windowsVersionCheckCommand() &&
          !cmds.includes(c.command) &&
          decodePsCommand(c.command).includes(WIN_SCRIPT_NAME),
      )
      .map((c) => c.command)
  }

  async exec(sessionId: string, command: string, timeoutMs?: number): Promise<ExecResult> {
    this.calls.push({ sessionId, command, timeoutMs })
    if (command === detectPlatformCommand()) {
      return { stdout: '__T1000_WIN__\n', stderr: '', code: 0 }
    }
    if (command === windowsVersionCheckCommand()) {
      return {
        stdout:
          this.winRemoteVersion === null ? '__T1000_MISSING__\n' : `${this.winRemoteVersion}\n`,
        stderr: '',
        code: 0,
      }
    }
    const cmds = windowsInstallCommands()
    const idx = cmds.indexOf(command)
    if (idx >= 0) {
      if (this.installFails && idx === 1) {
        return { stdout: '', stderr: 'chunk write failed', code: 1 }
      }
      return { stdout: idx === cmds.length - 1 ? '__T1000_OK__\n' : '', stderr: '', code: 0 }
    }
    if (this.collectFails) {
      return { stdout: '', stderr: 'parser error: oh no', code: 1 }
    }
    return { stdout: this.stdout, stderr: '', code: 0 }
  }
}

describe('Windows 平台（PowerShell 采集）', () => {
  function setupWin(): {
    clock: ManualClock
    transport: WinFakeTransport
    rec: Recorded
    collector: MonitorCollector
  } {
    const clock = new ManualClock()
    const transport = new WinFakeTransport()
    const rec = recorder()
    const collector = new MonitorCollector(transport, rec.events, clock)
    return { clock, transport, rec, collector }
  }

  it('探测到 Windows：不调用 agentSample，版本检查/采集都走 PowerShell 命令', async () => {
    const { transport, collector } = setupWin()
    transport.withAgent('{"cpu":{"usage":1,"cores":[]}}')

    const snap = await collector.start('w1')
    expect(snap?.source).toBe('script')
    expect(snap?.system?.hostname).toBe('win-host')
    expect(transport.agentSampleCalls).toBe(0)
    // 顺序：探测 → 版本检查 → 采集（版本一致，不安装）
    expect(transport.calls.map((c) => c.command)).toEqual([
      detectPlatformCommand(),
      windowsVersionCheckCommand(),
      expect.any(String),
    ])
    // 没有任何 POSIX 命令泄漏
    for (const c of transport.calls) {
      expect(c.command).not.toContain('collect.sh')
      expect(c.command).not.toContain(HEREDOC_MARKER)
    }
    // 采集命令带全部模块与默认进程上限
    const collect = decodePsCommand(transport.calls[2]?.command ?? '')
    expect(collect).toContain("-Modules 'system,cpu,memory,network,disk,process,gpu'")
    expect(collect).toContain('-ProcLimit 8')
  })

  it('Windows 平台缓存：第二次采集不再探测平台、不再读版本', async () => {
    const { clock, transport, collector } = setupWin()
    await collector.start('w1')
    expect(transport.detectCalls).toBe(1)
    expect(transport.versionChecks).toBe(1)

    await clock.advance(MONITOR_TIER_INTERVALS.fast)
    expect(transport.detectCalls).toBe(1)
    expect(transport.versionChecks).toBe(1)
    expect(transport.installs).toHaveLength(0)
    expect(transport.collects.length).toBe(2)
    expect(collector.getPlatform('w1')).toBe('windows')
  })

  it('ps.version 缺失/版本不一致：分片安装一次，之后不再重复', async () => {
    const { clock, transport, collector } = setupWin()
    transport.winRemoteVersion = '0'
    await collector.start('w1')

    const expected = windowsInstallCommands().length
    expect(transport.installs).toHaveLength(expected)
    expect(transport.collects).toHaveLength(1)

    await clock.advance(MONITOR_TIER_INTERVALS.fast)
    expect(transport.installs).toHaveLength(expected)
    expect(transport.detectCalls).toBe(1)
  })

  it('安装分片失败：错误可读（含分片序号与 stderr）并计入失败', async () => {
    const { transport, rec, collector } = setupWin()
    transport.winRemoteVersion = '0'
    transport.installFails = true

    const snap = await collector.start('w1')
    expect(snap).toBeNull()
    expect(rec.errors[0]?.message).toContain('安装失败')
    expect(rec.errors[0]?.message).toContain('2/')
    expect(rec.errors[0]?.message).toContain('chunk write failed')
  })

  it('采集命令失败（退出码 > 0）：错误可读、计入失败并触发自动暂停', async () => {
    const { transport, rec, collector } = setupWin()
    transport.collectFails = true

    await collector.start('w1', { failurePauseThreshold: 1 })
    expect(collector.getStatus('w1')).toBe('paused')
    expect(rec.errors[0]?.message).toContain('PowerShell 采集失败')
    expect(rec.errors[0]?.message).toContain('parser error: oh no')
    expect(collector.getPlatform('w1')).toBe('windows')
  })

  it('探测输出不含哨兵时仍走 POSIX 路径（与原有行为一致）', async () => {
    const clock = new ManualClock()
    const transport = new FakeTransport()
    const rec = recorder()
    const collector = new MonitorCollector(transport, rec.events, clock)
    await collector.start('p1')
    // FakeTransport 对探测命令回退到普通 JSON 输出（不含哨兵）→ POSIX
    expect(collector.getPlatform('p1')).toBe('posix')
    expect(transport.calls[0]?.command).toBe(detectPlatformCommand())
    expect(transport.collects).toHaveLength(1)
    expect(rec.snapshots[0]?.snapshot.cpu?.usage).toBe(5)
  })
})

describe('历史曲线与告警', () => {
  const HIGH_STDOUT = JSON.stringify({
    system: { hostname: 'hot-host' },
    cpu: { usage: 95, cores: [{ index: 0, usage: 95 }] },
    memory: { totalBytes: 100, usedBytes: 92, freeBytes: 8 },
    network: { interfaces: [], rxTotalBytes: 0, txTotalBytes: 0, rxSpeed: 0, txSpeed: 0 },
    disk: {
      partitions: [
        { mount: '/', totalBytes: 100, usedBytes: 85, availableBytes: 15, usedPercent: 85 },
      ],
      readSpeed: 0,
      writeSpeed: 0,
    },
  })

  it('成功快照追加历史样本（旧 → 新），支持 limit，stop 清空历史', async () => {
    const { clock, collector } = setup()
    await collector.start('h1')
    await clock.advance(MONITOR_TIER_INTERVALS.fast)
    const all = collector.getHistory('h1')
    expect(all).toHaveLength(2)
    expect(all[0]!.t).toBeLessThan(all[1]!.t)
    expect(all[0]).toMatchObject({
      cpu: 5,
      memPercent: 40,
      diskPercent: 50,
      rxSpeed: 1,
      txSpeed: 2,
    })
    const limited = collector.getHistory('h1', 1)
    expect(limited).toHaveLength(1)
    expect(limited[0]!.t).toBe(all[1]!.t)
    collector.stop('h1')
    expect(collector.getHistory('h1')).toEqual([])
  })

  it('历史缓冲容量受 historyCapacity 控制（只保留最近 N 条）', async () => {
    const { clock, collector } = setup({ historyCapacity: 2 })
    await collector.start('h-cap')
    await clock.advance(MONITOR_TIER_INTERVALS.fast)
    await clock.advance(MONITOR_TIER_INTERVALS.fast)
    const hist = collector.getHistory('h-cap')
    expect(hist).toHaveLength(2)
  })

  it('forget 清理会话状态与历史', async () => {
    const { collector } = setup()
    await collector.start('h2')
    expect(collector.getHistory('h2').length).toBeGreaterThan(0)
    collector.forget('h2')
    expect(collector.getHistory('h2')).toEqual([])
    expect(collector.getStatus('h2')).toBe('idle')
  })

  it('告警关闭时不调用 notify（即使数值远超阈值）', async () => {
    const calls: { title: string; body: string }[] = []
    const { transport, collector } = setup({
      getAlertSettings: () => ({
        enabled: false,
        cpuPercent: 10,
        memoryPercent: 10,
        diskPercent: 10,
        cooldownSeconds: 300,
      }),
      notify: (title, body) => calls.push({ title, body }),
    })
    transport.stdout = HIGH_STDOUT
    await collector.start('a1')
    expect(calls).toEqual([])
  })

  it('多个指标同时超限合并成一条通知，正文带会话标签', async () => {
    const calls: { title: string; body: string }[] = []
    const { transport, collector } = setup({
      getAlertSettings: () => ({
        enabled: true,
        cpuPercent: 90,
        memoryPercent: 90,
        diskPercent: 80,
        cooldownSeconds: 300,
      }),
      notify: (title, body) => calls.push({ title, body }),
      getSessionLabel: () => 'prod-api',
    })
    transport.stdout = HIGH_STDOUT
    await collector.start('a2')
    expect(calls).toHaveLength(1)
    expect(calls[0]!.title).toBe('terminal-1000 监控告警')
    expect(calls[0]!.body).toContain('会话 prod-api：')
    expect(calls[0]!.body).toContain('CPU 使用率 95%')
    expect(calls[0]!.body).toContain('内存使用率 92%')
    expect(calls[0]!.body).toContain('磁盘使用率 85%')
    expect(calls[0]!.body.split('；')).toHaveLength(3)
  })

  it('冷却期内不重复通知，冷却结束后再次通知', async () => {
    const calls: { title: string; body: string }[] = []
    const { clock, transport, collector } = setup({
      getAlertSettings: () => ({
        enabled: true,
        cpuPercent: 50,
        memoryPercent: 100,
        diskPercent: 100,
        cooldownSeconds: 10,
      }),
      notify: (title, body) => calls.push({ title, body }),
    })
    transport.stdout = HIGH_STDOUT
    await collector.start('a3')
    expect(calls).toHaveLength(1)
    await clock.advance(MONITOR_TIER_INTERVALS.fast) // +3s：仍在 10s 冷却内
    expect(calls).toHaveLength(1)
    await clock.advance(9_000) // 到 +12s：冷却已过
    expect(calls.length).toBeGreaterThanOrEqual(2)
  })

  it('notify 抛错不会打断采集循环', async () => {
    const { transport, collector } = setup({
      getAlertSettings: () => ({
        enabled: true,
        cpuPercent: 10,
        memoryPercent: 10,
        diskPercent: 10,
        cooldownSeconds: 300,
      }),
      notify: () => {
        throw new Error('notification backend exploded')
      },
    })
    transport.stdout = HIGH_STDOUT
    const snap = await collector.start('a4')
    expect(snap?.cpu?.usage).toBe(95)
    expect(collector.getStatus('a4')).toBe('running')
  })
})
