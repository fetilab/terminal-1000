// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

/**
 * TLS 通道测试（node:test）。
 *
 * 覆盖：
 * - 证书生成/权限/CN/SAN/指纹与 CLI（不自动生成、不打印私钥）
 * - 真实 startTlsServer + node:https 客户端完成 health/register/login/blob 往返
 * - TLS 端口不采信 X-Forwarded-For（即使 T1000_TRUST_PROXY=1）
 * - 单 IP 并发上限与握手超时（accept 级计数 + 审计日志）
 * - 环境变量 T1000_TLS_* 与旧 T1000_TSC1_* 兼容
 */

import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash, X509Certificate } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, statSync, chmodSync } from 'node:fs'
import { request as httpsRequest } from 'node:https'
import { connect as netConnect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

// 必须在 import 业务模块之前指定（模块在调用时/加载时读取这些环境变量）
const testDataDir = mkdtempSync(join(tmpdir(), 't1000-tls-test-'))
process.env.T1000_DATA_DIR = testDataDir
process.env.T1000_MAX_BODY_BYTES = String(64 * 1024 * 1024)
// 本文件要验证 TLS 端口不采信 XFF；HTTP 原有行为由 server.test.js 单独覆盖
process.env.T1000_TRUST_PROXY = '1'
// 便于用较少请求触发限流；锁定阈值调到极大，避免锁死干扰判定
process.env.T1000_RATE_MAX_ATTEMPTS = '3'
process.env.T1000_LOCK_THRESHOLD = '100000'

const identityModule = await import('../src/tls/identity.js')
const {
  loadOrCreateIdentity,
  fingerprintOfCert,
  formatFingerprint,
  tlsIdentityDir,
  certPath,
  keyPath,
} = identityModule
const listenerModule = await import('../src/tls/listener.js')
const {
  startTlsServer,
  createTlsServer,
  tlsEnabled,
  tlsHost,
  tlsPort,
  tlsMaxConnPerIp,
  tlsHandshakeTimeoutMs,
} = listenerModule
const { dispatch } = await import('../src/index.js')
const { createServer: createHttpServer } = await import('../src/index.js')
const { _resetForTests } = await import('../src/ratelimit.js')

const IDENTITY_CLI = fileURLToPath(new URL('../src/tls/identity.js', import.meta.url))

let tlsServer
let identity
const logEvents = []

function log(msg) {
  logEvents.push(String(msg))
}

/** 简易 https 请求助手（真实标准 TLS，校验 CA 并自定义 pin 比较） */
function tlsRequest(port, method, path, { token, body, headers: extraHeaders = {}, caPem } = {}) {
  const pinPem = caPem ?? identity.cert
  const expectedFull = createHash('sha256').update(new X509Certificate(pinPem).raw).digest('hex')

  return new Promise((resolve, reject) => {
    const headers = { ...extraHeaders }
    if (token) headers.authorization = `Bearer ${token}`
    let payload
    if (body !== undefined) {
      payload = Buffer.from(JSON.stringify(body), 'utf8')
      headers['content-type'] = 'application/json'
      headers['content-length'] = String(payload.length)
    }

    let peerCert
    const req = httpsRequest(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        headers,
        ca: [pinPem],
        rejectUnauthorized: true,
        agent: false,
        checkServerIdentity: (_hostname, cert) => {
          peerCert = cert
          const actual = createHash('sha256').update(cert.raw).digest('hex')
          if (actual !== expectedFull) return new Error('证书 SHA-256 与 pin 不一致')
          return undefined
        },
      },
      (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          let json
          try {
            json = text ? JSON.parse(text) : undefined
          } catch {
            json = undefined
          }
          resolve({ status: res.statusCode, body: json, raw: text, headers: res.headers, peerCert })
        })
      },
    )
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

/** 原始 TCP 连接（用于并发/握手超时测试） */
function connectTcp(port) {
  return new Promise((resolve, reject) => {
    const socket = netConnect({ host: '127.0.0.1', port })
    const onError = (err) => {
      socket.destroy()
      reject(err)
    }
    socket.once('connect', () => {
      socket.removeListener('error', onError)
      socket.on('error', () => {})
      resolve(socket)
    })
    socket.once('error', onError)
  })
}

/** 连上后等待被服务端断开（超限/超时） */
function connectExpectClose(port, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const socket = netConnect({ host: '127.0.0.1', port })
    let done = false
    const finish = (why) => {
      if (done) return
      done = true
      clearTimeout(timer)
      socket.destroy()
      resolve(why)
    }
    socket.on('error', () => finish('error'))
    socket.once('close', () => finish('close'))
    const timer = setTimeout(() => {
      if (done) return
      done = true
      socket.destroy()
      reject(new Error('连接未被服务端断开（超时）'))
    }, timeoutMs)
  })
}

