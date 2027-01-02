// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

/**
 * TLS **互通**端到端测试：客户端（TS）↔ 仓库内真实 TLS 服务端（零依赖 JS）。
 *
 * 起真实 `startTlsServer`、走真实 TLS 握手与 HTTP 路由，覆盖：
 * - 探测指纹与服务端 identity 一致（指纹算法两侧一致）
 * - 未钉扎拒绝（UNTRUSTED_SERVER 带 fingerprint）
 * - 钉扎后 login / push / pull 往返
 * - 无令牌 401
 * - 证书不符拒绝（SERVER_IDENTITY_CHANGED 带 expected/actual，且请求数据不发出）
 * - 明文 HTTP 打到 TLS 端口立即失败、不挂死
 */

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connect } from 'node:net'
import type { Connection, SshConnection } from '@t1000/shared'
import { StoreService, setStoreService } from '../store'
import { resetSettingsCache, updateSettings } from '../settings'
import { _resetSyncStateForTests, syncHandlers } from './index'
import {
  ServerIdentityChangedError,
  fingerprintOfCert,
  probeServer,
  tlsRequest,
} from './tls'

// ── 启动真实服务端 ────────────────────────────────────

const serverDataDir = mkdtempSync(join(tmpdir(), 't1000-tls-e2e-data-'))
process.env.T1000_DATA_DIR = serverDataDir
// 本文件会新建账号并触发限流计数；限流本身由 server/test/ratelimit.test.js 验证。
process.env.T1000_RATE_MAX_ATTEMPTS = '100000'
process.env.T1000_LOCK_THRESHOLD = '100000'

interface ServerDispatchArg {
  method: string
  path: string
  body?: unknown
  req?: { headers?: Record<string, string> }
  res?: unknown
}

interface RawServer {
  close: (cb?: () => void) => void
  address: () => { port: number } | string | null
}

// 动态 import：必须在设置 T1000_DATA_DIR 之后。
const { startTlsServer } = (await import('../../../../../../server/src/tls/listener.js')) as {
  startTlsServer: (opts: {
    dispatch: (arg: ServerDispatchArg) => Promise<unknown>
    log: (message: string) => void
    dataDir?: string
    host?: string
    port?: number
  }) => Promise<{
    server: RawServer
    identity: { fingerprint: string; cert: string }
  }>
}
const { dispatch } = (await import('../../../../../../server/src/index.js')) as unknown as {
  dispatch: (arg: ServerDispatchArg) => Promise<unknown>
}

interface RunningTls {
  server: RawServer
  port: number
  fingerprint: string
  cert: string
  identityDir: string
}

const running: RunningTls[] = []

async function startTls(
  dispatchImpl: (arg: ServerDispatchArg) => Promise<unknown> = dispatch,
): Promise<RunningTls> {
  const identityDir = mkdtempSync(join(tmpdir(), 't1000-tls-e2e-id-'))
  const { server, identity } = await startTlsServer({
    dataDir: identityDir,
    host: '127.0.0.1',
    port: 0,
    log: () => {},
    dispatch: dispatchImpl,
  })
  const addr = server.address()
  const port = typeof addr === 'object' && addr ? addr.port : 0
  const entry: RunningTls = {
    server,
    port,
    fingerprint: identity.fingerprint,
    cert: identity.cert,
    identityDir,
  }
  running.push(entry)
  return entry
}

async function closeServer(r: RunningTls): Promise<void> {
  await new Promise<void>((resolve) => r.server.close(() => resolve()))
  rmSync(r.identityDir, { recursive: true, force: true })
}

// ── 客户端测试桩 ──────────────────────────────────────

const ctx = {
  logger: { debug() {}, info() {}, warn() {}, error() {} },
  paths: {
    userData: '/tmp',
    dbFile: ':memory:',
    notesDir: '/tmp',
    sessionLogDir: '/tmp',
    watchDir: '/tmp',
    bgImagesDir: '/tmp',
    backupDir: '/tmp',
    logDir: '/tmp',
  },
  emit() {},
} as never

const call = <T = unknown>(action: string, payload?: unknown): Promise<T> => {
  const handler = syncHandlers[action]
  if (!handler) throw new Error(`未实现: ${action}`)
  return Promise.resolve(handler(payload, ctx) as T)
}

const MASTER_PASSWORD = 'master-password-1'
const USER_PASSWORD = 'passw0rd-strong'
const SYNC_PASSPHRASE = 'sync-passphrase-1'

function makeUnlockedStore(): StoreService {
  const store = new StoreService(':memory:')
  store.unlock(MASTER_PASSWORD)
  return store
}

