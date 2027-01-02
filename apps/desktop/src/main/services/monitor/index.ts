// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

/**
 * monitor 域 IPC 接入。
 *
 * 动作清单见 packages/shared/src/ipc.ts 的 Actions.monitor。
 * - 采集器单例、惰性创建（启动路径不初始化网络子系统，利于冷启动）。
 * - 监控目标有两类：SSH 会话（session-registry 的 `getSession`，exec 走远端 shell）
 *   与本地 PTY 会话（可写注册表 `kind === 'pty'`，exec 用本机 child_process 跑）。
 *   两者都走中立契约解析，不 import ssh / pty 服务的内部实现。
 * - 事件经 ctx.emit 广播；日志用注入的 ctx.logger（本模块不直接 import logger，
 *   避免 import 链把 Electron 运行时拖进单测）。
 */

import { z } from 'zod'
import { exec as childExec } from 'node:child_process'
import { join } from 'node:path'
import { userInfo } from 'node:os'
import type { SFTPWrapper } from 'ssh2'
import {
  DEFAULT_MONITOR_ALERT_SETTINGS,
  Events,
  normalizeMonitorAlertSettings,
  type AgentProbeInfo,
  type MonitorHistoryResponse,
} from '@t1000/shared'
import { AppError } from '../../errors'
import type { IpcContext, IpcHandler } from '../../ipc/router'
import { getSettings } from '../settings'
import {
  getWritable,
  getSession,
  requireSession,
  subscribeSessionClosed,
  type ExecResult,
  type SshSessionHandle,
} from '../session-registry'
import { AgentPrefs, AgentService } from './agent'
import { AGENT_VERSION } from './agent-source'
import { MonitorCollector, systemClock, type CollectorTransport } from './collector'

let collector: MonitorCollector | null = null
let agentService: AgentService | null = null
let activeCtx: IpcContext | null = null
let closedSubscribed = false

/** 应用退出时清理所有定时器 */
export function shutdownMonitor(): void {
  collector?.dispose()
  collector = null
  agentService = null
}

/**
 * 把一段字节写到远端文件（SFTP）。
 *
 * 监控代理是 5MB 级的静态二进制，没法用 base64 + heredoc 过命令行（ARG_MAX 约 2MB），
 * 所以走 SFTP 写文件流。写完由远端 `chmod + mv` 原子激活 —— 中途断开也不会
 * 留下一个"看起来存在、其实是半个文件"的可执行文件。
 * 只在 SSH 会话上调用：本地 PTY 会话在 installAgent 入口就被拒绝，到不了这里。
 */
async function putRemoteFile(
  sessionId: string,
  remotePath: string,
  data: Buffer,
  mode: number,
): Promise<void> {
  const { client } = requireSessionOrThrow(sessionId)
  const sftp = await new Promise<SFTPWrapper>((resolve, reject) => {
    client.sftp((err, handle) => (err ? reject(err) : resolve(handle)))
  })
  try {
    await new Promise<void>((resolve, reject) => {
      const stream = sftp.createWriteStream(remotePath, { mode, autoClose: true })
      stream.on('close', () => resolve())
      stream.on('error', reject)
      stream.end(data)
    })
  } finally {
    sftp.end()
  }
}

function requireSessionOrThrow(sessionId: string): SshSessionHandle {
  try {
    return requireSession(sessionId)
  } catch (err) {
    throw AppError.notConnected(err instanceof Error ? err.message : String(err))
  }
}

// ── 监控目标解析（SSH / 本地 PTY）──────────────────────

/** 本地 exec 的兜底超时（collector 传进来的命令都带明确超时，这条只防漏） */
const LOCAL_EXEC_FALLBACK_TIMEOUT_MS = 10_000
/** 采集输出上限：进程列表大机器上可到几百 KB，8MB 足够宽裕 */
const LOCAL_EXEC_MAX_BUFFER_BYTES = 8 * 1024 * 1024

/**
 * 监控目标 = 一个"能跑命令"的会话。
 *
 * 这里刻意**不**给 session-registry 扩展本地会话契约：pty 域只需要被监控
 * "借走一条命令通道"，没有 SFTP/端口转发这类原生能力，单独造一个 Handle
 * 接口反而让两个域多一层耦合。判定依据：可写注册表里 `kind === 'pty'` 的条目
 * 就是本地 PTY（SSH 会话登记的是 kind 'ssh'，telnet 不具备 exec 能力，不支持监控）。
 */
type MonitorTarget =
  | { kind: 'ssh'; session: SshSessionHandle }
  | { kind: 'local-pty'; username: string }