async function waitFor(predicate, timeoutMs = 2000) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return
    await new Promise((r) => setTimeout(r, 10))
  }
  throw new Error('waitFor 超时')
}

async function closeServer(server) {
  server.closeAllConnections?.()
  await new Promise((resolve) => server.close(resolve))
}

before(async () => {
  const started = await startTlsServer({
    dispatch,
    log,
    dataDir: testDataDir,
    host: '127.0.0.1',
    port: 0,
  })
  tlsServer = started.server
  identity = started.identity
})

after(async () => {
  if (tlsServer) await closeServer(tlsServer)
  rmSync(testDataDir, { recursive: true, force: true })
})

describe('TLS 身份与证书', () => {
  it('首次生成 cert.pem/key.pem：权限、CN、SAN、有效期、指纹正确', () => {
    const dir = mkdtempSync(join(tmpdir(), 't1000-tls-id-'))
    try {
      const id = loadOrCreateIdentity(dir)
      assert.equal(id.created, true)
      assert.equal(id.warning, undefined, `正常权限下不应有警告: ${id.warning}`)

      const tlsDir = tlsIdentityDir(dir)
      assert.equal(id.path, certPath(dir))
      assert.equal(id.certPath, certPath(dir))
      assert.equal(id.keyPath, keyPath(dir))
      assert.equal(id.dir, tlsDir)

      assert.equal(statSync(tlsDir).mode & 0o777, 0o700)
      assert.equal(statSync(certPath(dir)).mode & 0o777, 0o644)
      assert.equal(statSync(keyPath(dir)).mode & 0o777, 0o600)

      const x509 = new X509Certificate(id.cert)
      assert.match(x509.subject, /CN=terminal-1000-sync/)
      assert.match(x509.subjectAltName ?? '', /DNS:localhost/)
      assert.match(x509.subjectAltName ?? '', /IP Address:127\.0\.0\.1/)
      assert.match(x509.subjectAltName ?? '', /IP Address:(0:0:0:0:0:0:0:1|::1)/)

      const days = (Date.parse(x509.validTo) - Date.parse(x509.validFrom)) / 86_400_000
      assert.ok(days > 3648 && days < 3652, `有效期应约 3650 天，实际 ${days}`)

      const expected = createHash('sha256').update(x509.raw).digest('hex').slice(0, 32)
      assert.equal(id.fingerprint, expected)
      assert.match(id.fingerprint, /^[0-9a-f]{32}$/)
      assert.equal(fingerprintOfCert(id.cert), id.fingerprint)
      assert.equal(formatFingerprint(id.fingerprint).split(' ').length, 8)
      assert.equal(formatFingerprint(id.fingerprint).replace(/ /g, ''), id.fingerprint)

      // 再次载入：不重新生成，指纹/内容一致
      const again = loadOrCreateIdentity(dir)
      assert.equal(again.created, false)
      assert.equal(again.fingerprint, id.fingerprint)
      assert.equal(again.cert, id.cert)
      assert.equal(again.key, id.key)

      // 私钥权限被放宽时给出 warning（不阻断）
      chmodSync(keyPath(dir), 0o644)
      const warned = loadOrCreateIdentity(dir)
      assert.ok(warned.warning && /600/.test(warned.warning), `应提示收紧到 600: ${warned.warning}`)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('CLI --fingerprint：只打印指纹、不自动生成、绝不打印私钥', () => {
    const emptyDir = mkdtempSync(join(tmpdir(), 't1000-tls-cli-empty-'))
    const dir = mkdtempSync(join(tmpdir(), 't1000-tls-cli-'))
    try {
      const missing = spawnSync(process.execPath, [IDENTITY_CLI, '--fingerprint'], {
        env: { ...process.env, T1000_DATA_DIR: emptyDir },
        encoding: 'utf8',
      })
      assert.equal(missing.status, 1)
      assert.match(missing.stderr, /未找到 TLS 证书/)
      // 不自动生成
      assert.equal(certPath(emptyDir).length > 0, true)
      assert.throws(() => statSync(certPath(emptyDir)))
      assert.throws(() => statSync(keyPath(emptyDir)))

      const id = loadOrCreateIdentity(dir)
      const ok = spawnSync(process.execPath, [IDENTITY_CLI, '--fingerprint'], {
        env: { ...process.env, T1000_DATA_DIR: dir },
        encoding: 'utf8',
      })
      assert.equal(ok.status, 0, ok.stderr)
      assert.equal(ok.stdout.trim(), formatFingerprint(id.fingerprint))
      assert.equal(ok.stdout.trim().replace(/ /g, ''), id.fingerprint)
      assert.doesNotMatch(ok.stdout + ok.stderr, /PRIVATE KEY/)

      // CLI 只读：私钥仍存在且未被改写内容
      assert.equal(readFileSync(keyPath(dir), 'utf8'), id.key)
    } finally {
      rmSync(emptyDir, { recursive: true, force: true })
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('环境变量：T1000_TLS_* 与旧 T1000_TSC1_* 兼容，新名优先', () => {
    const keys = [
      'T1000_TLS_ENABLE',
      'T1000_TSC1_ENABLE',
      'T1000_TLS_PORT',
      'T1000_TSC1_PORT',
      'T1000_TLS_HOST',
      'T1000_TSC1_HOST',
      'T1000_TLS_MAX_CONN_PER_IP',
      'T1000_TSC1_MAX_CONN_PER_IP',
      'T1000_TLS_HANDSHAKE_TIMEOUT_MS',
      'T1000_TSC1_HANDSHAKE_TIMEOUT_MS',
    ]
    const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]))
    try {
      for (const k of keys) delete process.env[k]
      assert.equal(tlsEnabled(), false)
      assert.equal(tlsPort(), 8788)
      assert.equal(tlsHost(), '127.0.0.1')
      assert.equal(tlsMaxConnPerIp(), 8)
      assert.equal(tlsHandshakeTimeoutMs(), 10000)

      process.env.T1000_TLS_ENABLE = '1'
      process.env.T1000_TLS_PORT = '9001'
      process.env.T1000_TLS_HOST = '::1'
      process.env.T1000_TLS_MAX_CONN_PER_IP = '3'
      process.env.T1000_TLS_HANDSHAKE_TIMEOUT_MS = '1234'
      assert.equal(tlsEnabled(), true)
      assert.equal(tlsPort(), 9001)
      assert.equal(tlsHost(), '::1')
      assert.equal(tlsMaxConnPerIp(), 3)
      assert.equal(tlsHandshakeTimeoutMs(), 1234)

      // 旧名回退
      for (const k of keys.filter((k) => k.startsWith('T1000_TLS_'))) delete process.env[k]
      process.env.T1000_TSC1_ENABLE = '1'
      process.env.T1000_TSC1_PORT = '9002'
      process.env.T1000_TSC1_HOST = '0.0.0.0'
      process.env.T1000_TSC1_MAX_CONN_PER_IP = '5'
      process.env.T1000_TSC1_HANDSHAKE_TIMEOUT_MS = '4321'
      assert.equal(tlsEnabled(), true)
      assert.equal(tlsPort(), 9002)
      assert.equal(tlsHost(), '0.0.0.0')
      assert.equal(tlsMaxConnPerIp(), 5)
      assert.equal(tlsHandshakeTimeoutMs(), 4321)

      // 新名优先（显式 0 关闭也不被旧名覆盖）
      process.env.T1000_TLS_ENABLE = '0'
      process.env.T1000_TLS_PORT = '9003'
      assert.equal(tlsEnabled(), false)
      assert.equal(tlsPort(), 9003)

      process.env.T1000_TLS_PORT = 'not-a-port'
      assert.throws(() => tlsPort(), /不合法/)
    } finally {
      for (const k of keys) {
        if (saved[k] === undefined) delete process.env[k]
        else process.env[k] = saved[k]
      }
    }
  })
})

describe('TLS 端到端', () => {
  it('health 经 TLS 返回服务信息，对端证书指纹与 identity 一致', async () => {
    const r = await tlsRequest(tlsServer.address().port, 'GET', '/api/v1/health')
    assert.equal(r.status, 200, r.raw)
    assert.equal(r.body.ok, true)
    assert.equal(r.body.service, 'terminal-1000-sync')
    assert.equal(r.headers['cache-control'], 'no-store')
    assert.equal(r.headers['x-content-type-options'], 'nosniff')

    assert.ok(r.peerCert && r.peerCert.raw, '应拿到对端证书')
    const actual = createHash('sha256').update(r.peerCert.raw).digest('hex').slice(0, 32)
    assert.equal(actual, identity.fingerprint)
    assert.equal(fingerprintOfCert(r.peerCert.raw), identity.fingerprint)
  })

  it('经 TLS 完成 register / login / blob 写入-读取-列表-删除往返', async () => {
    _resetForTests()
    const port = tlsServer.address().port

    const reg = await tlsRequest(port, 'POST', '/api/v1/register', {
      body: { username: 'tls-alice', password: 'passw0rd-strong' },
    })
    assert.equal(reg.status, 200, reg.raw)
    assert.ok(reg.body.token)
    assert.equal(reg.body.username, 'tls-alice')

    const login = await tlsRequest(port, 'POST', '/api/v1/login', {
      body: { username: 'tls-alice', password: 'passw0rd-strong' },
    })
    assert.equal(login.status, 200, login.raw)
    const token = login.body.token
    assert.ok(token)

    const ciphertext = 'v1:c2FsdA==:aXY=:dGFn:Y2lwaGVy'
    const put = await tlsRequest(port, 'PUT', '/api/v1/blobs/connections', {
      token,
      body: { ciphertext },
    })
    assert.equal(put.status, 200, put.raw)
    assert.equal(put.body.version, 1)

    const get = await tlsRequest(port, 'GET', '/api/v1/blobs/connections', { token })
    assert.equal(get.status, 200, get.raw)
    assert.equal(get.body.ciphertext, ciphertext)

    const list = await tlsRequest(port, 'GET', '/api/v1/blobs', { token })
    assert.equal(list.status, 200, list.raw)
    assert.equal(list.body.blobs.length, 1)
    assert.equal(list.body.blobs[0].name, 'connections')

    const del = await tlsRequest(port, 'DELETE', '/api/v1/blobs/connections', { token })
    assert.equal(del.status, 200, del.raw)
    assert.equal(del.body.deleted, true)

    const unauth = await tlsRequest(port, 'GET', '/api/v1/blobs')
    assert.equal(unauth.status, 401)
    assert.equal(unauth.body.error.code, 'UNAUTHORIZED')
  })

  it('★ TLS 端口不采信伪造的 X-Forwarded-For（TRUST_PROXY=1 下仍按 socket IP 限流）', async () => {
    assert.equal(process.env.T1000_TRUST_PROXY, '1')
    _resetForTests()
    const port = tlsServer.address().port

    // 每次伪造不同来源；若被采信，三次都会落在不同 IP 桶里，第四次不会被限流。
    for (let i = 1; i <= 3; i++) {
      const r = await tlsRequest(port, 'POST', '/api/v1/login', {
        headers: {
          'x-forwarded-for': `203.0.113.${i}`,
          'x-real-ip': `198.51.100.${i}`,
          forwarded: `for=192.0.2.${i}`,
        },
        body: { username: 'xff-probe', password: 'wrong-password' },
      })
      assert.equal(r.status, 401, `第 ${i} 次应是 401，实际 ${r.status}: ${r.raw}`)
      assert.equal(r.body.error.code, 'INVALID_CREDENTIALS')
    }

    // 第四次：若按 socket IP 计，已到窗口上限 → 429
    const blocked = await tlsRequest(port, 'POST', '/api/v1/login', {
      headers: {
        'x-forwarded-for': '203.0.113.99',
        'x-real-ip': '198.51.100.99',
        forwarded: 'for=192.0.2.99',
      },
      body: { username: 'xff-probe', password: 'wrong-password' },
    })
    assert.equal(blocked.status, 429, `应被限流，实际 ${blocked.status}: ${blocked.raw}`)
    assert.equal(blocked.body.error.code, 'RATE_LIMITED')
    assert.ok(blocked.headers['retry-after'])
  })

  it('对比：同一进程下 HTTP 仍按 T1000_TRUST_PROXY=1 采信 XFF（共享路由无回归）', async () => {
    _resetForTests()
    const httpServer = createHttpServer()
    await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve))
    const port = httpServer.address().port
    try {
      const { request } = await import('node:http')
      const httpPost = (headers, body) =>
        new Promise((resolve, reject) => {
          const payload = Buffer.from(JSON.stringify(body), 'utf8')
          const req = request(
            {
              host: '127.0.0.1',
              port,
              method: 'POST',
              path: '/api/v1/login',
              headers: {
                ...headers,
                'content-type': 'application/json',
                'content-length': String(payload.length),
              },
              agent: false,
            },
            (res) => {
              const chunks = []
              res.on('data', (c) => chunks.push(c))
              res.on('end', () =>
                resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString()) }),
              )
            },
          )
          req.on('error', reject)
          req.write(payload)
          req.end()
        })

      // 四次不同伪造 XFF：HTTP 端采信后各算一个 IP 桶，因此全部 401（不触发同 IP 限流）
      for (let i = 1; i <= 4; i++) {
        const r = await httpPost(
          { 'x-forwarded-for': `203.0.113.${100 + i}` },
          { username: 'http-xff-probe', password: 'wrong-password' },
        )
        assert.equal(r.status, 401, `HTTP 第 ${i} 次应 401，实际 ${r.status}: ${JSON.stringify(r.body)}`)
      }
    } finally {
      await closeServer(httpServer)
      _resetForTests()
    }
  })
})

