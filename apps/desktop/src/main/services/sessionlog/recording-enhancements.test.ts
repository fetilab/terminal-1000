// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

/**
 * 录制增强测试：保留清理、autoStart 自动开始、asciinema .cast 导出。
 *
 * 自动开始与清理都走真实的中立契约（publishSessionData）与文件系统，
 * 导出验证 header / 事件顺序 / 时间单调 / 6 位小数格式。
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { clearSessions, publishSessionData } from '../session-registry'
import { SessionLogService, _setSessionLogService, sessionlogHandlers } from './index'
import { MIN_INTERVAL_MS, purgeExpiredLogs, type RecordingTimer } from './recording'

/** 手动定时器：精确驱动"间隔到点" */
class ManualTimer implements RecordingTimer {
  private seq = 0
  private readonly callbacks = new Map<number, () => void>()

  setInterval(fn: () => void, _ms: number): unknown {
    const id = ++this.seq
    this.callbacks.set(id, fn)
    return id
  }

  clearInterval(handle: unknown): void {
    if (typeof handle === 'number') this.callbacks.delete(handle)
  }

  fire(): void {
    for (const fn of [...this.callbacks.values()]) fn()
  }
}

const settle = (ms = 40): Promise<void> => new Promise((r) => setTimeout(r, ms))

const ctx = {
  logger: { debug() {}, info() {}, warn() {}, error() {} },
  paths: {
    userData: '/tmp',
    dbFile: ':memory:',
    notesDir: '/tmp',
    sessionLogDir: '',
    watchDir: '/tmp',
    bgImagesDir: '/tmp',
    backupDir: '/tmp',
    logDir: '/tmp',
  },
  emit() {},
} as never

let dir = ''
const services: SessionLogService[] = []

function track(svc: SessionLogService): SessionLogService {
  services.push(svc)
  return svc
}

function makeService(over: {
  enabled?: boolean
  autoStart?: boolean
  retentionDays?: number
  autoCompress?: boolean
  timer?: ManualTimer
  now?: () => number
} = {}): { service: SessionLogService; timer: ManualTimer } {
  const timer = over.timer ?? new ManualTimer()
  const service = track(
    new SessionLogService(dir, {
      loadSettings: () => ({
        enabled: over.enabled ?? true,
        intervalMs: MIN_INTERVAL_MS,
        autoCompress: over.autoCompress ?? false,
        autoStart: over.autoStart ?? false,
        retentionDays: over.retentionDays ?? 0,
      }),
      timer,
      ...(over.now === undefined ? {} : { now: over.now }),
    }),
  )
  return { service, timer }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 't1000-enhance-'))
  ;(ctx as { paths: { sessionLogDir: string } }).paths.sessionLogDir = dir
})

afterEach(async () => {
  while (services.length > 0) {
    const svc = services.pop()!
    try {
      await svc.stopAndFinalize()
    } catch {
      /* 已清理 */
    }
  }
  _setSessionLogService(null)
  clearSessions()
  await settle(30)
  rmSync(dir, { recursive: true, force: true })
})

// ---------------------------------------------------------------------------
// 保留清理
// ---------------------------------------------------------------------------