/** 解析监控目标；不存在 / 不支持监控的会话统一报 NOT_CONNECTED */
function resolveMonitorTarget(sessionId: string): MonitorTarget {
  const session = getSession(sessionId)
  if (session) return { kind: 'ssh', session }
  if (getWritable(sessionId)?.kind === 'pty') {
    return { kind: 'local-pty', username: localUsername() }
  }
  throw AppError.notConnected(`会话不存在或已断开: ${sessionId}`)
}

/** 本机当前用户名（探测信息展示用）；userInfo 失败时退到环境变量 */
function localUsername(): string {
  try {
    return userInfo().username
  } catch {
    return process.env['USER'] ?? process.env['USERNAME'] ?? 'user'
  }
}

/** 会话展示名：优先连接名/终端标题，其次 SSH host（告警通知正文用） */
function sessionDisplayLabel(sessionId: string): string | undefined {
  const writable = getWritable(sessionId)
  if (writable?.title && writable.title.trim()) return writable.title.trim()
  const session = getSession(sessionId)
  return session?.host || undefined
}

/**
 * 弹系统通知（Electron 延迟 import）。
 * - 纯 Node 单测环境没有 Electron：动态 import 失败静默忽略；
 * - 系统不支持通知（部分 Linux 桌面没有通知守护）时 isSupported() 为 false。
 */
function showSystemNotification(title: string, body: string): void {
  void import('electron')
    .then(({ Notification }) => {
      if (typeof Notification === 'undefined' || !Notification.isSupported()) return
      new Notification({ title, body }).show()
    })
    .catch(() => {
      /* 非 Electron 运行时（单测）或通知不可用：静默降级，不影响采集 */
    })
}

/**
 * 在**本机**执行一条采集命令。
 *
 * 安全边界：command 一律来自 collector 的固定脚本/枚举（scripts.ts），
 * 不拼接用户输入，不存在注入面。`child_process.exec` 的平台差异恰好是我们要的：
 * Linux/macOS 走 /bin/sh（POSIX 脚本可用），Windows 走 cmd.exe
 * （scripts 的 PowerShell 命令可直接执行）。
 * 超时/非零退出也把已产出的 stdout/stderr 带回去 —— 解析器对噪声宽容，
 * 半截输出好过全空，与 SSH exec 的容错语义一致。
 */
function localExec(command: string, timeoutMs?: number): Promise<ExecResult> {
  return new Promise((resolve) => {
    childExec(
      command,
      {
        timeout: timeoutMs ?? LOCAL_EXEC_FALLBACK_TIMEOUT_MS,
        maxBuffer: LOCAL_EXEC_MAX_BUFFER_BYTES,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        // exec 的 error.code 可能是退出码（number）也可能是 'ENOENT' 等系统错误码（string）；
        // ExecResult 的契约是 number，取不到就 -1（与"无法获取退出码"的语义一致）
        const rawCode: unknown = error !== null ? (error as { code?: unknown }).code : undefined
        const code = typeof rawCode === 'number' ? rawCode : error ? -1 : 0
        resolve({
          stdout: typeof stdout === 'string' ? stdout : String(stdout ?? ''),
          stderr: typeof stderr === 'string' ? stderr : String(stderr ?? ''),
          code,
        })
      },
    )
  })
}

function getCollector(ctx: IpcContext): MonitorCollector {
  activeCtx = ctx
  if (collector) return collector

  const transport: CollectorTransport = {
    exec: (sessionId, command, timeoutMs) => {
      const target = resolveMonitorTarget(sessionId)
      if (target.kind === 'local-pty') return localExec(command, timeoutMs)
      return target.session.exec(command, timeoutMs === undefined ? undefined : { timeoutMs })
    },
    // 代理优先；AgentService 自己负责"没装就返回 null"，采集器据此回退脚本。
    // 本地 PTY 没有远端代理/SSH 隧道，恒走脚本模式（返回 null）。
    agentSample: (sessionId, modules, options) => {
      if (getSession(sessionId) === undefined) return Promise.resolve(null)
      return getAgentService(ctx).sample(sessionId, modules, options)
    },
  }

  collector = new MonitorCollector(
    transport,
    {
      onSnapshot: (sessionId, snapshot) => {
        activeCtx?.emit(Events.MONITOR_SNAPSHOT, { sessionId, snapshot })
      },
      onStatus: (sessionId, status, message) => {
        activeCtx?.emit(Events.MONITOR_STATUS, {
          sessionId,
          status,
          ...(message === undefined ? {} : { message }),
        })
      },
      onError: (sessionId, message) => {
        activeCtx?.emit(Events.MONITOR_ERROR, { sessionId, message })
      },
    },
    systemClock,
    {
      // settings 里的 monitor 是可选的（老文档可能没有）：undefined 时由 alerts 兜底默认值
      getAlertSettings: () => {
        try {
          return normalizeMonitorAlertSettings(getSettings().monitor)
        } catch {
          return { ...DEFAULT_MONITOR_ALERT_SETTINGS }
        }
      },
      notify: showSystemNotification,
      getSessionLabel: sessionDisplayLabel,
    },
  )

  // 会话断开 → 清掉采集状态与代理隧道（否则 Map 里会留下永远不用的通道）
  if (!closedSubscribed) {
    closedSubscribed = true
    subscribeSessionClosed((sessionId) => {
      collector?.forget(sessionId)
      agentService?.forget(sessionId)
    })
  }
  return collector
}