describe('TLS 连接保护', () => {
  it('单 IP 并发超限断开并记审计日志；连接释放后恢复可用', async () => {
    const logs = []
    const started = await startTlsServer({
      dispatch,
      log: (m) => logs.push(String(m)),
      dataDir: testDataDir,
      identity,
      host: '127.0.0.1',
      port: 0,
      maxConnPerIp: 2,
      handshakeTimeoutMs: 5000,
    })
    const { server } = started
    const port = server.address().port

    const held = []
    try {
      held.push(await connectTcp(port))
      held.push(await connectTcp(port))
      await waitFor(() => (server.activeConnections()[0]?.[1] ?? 0) === 2)

      // 第三条连接在 accept 处超限，应被立即断开
      const why = await connectExpectClose(port)
      assert.ok(why === 'close' || why === 'error')

      assert.ok(
        logs.some((l) => l.includes('TOO_MANY_CONNECTIONS') && l.includes('ip=127.0.0.1')),
        `应记录超限审计日志，实际: ${logs.join(' | ')}`,
      )
      assert.equal(server.activeConnections()[0]?.[1], 2, '被拒连接不应占计数')

      for (const s of held) s.destroy()
      held.length = 0
      await waitFor(() => server.activeConnections().length === 0)

      // 释放后真实 TLS 请求应恢复正常
      const r = await tlsRequest(port, 'GET', '/api/v1/health')
      assert.equal(r.status, 200, r.raw)
    } finally {
      for (const s of held) s.destroy()
      await closeServer(server)
    }
  })

  it('握手超时（未发 ClientHello）被断开并记审计日志；服务仍可用', async () => {
    const logs = []
    const started = await startTlsServer({
      dispatch,
      log: (m) => logs.push(String(m)),
      dataDir: testDataDir,
      identity,
      host: '127.0.0.1',
      port: 0,
      maxConnPerIp: 8,
      handshakeTimeoutMs: 150,
    })
    const { server } = started
    const port = server.address().port

    try {
      const start = Date.now()
      const why = await connectExpectClose(port, 3000)
      const elapsed = Date.now() - start
      assert.ok(why === 'close' || why === 'error')
      assert.ok(elapsed >= 100, `应在 ~150ms 后断开，实际 ${elapsed}ms`)
      assert.ok(elapsed < 3000, `超时断开过慢: ${elapsed}ms`)

      assert.ok(
        logs.some((l) => l.includes('code=HANDSHAKE_TIMEOUT') && l.includes('ip=127.0.0.1')),
        `应记录握手超时审计日志，实际: ${logs.join(' | ')}`,
      )

      // 超时断开后计数归还、服务仍能完成正常 TLS 请求
      await waitFor(() => server.activeConnections().length === 0)
      const r = await tlsRequest(port, 'GET', '/api/v1/health')
      assert.equal(r.status, 200, r.raw)
    } finally {
      await closeServer(server)
    }
  })

  it('启动日志打印 8 组指纹，且不包含私钥内容', async () => {
    const logs = []
    const { server, identity: id } = createTlsServer({
      dispatch,
      log: (m) => logs.push(String(m)),
      dataDir: testDataDir,
      identity,
      host: '127.0.0.1',
      port: 0,
    })
    try {
      const joined = logs.join('\n')
      assert.ok(
        joined.includes(formatFingerprint(id.fingerprint)),
        `启动日志应含 8 组指纹: ${joined}`,
      )
      assert.doesNotMatch(joined, /PRIVATE KEY/)
    } finally {
      // 未 listen 的服务只需释放内部引用；避免调用 close() 触发 NOT_RUNNING
      server.closeAllConnections?.()
    }
  })
})