describe('保留清理 purgeExpiredLogs', () => {
  const NOW = Date.UTC(2027, 0, 1, 0, 0, 0)
  const DAY = 86_400_000

  /** 造一份日志的一组文件（meta 里的 startedAt 决定是否过期） */
  function writeLogSet(logId: string, startedAt: number, suffixes?: string[]): void {
    const files = suffixes ?? ['.log', '.timing', '.rec', '.rec.gz', '.meta.json', '.cast']
    for (const suffix of files) {
      if (suffix === '.meta.json') {
        writeFileSync(
          join(dir, `${logId}.meta.json`),
          JSON.stringify({ logId, sessionId: 's', title: logId, startedAt: new Date(startedAt).toISOString(), bytes: 0 }),
        )
      } else {
        writeFileSync(join(dir, `${logId}${suffix}`), 'x')
      }
    }
  }

  it('★ 删除超过保留天数的整组文件，保留新的', () => {
    writeLogSet('old-log', NOW - 10 * DAY)
    writeLogSet('new-log', NOW - 1 * DAY)

    expect(purgeExpiredLogs(dir, 7, NOW)).toEqual({ removed: 1 })

    for (const suffix of ['.log', '.timing', '.rec', '.rec.gz', '.meta.json', '.cast']) {
      expect(existsSync(join(dir, `old-log${suffix}`))).toBe(false)
    }
    expect(existsSync(join(dir, 'new-log.log'))).toBe(true)
    expect(existsSync(join(dir, 'new-log.rec.gz'))).toBe(true)
  })

  it('retentionDays=0 不清理任何文件', () => {
    writeLogSet('old-log', NOW - 100 * DAY)
    expect(purgeExpiredLogs(dir, 0, NOW)).toEqual({ removed: 0 })
    expect(existsSync(join(dir, 'old-log.log'))).toBe(true)
  })

  it('meta 损坏时按 mtime 判定（旧 mtime 被清理）', () => {
    writeFileSync(join(dir, 'broken.meta.json'), '{ not json')
    writeFileSync(join(dir, 'broken.log'), 'data')
    const oldSeconds = (NOW - 30 * DAY) / 1000
    utimesSync(join(dir, 'broken.meta.json'), oldSeconds, oldSeconds)

    expect(purgeExpiredLogs(dir, 7, NOW)).toEqual({ removed: 1 })
    expect(existsSync(join(dir, 'broken.log'))).toBe(false)
    expect(existsSync(join(dir, 'broken.meta.json'))).toBe(false)
  })

  it('目录不存在时安全返回 0', () => {
    expect(purgeExpiredLogs(join(dir, 'no-such-dir'), 7, NOW)).toEqual({ removed: 0 })
  })

  it('service.start 前按 retentionDays 自动清理', async () => {
    writeLogSet('expired', NOW - 20 * DAY)
    const { service } = makeService({ retentionDays: 7, now: () => NOW })

    service.start('s-new', '新会话')
    await settle(20)

    expect(existsSync(join(dir, 'expired.meta.json'))).toBe(false)
    expect(existsSync(join(dir, 'expired.log'))).toBe(false)
    expect(service.active()).toHaveLength(1)
  })
})

// ---------------------------------------------------------------------------
// autoStart 自动开始
// ---------------------------------------------------------------------------

