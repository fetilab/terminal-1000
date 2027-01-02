// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

/**
 * monitor IPC 契约测试。
 *
 * router 注册的是「handler 表里有什么就注册什么」，所以 Actions.monitor 与实际
 * handler 的漂移不会在编译期暴露（渲染层只会收到 UNSUPPORTED）。这里把它钉死。
 *
 * 本地 PTY 目标的测试 mock 掉 node:child_process.exec：采集流程固定走
 * 版本探测 → 安装脚本 → 采集 三步（scripts.ts 的固定命令），用哨兵输出驱动，
 * 全程不往测试机的 $HOME 写真实文件。
 */

import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Actions, type AgentProbeInfo, type MonitorHistorySample } from '@t1000/shared'
import { AppError } from '../../errors'
import type { IpcContext } from '../../ipc/router'
import { clearSessions, registerSession, registerWritable } from '../session-registry'
import { INSTALL_OK_SENTINEL, VERSION_MISSING_SENTINEL } from './scripts'
import { monitorHandlers, shutdownMonitor } from './index'

const { execMock } = vi.hoisted(() => ({ execMock: vi.fn() }))

vi.mock('node:child_process', () => ({ exec: execMock }))

const fakeCtx = {
  logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
  // agentSample（SSH 路径）会构造 AgentPrefs(join(paths.userData, ...))，
  // userData 缺省会让 join(undefined, ...) 同步抛错 —— 给个临时目录
  paths: { userData: join(tmpdir(), 't1000-monitor-index-test') },
  emit: () => {},
} as unknown as IpcContext

async function call<T>(action: string, payload: unknown): Promise<T> {
  const fn = monitorHandlers[action]
  if (!fn) throw new Error(`缺少 handler: ${action}`)
  return (await fn(payload, fakeCtx)) as T
}

/** 采集脚本的假输出（字段名与 parser.ts 的别名容忍一致） */
const COLLECT_PAYLOAD = {
  system: {
    hostname: 't1000-local-host',
    distro: 'Linux',
    kernel: '6.0.0-test',
    arch: 'x86_64',
    timezone: 'UTC',
    uptimeSeconds: 42,
    users: 1,
    loadAvg: [0.1, 0.2, 0.3],
  },
  cpu: { usage: 12.5, percent: 12.5, cores: [{ id: 0, usage: 12.5 }] },
  memory: {
    totalBytes: 16_000_000_000,
    usedBytes: 8_000_000_000,
    freeBytes: 8_000_000_000,
    percent: 50,
  },
}

beforeEach(() => {
  clearSessions()
  execMock.mockReset()
  execMock.mockImplementation(
    (command: string, _options: unknown, cb: (err: null, out: string, errText: string) => void) => {
      // 分派顺序有讲究：install 命令的 heredoc 里内嵌了整个 COLLECTOR_SCRIPT，
      // 脚本正文同样包含 T1000_PROC_LIMIT / mkdir -p 字样，所以先判 mkdir -p
      if (command.includes('mkdir -p')) cb(null, `${INSTALL_OK_SENTINEL}\n`, '')
      else if (command.includes('T1000_PROC_LIMIT')) cb(null, JSON.stringify(COLLECT_PAYLOAD), '')
      else cb(null, `${VERSION_MISSING_SENTINEL}\n`, '')
    },
  )
})

afterEach(() => {
  // 清掉采集器单例（含分档调度的定时器），不留悬挂定时器
  shutdownMonitor()
  clearSessions()
})

describe('monitor IPC 契约', () => {
  it('handler 动作集合与 Actions.monitor 完全一致', () => {
    expect(Object.keys(monitorHandlers).sort()).toEqual([...Actions.monitor].sort())
  })

  it('每个动作都是可调用函数', () => {
    for (const [action, handler] of Object.entries(monitorHandlers)) {
      expect(typeof handler, `动作 ${action} 应该是函数`).toBe('function')
    }
  })

  it('不重复导出动作名', () => {
    const names = Object.keys(monitorHandlers)
    expect(new Set(names).size).toBe(names.length)
  })
})