function useClient(store = makeUnlockedStore()): void {
  setStoreService(store)
  _resetSyncStateForTests()
  resetSettingsCache()
}

function configure(endpoint: string): void {
  updateSettings({
    sync: { endpoint, enabled: true, token: '', transport: 'tls', pin: null },
  })
}

function hostOf(conn: Connection): string {
  if (conn.kind === 'tunnel') return conn.localHost
  if (conn.kind === 'serial') return conn.path
  return conn.host
}

function sampleConnection(id: string, host: string): SshConnection {
  const now = new Date().toISOString()
  return {
    kind: 'ssh',
    id,
    name: `host-${id}`,
    host,
    port: 22,
    username: 'tester',
    authType: 'password',
    password: 'secret-password',
    createdAt: now,
    updatedAt: now,
  }
}

let userSeq = 0
function uniqueUser(prefix: string): string {
  userSeq += 1
  return `${prefix}-${userSeq}`
}

function detailOf(err: unknown): Record<string, unknown> | undefined {
  const detail = (err as { detail?: unknown } | undefined)?.detail
  return typeof detail === 'object' && detail !== null
    ? (detail as Record<string, unknown>)
    : undefined
}

describe('TLS 客户端 ↔ 真实 TLS 服务端（互通）', () => {
  afterAll(() => {
    rmSync(serverDataDir, { recursive: true, force: true })
  })

  afterEach(async () => {
    setStoreService(null)
    resetSettingsCache()
    _resetSyncStateForTests()
    for (const r of running.splice(0)) await closeServer(r)
  })

  it('★ 探测指纹与服务端自报一致（两侧指纹算法一致）', async () => {
    const srv = await startTls()
    const probed = await probeServer('127.0.0.1', srv.port)
    expect(probed.fingerprint).toMatch(/^[0-9a-f]{32}$/)
    expect(probed.fingerprint).toBe(srv.fingerprint)
    expect(fingerprintOfCert(probed.cert)).toBe(srv.fingerprint)
    expect(fingerprintOfCert(srv.cert)).toBe(srv.fingerprint)
    expect(probed.cert).toMatch(/-----BEGIN CERTIFICATE-----/)
  }, 20_000)

  it('★ 端点接受 tls://、https:// 与指向 TLS 端口的 http://，且必须显式端口', async () => {
    const srv = await startTls()
    useClient()
    for (const scheme of ['tls', 'https', 'http']) {
      configure(`${scheme}://127.0.0.1:${srv.port}`)
      const probed = await call<{ fingerprint: string; cert: string }>('inspectServer', {})
      expect(probed.fingerprint).toBe(srv.fingerprint)
      expect(fingerprintOfCert(probed.cert)).toBe(srv.fingerprint)
    }
    configure('tls://127.0.0.1')
    await expect(call('inspectServer', {})).rejects.toThrow(/显式端口/)
  }, 20_000)

  it('★ 未钉扎拒绝：UNTRUSTED_SERVER 带 fingerprint，不发送请求数据', async () => {
    let dispatchCalls = 0
    const srv = await startTls(async (arg) => {
      dispatchCalls += 1
      return dispatch(arg)
    })
    useClient()
    const endpoint = `tls://127.0.0.1:${srv.port}`
    configure(endpoint)
    const err = await call('login', {
      endpoint,
      username: uniqueUser('unpinned'),
      password: USER_PASSWORD,
      passphrase: SYNC_PASSPHRASE,
      register: true,
    }).catch((e: unknown) => e)

    expect((err as { code?: string }).code).toBe('UNAUTHORIZED')
    const detail = detailOf(err)
    expect(detail?.['code']).toBe('UNTRUSTED_SERVER')
    expect(detail?.['fingerprint']).toBe(srv.fingerprint)
    expect(dispatchCalls).toBe(0)
  }, 20_000)

  it('★ 钉扎后 login → push → pull 往返（零知识密文跨设备可读）', async () => {
    const srv = await startTls()
    const endpoint = `tls://127.0.0.1:${srv.port}`

    // 机器 A：探测 → 信任 → 注册登录 → 推送
    const machineA = makeUnlockedStore()
    useClient(machineA)
    configure(endpoint)
    machineA.saveConnection(sampleConnection('tls-a1', '10.20.30.40'))

    const probed = await call<{ fingerprint: string; cert: string }>('inspectServer', {})
    expect(probed.fingerprint).toBe(srv.fingerprint)
    const pinned = await call<{ pinned: boolean; fingerprint: string }>('trustServer', {
      fingerprint: probed.fingerprint,
      cert: probed.cert,
    })
    expect(pinned.pinned).toBe(true)
    const st = await call<{ transport: string; pinned: boolean; pinnedFingerprint: string }>(
      'status',
      {},
    )
    expect(st.transport).toBe('tls')
    expect(st.pinned).toBe(true)
    expect(st.pinnedFingerprint).toBe(srv.fingerprint)

    const user = uniqueUser('tls-roundtrip')
    await call('login', {
      endpoint,
      username: user,
      password: USER_PASSWORD,
      passphrase: SYNC_PASSPHRASE,
      register: true,
    })
    const pushed = await call<{ version: number; bytes: number }>('push', {})
    expect(pushed.version).toBe(1)
    expect(pushed.bytes).toBeGreaterThan(0)

    // 机器 B：独立库/独立设置，需自行钉扎同一证书指纹（TOFU）并用同一同步口令解密
    const machineB = makeUnlockedStore()
    useClient(machineB)
    configure(endpoint)
    await call('trustServer', { fingerprint: probed.fingerprint, cert: probed.cert })
    await call('login', {
      endpoint,
      username: user,
      password: USER_PASSWORD,
      passphrase: SYNC_PASSPHRASE,
    })
    const pulled = await call<{ version: number }>('pull', { mode: 'replace' })
    expect(pulled.version).toBe(1)
    expect(machineB.listConnections().map(hostOf)).toContain('10.20.30.40')
  }, 30_000)

  it('★ 无令牌请求经 TLS 仍返回 401（加密不替代鉴权）', async () => {
    const srv = await startTls()
    const probed = await probeServer('127.0.0.1', srv.port)
    const pin = { fingerprint: probed.fingerprint, cert: probed.cert }
    const res = await tlsRequest('127.0.0.1', srv.port, '/api/v1/blobs', { method: 'GET' }, pin)
    expect(res.status).toBe(401)
  }, 20_000)

  it('★ 证书不符拒绝：SERVER_IDENTITY_CHANGED 带 expected/actual，且不发送请求数据', async () => {
    const serverA = await startTls()
    let bDispatchCalls = 0
    const serverB = await startTls(async (arg) => {
      bDispatchCalls += 1
      return dispatch(arg)
    })
    expect(serverB.fingerprint).not.toBe(serverA.fingerprint)

    useClient()
    const endpointA = `tls://127.0.0.1:${serverA.port}`
    configure(endpointA)
    await call('trustServer', { fingerprint: serverA.fingerprint, cert: serverA.cert })

    const endpointB = `tls://127.0.0.1:${serverB.port}`
    const err = await call('login', {
      endpoint: endpointB,
      username: uniqueUser('changed'),
      password: USER_PASSWORD,
      passphrase: SYNC_PASSPHRASE,
      register: true,
    }).catch((e: unknown) => e)

    expect((err as { code?: string }).code).toBe('FORBIDDEN')
    const detail = detailOf(err)
    expect(detail?.['code']).toBe('SERVER_IDENTITY_CHANGED')
    expect(detail?.['expected']).toBe(serverA.fingerprint)
    expect(detail?.['actual']).toBe(serverB.fingerprint)
    expect(bDispatchCalls).toBe(0)

    // 直接走 tlsRequest 也必须抛结构化错误
    await expect(
      tlsRequest('127.0.0.1', serverB.port, '/api/v1/health', { method: 'GET' }, {
        fingerprint: serverA.fingerprint,
        cert: serverA.cert,
      }),
    ).rejects.toBeInstanceOf(ServerIdentityChangedError)
  }, 30_000)

  it('★ 明文 HTTP 打到 TLS 端口：立即失败、不挂死', async () => {
    const srv = await startTls()
    const t0 = Date.now()
    await new Promise<void>((resolve) => {
      let timer: NodeJS.Timeout | undefined
      let done = false
      const finish = (): void => {
        if (done) return
        done = true
        if (timer) clearTimeout(timer)
        socket.destroy()
        resolve()
      }
      const socket = connect(srv.port, '127.0.0.1', () => {
        socket.write('GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n')
      })
      socket.on('close', finish)
      socket.on('error', finish)
      timer = setTimeout(finish, 4000)
    })
    expect(Date.now() - t0).toBeLessThan(2500)

    // 服务端必须仍然活着
    const probed = await probeServer('127.0.0.1', srv.port)
    expect(probed.fingerprint).toBe(srv.fingerprint)
  }, 20_000)
})