describe('autoStart 自动开始录制', () => {
  it('★ autoStart=true 时收到会话第一段输出自动开始，且首块不丢', async () => {
    const { service } = makeService({ autoStart: true, enabled: true })
    _setSessionLogService(service)

    publishSessionData('auto-1', 'hello ')
    expect(service.isRecording('auto-1')).toBe(true)
    expect(service.active().map((a) => a.sessionId)).toEqual(['auto-1'])

    publishSessionData('auto-1', 'world\n')
    await settle(20)
    const { recordings } = await service.stopAndFinalize()
    expect(recordings).toHaveLength(1)
    await settle(20)

    const logId = service.list()[0]!.logId
    expect(readFileSync(join(dir, `${logId}.log`), 'utf8')).toBe('hello world\n')
  })

  it('autoStart=false 时不会自动开始', async () => {
    const { service } = makeService({ autoStart: false, enabled: true })
    _setSessionLogService(service)

    publishSessionData('auto-2', 'some output')
    expect(service.isRecording('auto-2')).toBe(false)
    expect(service.active()).toHaveLength(0)
    await settle(10)
    expect(service.list()).toHaveLength(0)
  })

  it('会话已手动开始录制时不重复启动、不抛 CONFLICT', () => {
    const { service } = makeService({ autoStart: true, enabled: true })
    _setSessionLogService(service)

    service.start('auto-3', '手动开始')
    expect(() => publishSessionData('auto-3', 'data')).not.toThrow()
    expect(service.active()).toHaveLength(1)
  })

  it('停止录制后同一会话的后续输出不会再次触发自动开始（只认第一块）', async () => {
    const { service } = makeService({ autoStart: true, enabled: true })
    _setSessionLogService(service)

    publishSessionData('auto-4', 'first')
    expect(service.isRecording('auto-4')).toBe(true)
    await service.stopAndFinalize()
    publishSessionData('auto-4', 'second')
    expect(service.isRecording('auto-4')).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// exportCast
// ---------------------------------------------------------------------------

interface CastLine {
  header: Record<string, unknown>
  events: Array<[number, string, string]>
  rawLines: string[]
}

function parseCast(content: string): CastLine {
  const rawLines = content.trimEnd().split('\n')
  const header = JSON.parse(rawLines[0]!) as Record<string, unknown>
  const events = rawLines.slice(1).map((l) => JSON.parse(l) as [number, string, string])
  return { header, events, rawLines }
}

describe('导出 asciinema .cast', () => {
  it('★ 从 .rec 快照帧导出（推荐路径）：header + 事件 + 时间单调 6 位小数', async () => {
    let now = 1_700_000_000_000
    const timer = new ManualTimer()
    const { service } = makeService({ enabled: true, timer, now: () => now })
    _setSessionLogService(service)

    const { logId } = service.start('sess-cast', '导出测试', { cols: 120, rows: 40 })
    publishSessionData('sess-cast', 'hello ')
    now += 1000
    timer.fire()
    publishSessionData('sess-cast', 'world\n')
    now += 500
    await service.stopAndFinalize()
    await settle(20)

    const handler = sessionlogHandlers['exportCast']
    expect(typeof handler).toBe('function')
    const res = (await handler!({ logId }, ctx)) as {
      path: string
      bytes: number
      events: number
      durationMs: number
    }

    expect(res.path).toBe(join(dir, `${logId}.cast`))
    expect(existsSync(res.path)).toBe(true)
    expect(res.events).toBe(2)
    expect(res.durationMs).toBe(1500)
    expect(res.bytes).toBe(readFileSync(res.path).byteLength)

    const content = readFileSync(res.path, 'utf8')
    const { header, events, rawLines } = parseCast(content)
    expect(header).toMatchObject({ version: 2, width: 120, height: 40, title: '导出测试' })
    expect(typeof header['timestamp']).toBe('number')
    expect(header['timestamp']).toBe(Math.floor(1_700_000_000_000 / 1000))

    expect(events.map((e) => e[1])).toEqual(['o', 'o'])
    expect(events.map((e) => e[2])).toEqual(['hello ', 'world\n'])
    expect(events.map((e) => e[0])).toEqual([1, 1.5])
    expect(events[0]![0]).toBeLessThanOrEqual(events[1]![0])
    // 6 位小数文本格式
    expect(rawLines[1]).toContain('1.000000')
    expect(rawLines[2]).toContain('1.500000')
  })

  it('压缩快照 .rec.gz 也能导出', async () => {
    let now = 1_700_000_000_000
    const timer = new ManualTimer()
    const { service } = makeService({
      enabled: true,
      autoCompress: true,
      timer,
      now: () => now,
    })
    const { logId, recPath } = service.start('sess-gz', '压缩导出')
    publishSessionData('sess-gz', '压缩前内容')
    now += 1000
    timer.fire()
    await service.stopAndFinalize()
    await settle(20)
    expect(existsSync(recPath as string)).toBe(false)
    expect(existsSync(`${recPath}.gz`)).toBe(true)

    const res = await service.exportCast(logId)
    expect(res.events).toBe(1)
    const { events } = parseCast(readFileSync(res.path, 'utf8'))
    expect(events[0]![2]).toBe('压缩前内容')
    expect(events[0]![0]).toBe(1)
  })

  it('没有快照时用 .timing + .log 还原时间线', async () => {
    const { service } = makeService({ enabled: false })
    const { logId } = service.start('sess-log', '纯文本导出')
    publishSessionData('sess-log', 'abc')
    await settle(15)
    publishSessionData('sess-log', 'def')
    await settle(20)
    await service.stopAndFinalize()
    await settle(20)

    const res = await service.exportCast(logId)
    expect(res.events).toBe(2)
    const { header, events, rawLines } = parseCast(readFileSync(res.path, 'utf8'))
    expect(header).toMatchObject({ version: 2, width: 80, height: 24, title: '纯文本导出' })
    expect(events.map((e) => e[2])).toEqual(['abc', 'def'])
    expect(events[0]![0]).toBeLessThanOrEqual(events[1]![0])
    expect(rawLines[1]).toMatch(/^\[\d+\.\d{6}, "o", /)
    expect(rawLines[2]).toMatch(/^\[\d+\.\d{6}, "o", /)
  })

  it('空日志也能导出合法文件（header + 0 事件）', async () => {
    const { service } = makeService({ enabled: false })
    const { logId } = service.start('sess-empty', '空日志')
    await settle(20)
    await service.stopAndFinalize()
    await settle(20)

    const res = await service.exportCast(logId)
    expect(res.events).toBe(0)
    expect(res.durationMs).toBe(0)
    const { header, events } = parseCast(readFileSync(res.path, 'utf8'))
    expect(header['version']).toBe(2)
    expect(events).toEqual([])
  })

  it('不存在的 logId 抛 NOT_FOUND', async () => {
    const { service } = makeService()
    await expect(service.exportCast('no-such-log')).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(service.exportCast('../escape')).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })

  it('导出文件落在日志目录内，不与原始文件混在一起', async () => {
    const { service } = makeService({ enabled: false })
    const { logId } = service.start('sess-path', '路径')
    publishSessionData('sess-path', 'x')
    await settle(20)
    await service.stopAndFinalize()
    await settle(20)

    await service.exportCast(logId)
    const files = readdirSync(dir)
    expect(files.filter((f) => f === `${logId}.cast`)).toHaveLength(1)
  })
})