function getAgentService(ctx: IpcContext): AgentService {
  if (agentService) return agentService
  agentService = new AgentService(
    (sessionId, command, timeoutMs) =>
      requireSessionOrThrow(sessionId).exec(command, timeoutMs === undefined ? undefined : { timeoutMs }),
    new AgentPrefs(join(ctx.paths.userData, 'monitor-agents.json')),
    (sessionId, remotePath, data, mode) => putRemoteFile(sessionId, remotePath, data, mode),
  )
  return agentService
}

// ── 入参 schema（IPC 边界必须校验）────────────────────

const cardSchema = z.object({
  kind: z.enum(['system', 'cpu', 'memory', 'network', 'disk', 'process', 'gpu']),
  enabled: z.boolean(),
  order: z.number().int(),
  tier: z.enum(['fast', 'medium', 'slow']),
})

const startSchema = z.object({
  sessionId: z.string().min(1),
  cards: z.array(cardSchema).max(32).optional(),
  processLimit: z.number().int().min(1).max(200).optional(),
  failurePauseThreshold: z.number().int().min(1).max(100).optional(),
})

const sessionSchema = z.object({ sessionId: z.string().min(1) })

const snapshotSchema = z.object({
  sessionId: z.string().min(1),
  force: z.boolean().optional(),
})

const cardsQuerySchema = z.object({ sessionId: z.string().min(1).optional() })

const historyQuerySchema = z.object({
  sessionId: z.string().min(1),
  /** 只取最近 limit 条（不传 = 缓冲里全部，最多 360 条） */
  limit: z.number().int().min(1).max(1000).optional(),
})

const setCardsSchema = z.object({
  sessionId: z.string().min(1).optional(),
  cards: z.array(cardSchema).max(32),
})

const declineSchema = z.object({
  sessionId: z.string().min(1),
  forever: z.boolean().optional(),
})