describe('本地 PTY 会话作为监控目标', () => {
  const PTY_ID = 'pty-test-local'

  beforeEach(() => {
    registerWritable({
      sessionId: PTY_ID,
      kind: 'pty',
      title: '本地终端测试',
      write: () => {},
      canWrite: () => true,
    })
  })

  it('★ start 接受本地 PTY：首拍产出快照，来源是脚本模式', async () => {
    const res = await call<{
      sessionId: string
      status: string
      snapshot: { system?: { hostname?: string }; source?: string } | null
    }>('start', { sessionId: PTY_ID })

    expect(res.sessionId).toBe(PTY_ID)
    expect(res.status).toBe('running')
    expect(res.snapshot?.system?.hostname).toBe('t1000-local-host')
    // 本地 PTY 没有代理，恒走脚本模式
    expect(res.snapshot?.source).toBe('script')
  })

  it('★ 采集命令真的经过本机 child_process.exec（固定脚本，非用户输入）', async () => {
    await call('start', { sessionId: PTY_ID })
    const collectCalls = execMock.mock.calls.filter((c) =>
      String(c[0]).includes('T1000_PROC_LIMIT'),
    )
    expect(collectCalls.length).toBeGreaterThan(0)
    expect(String(collectCalls[0]?.[0])).toContain('$HOME/.t1000-monitor')
  })

  it('★ getSnapshot(force) / refresh 对本地 PTY 可用', async () => {
    await call('start', { sessionId: PTY_ID })
    const snap = await call<{ sessionId: string; system?: { hostname?: string } }>('getSnapshot', {
      sessionId: PTY_ID,
      force: true,
    })
    expect(snap.sessionId).toBe(PTY_ID)
    expect(snap.system?.hostname).toBe('t1000-local-host')
    const refreshed = await call<unknown>('refresh', { sessionId: PTY_ID })
    expect(refreshed).toBeTruthy()
  })

  it('★ getHistory 返回已采集的历史样本，limit 生效，未知会话返回空数组', async () => {
    await call('start', { sessionId: PTY_ID })
    const res = await call<{ samples: MonitorHistorySample[] }>('getHistory', {
      sessionId: PTY_ID,
      limit: 360,
    })
    expect(res.samples.length).toBeGreaterThan(0)
    expect(res.samples[0]).toMatchObject({ cpu: 12.5, memPercent: 50, diskPercent: 0 })
    expect(typeof res.samples[0]!.t).toBe('number')
    const limited = await call<{ samples: MonitorHistorySample[] }>('getHistory', {
      sessionId: PTY_ID,
      limit: 1,
    })
    expect(limited.samples).toHaveLength(1)
    const unknown = await call<{ samples: MonitorHistorySample[] }>('getHistory', {
      sessionId: 'no-such-session',
    })
    expect(unknown.samples).toEqual([])
  })

  it('★ probeAgent 对本地 PTY 返回不弹窗的结构化信息', async () => {
    const probe = await call<AgentProbeInfo>('probeAgent', { sessionId: PTY_ID })
    expect(probe.sessionId).toBe(PTY_ID)
    expect(probe.host).toBe('localhost')
    expect(probe.port).toBeNull()
    expect(probe.username.length).toBeGreaterThan(0)
    expect(probe.machine).toBeNull()
    expect(probe.arch).toBeNull()
    expect(probe.home).toBeNull()
    expect(probe.installed).toBe(false)
    expect(probe.version).toBeNull()
    expect(probe.state).toBeNull()
    // decision 'never'：渲染层的安装询问分支永远不命中，不弹窗
    expect(probe.decision).toBe('never')
    expect(probe.needsUpgrade).toBe(false)
  })

  it('★ install/stop/uninstall 代理对本地 PTY 明确拒绝（UNSUPPORTED，不是 NOT_CONNECTED）', async () => {
    await expect(call('installAgent', { sessionId: PTY_ID })).rejects.toMatchObject({
      code: 'UNSUPPORTED',
    })
    await expect(call('stopAgent', { sessionId: PTY_ID })).rejects.toMatchObject({
      code: 'UNSUPPORTED',
    })
    await expect(call('uninstallAgent', { sessionId: PTY_ID })).rejects.toMatchObject({
      code: 'UNSUPPORTED',
    })
    // 顺带钉死错误类型
    try {
      await call('installAgent', { sessionId: PTY_ID })
      expect.unreachable('installAgent 应该拒绝')
    } catch (err) {
      expect(err).toBeInstanceOf(AppError)
    }
  })

  it('telnet 可写会话不具备 exec 能力，不能作为监控目标', async () => {
    registerWritable({
      sessionId: 'telnet-x',
      kind: 'telnet',
      title: 'telnet',
      write: () => {},
      canWrite: () => true,
    })
    await expect(call('start', { sessionId: 'telnet-x' })).rejects.toMatchObject({
      code: 'NOT_CONNECTED',
    })
  })

  it('未知的会话 id 仍然 NOT_CONNECTED', async () => {
    await expect(call('start', { sessionId: 'nope' })).rejects.toMatchObject({
      code: 'NOT_CONNECTED',
    })
    await expect(call('probeAgent', { sessionId: 'nope' })).rejects.toMatchObject({
      code: 'NOT_CONNECTED',
    })
  })
})

describe('SSH 会话监控不受影响', () => {
  it('★ SSH 会话仍走 session.exec（不经过本机 child_process）', async () => {
    const remoteExec = vi.fn(async (command: string) => {
      if (command.includes('mkdir -p')) return { stdout: `${INSTALL_OK_SENTINEL}\n`, stderr: '', code: 0 }
      if (command.includes('T1000_PROC_LIMIT'))
        return { stdout: JSON.stringify(COLLECT_PAYLOAD), stderr: '', code: 0 }
      return { stdout: `${VERSION_MISSING_SENTINEL}\n`, stderr: '', code: 0 }
    })
    registerSession({
      sessionId: 'ssh-1',
      connectionId: 'conn-1',
      client: {} as never,
      host: '192.0.2.10',
      port: 22,
      username: 'root',
      state: 'ready',
      connectedAt: Date.now(),
      exec: remoteExec,
    })

    const res = await call<{ status: string; snapshot: { system?: { hostname?: string } } | null }>(
      'start',
      { sessionId: 'ssh-1' },
    )
    expect(res.status).toBe('running')
    expect(res.snapshot?.system?.hostname).toBe('t1000-local-host')
    expect(remoteExec).toHaveBeenCalled()
    expect(execMock).not.toHaveBeenCalled()
  })
})