export const monitorHandlers: Record<string, IpcHandler> = {
  /** 开始监控（幂等：重复 start 返回当前快照） */
  start: async (payload, ctx) => {
    const { sessionId, cards, processLimit, failurePauseThreshold } = startSchema.parse(payload)
    const target = getCollector(ctx)
    // 先探测一次会话存在性，给出 NOT_CONNECTED 而不是 INTERNAL
    resolveMonitorTarget(sessionId)

    const settings = {
      ...(cards === undefined ? {} : { cards }),
      ...(processLimit === undefined ? {} : { processLimit }),
      ...(failurePauseThreshold === undefined ? {} : { failurePauseThreshold }),
    }
    const snapshot = await target.start(sessionId, settings)
    return { sessionId, status: target.getStatus(sessionId), snapshot }
  },

  stop: (payload, ctx) => {
    const { sessionId } = sessionSchema.parse(payload)
    const target = getCollector(ctx)
    target.stop(sessionId)
    return { sessionId, status: target.getStatus(sessionId) }
  },

  /** 取当前快照：默认吃缓存（一个快档周期内），force 时强制重新采集 */
  getSnapshot: async (payload, ctx) => {
    const { sessionId, force } = snapshotSchema.parse(payload)
    const target = getCollector(ctx)

    if (force === true) {
      resolveMonitorTarget(sessionId)
      return target.snapshot(sessionId, { force: true })
    }
    const cached = target.peek(sessionId)
    if (cached) return cached
    if (target.getStatus(sessionId) === 'idle') return emptySnapshot(sessionId)
    return target.snapshot(sessionId)
  },

  listCards: (payload, ctx) => {
    const { sessionId } = cardsQuerySchema.parse(payload ?? {})
    return getCollector(ctx).getSettings(sessionId)
  },

  setCards: (payload, ctx) => {
    const { sessionId, cards } = setCardsSchema.parse(payload)
    return getCollector(ctx).setCards(cards, sessionId)
  },

  /**
   * 最近一段时间的指标历史（旧 → 新），供渲染层画曲线。
   * 未启动/未知会话返回空数组（面板打开早于 start 完成时不应报错）。
   */
  getHistory: (payload) => {
    const { sessionId, limit } = historyQuerySchema.parse(payload ?? {})
    if (!collector) return { samples: [] } satisfies MonitorHistoryResponse
    return { samples: collector.getHistory(sessionId, limit) } satisfies MonitorHistoryResponse
  },

  /** 手动刷新：清失败计数，已暂停则恢复调度 */
  refresh: async (payload, ctx) => {
    const { sessionId } = sessionSchema.parse(payload)
    resolveMonitorTarget(sessionId)
    return getCollector(ctx).refresh(sessionId)
  },

  /**
   * 探测远端监控代理。
   *
   * UI 在连接成功后调用：`installed=false && decision='ask'` 就弹窗问用户装不装。
   * 只探测，不安装 —— 装软件这种事必须用户点头。
   */
  probeAgent: async (payload, ctx) => {
    const { sessionId } = sessionSchema.parse(payload)
    const target = resolveMonitorTarget(sessionId)
    if (target.kind === 'local-pty') {
      // 本机不走监控代理：没有安装概念，脚本模式直接可用。
      // decision:'never' + arch:null 让渲染层的安装询问分支永远不会命中，不弹窗。
      return {
        sessionId,
        host: 'localhost',
        port: null,
        username: target.username,
        machine: null,
        arch: null,
        home: null,
        installed: false,
        version: null,
        state: null,
        decision: 'never',
        needsUpgrade: false,
        agentVersion: AGENT_VERSION,
      } satisfies AgentProbeInfo
    }
    const session = target.session
    const probe = await getAgentService(ctx).probe(sessionId)
    return {
      ...probe,
      /**
       * sessionId 必须回传：渲染层拿到的是这一份，弹窗里的「安装 / 暂不 / 不再询问」
       * 都要靠它去调后续 IPC。少这个字段，点安装就是 `sessionId: Required`。
       */
      sessionId,
      host: session.host,
      port: session.port ?? null,
      username: session.username,
      /** 代理版本落后时也算"需要升级"，UI 文案不同 */
      needsUpgrade: probe.installed && probe.version !== null && probe.version !== AGENT_VERSION,
      agentVersion: AGENT_VERSION,
    } satisfies AgentProbeInfo
  },

  /** 安装并启动代理（用户点了"安装并启用"） */
  installAgent: async (payload, ctx) => {
    const { sessionId } = sessionSchema.parse(payload)
    const target = resolveMonitorTarget(sessionId)
    if (target.kind === 'local-pty') {
      throw AppError.unsupported('本机终端不支持监控代理：代理只用于远端服务器，本机采集走内置脚本')
    }
    const result = await getAgentService(ctx).install(sessionId)
    return { ...result, tunnel: 'ssh-direct-tcpip' as const }
  },

  /** 停止代理（保留文件，下次连接会自动再启动） */
  stopAgent: async (payload, ctx) => {
    const { sessionId } = sessionSchema.parse(payload)
    if (resolveMonitorTarget(sessionId).kind === 'local-pty') {
      throw AppError.unsupported('本机终端没有监控代理可停止')
    }
    await getAgentService(ctx).stop(sessionId, false)
    return { stopped: true }
  },

  /** 卸载代理（删文件 + 停止 + 记住"不再安装"） */
  uninstallAgent: async (payload, ctx) => {
    const { sessionId } = sessionSchema.parse(payload)
    if (resolveMonitorTarget(sessionId).kind === 'local-pty') {
      throw AppError.unsupported('本机终端没有监控代理可卸载')
    }
    await getAgentService(ctx).stop(sessionId, true)
    return { uninstalled: true }
  },

  /** 用户拒绝安装：forever=true 对应"不再询问这台服务器" */
  declineAgent: (payload, ctx) => {
    const { sessionId, forever } = declineSchema.parse(payload)
    getAgentService(ctx).decline(sessionId, forever === true)
    return { declined: true, forever }
  },
}

function emptySnapshot(sessionId: string): {
  sessionId: string
  at: string
  warnings: string[]
} {
  return {
    sessionId,
    at: new Date().toISOString(),
    warnings: ['该会话尚未开始监控'],
  }
}
