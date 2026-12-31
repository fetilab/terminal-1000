// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

/**
 * TLS 监听：标准 TLS（node:https / node:tls）替代旧自研 TSC/1 通道，
 * 与 HTTP 8787 **并存**（HTTP 保留给反代/本机兼容）。
 *
 * 设计要点
 * - 证书/私钥来自 `<dataDir>/tls/{cert,key}.pem`（identity.js）
 * - 应用层复用 index.js 的同一套 `dispatch`（路由/鉴权/限流）与 http-handler，
 *   不存在第二份逻辑
 * - **TLS 端口不采信任何代理头**：handler 在 dispatch 前删除
 *   `x-forwarded-for` / `x-real-ip` / `forwarded`，即使全局 T1000_TRUST_PROXY=1，
 *   限流仍按真实 socket 地址计
 * - 连接保护：计数在 accept（TCP 连接）处，单 IP 并发上限默认 8；
 *   握手超时默认 10000ms；超限/超时断开并记审计日志（只记 IP 与原因）
 */

import { createServer as createHttpsServer } from 'node:https'
import { handleRequest } from '../http-handler.js'
import { normalizeIp } from '../util.js'
import { formatFingerprint, loadOrCreateIdentity } from './identity.js'

/** 默认 TLS 端口 */
export const DEFAULT_TLS_PORT = 8788

/** 默认单 IP 并发连接上限 */
export const DEFAULT_MAX_CONN_PER_IP = 8

/** 默认 TLS 握手超时（毫秒） */
export const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000

/** 新环境变量名优先；旧 T1000_TSC1_* 名称作为兼容回退 */
function envCompat(newName, oldName) {
  const next = process.env[newName]
  if (next !== undefined && next !== '') return next
  const old = process.env[oldName]
  if (old !== undefined && old !== '') return old
  return undefined
}

/** 是否启用 TLS 通道（T1000_TLS_ENABLE=1，兼容旧名 T1000_TSC1_ENABLE=1） */
export function tlsEnabled() {
  return envCompat('T1000_TLS_ENABLE', 'T1000_TSC1_ENABLE') === '1'
}

export function tlsPort() {
  const raw = envCompat('T1000_TLS_PORT', 'T1000_TSC1_PORT')
  if (raw === undefined) return DEFAULT_TLS_PORT
  const port = Number(raw)
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`T1000_TLS_PORT 不合法: ${raw}`)
  }
  return port
}

export function tlsHost() {
  return envCompat('T1000_TLS_HOST', 'T1000_TSC1_HOST') ?? '127.0.0.1'
}

export function tlsMaxConnPerIp() {
  const raw = envCompat('T1000_TLS_MAX_CONN_PER_IP', 'T1000_TSC1_MAX_CONN_PER_IP')
  if (raw === undefined) return DEFAULT_MAX_CONN_PER_IP
  const n = Number(raw)
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`T1000_TLS_MAX_CONN_PER_IP 不合法: ${raw}`)
  }
  return n
}

export function tlsHandshakeTimeoutMs() {
  const raw = envCompat('T1000_TLS_HANDSHAKE_TIMEOUT_MS', 'T1000_TSC1_HANDSHAKE_TIMEOUT_MS')
  if (raw === undefined) return DEFAULT_HANDSHAKE_TIMEOUT_MS
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(`T1000_TLS_HANDSHAKE_TIMEOUT_MS 不合法: ${raw}`)
  }
  return n
}

/** 去掉代理相关头，保证 TLS 端口只按 socket 地址计 IP */
function stripProxyHeaders(req) {
  if (!req || !req.headers) return
  delete req.headers['x-forwarded-for']
  delete req.headers['x-real-ip']
  delete req.headers['forwarded']
}

/**
 * 创建 TLS 服务器（不自动 listen）。
 *
 * @param opts.dispatch  路由分发函数（index.js 的 dispatch）
 * @param opts.log       日志函数
 * @param opts.dataDir   数据目录（测试用临时目录）
 * @param opts.identity  已载入的身份；省略则从数据目录载入/生成
 * @param opts.maxConnPerIp      覆盖单 IP 并发上限
 * @param opts.handshakeTimeoutMs 覆盖握手超时
 */
export function createTlsServer(opts) {
  const { dispatch } = opts
  const log = opts.log ?? (() => {})
  const identity = opts.identity ?? loadOrCreateIdentity(opts.dataDir)
  const maxConnPerIp = opts.maxConnPerIp ?? tlsMaxConnPerIp()
  const handshakeTimeoutMs = opts.handshakeTimeoutMs ?? tlsHandshakeTimeoutMs()

  if (identity.warning) log(`TLS warning ${identity.warning}`)
  log(
    `TLS identity fingerprint ${formatFingerprint(identity.fingerprint)}${identity.created ? ' (newly generated)' : ''}`,
  )

  /** TLS handler：先剥代理头，再走与 HTTP 完全相同的共享处理逻辑 */
  const handler = (req, res) => {
    stripProxyHeaders(req)
    handleRequest(req, res, { dispatch, log })
  }

  const serverOptions = { key: identity.key, cert: identity.cert }
  if (handshakeTimeoutMs > 0) serverOptions.handshakeTimeout = handshakeTimeoutMs
  const server = createHttpsServer(serverOptions, handler)

  /**
   * 每个 IP 当前活着的 TCP 连接数，以及 raw socket 的握手状态。
   *
   * 计数在 accept（'connection'）处 +1、socket 关闭时 -1：攻击者正是靠
   * "连上但不完成 TLS 握手"占资源，若等握手成功后才计数，限制形同虚设。
   */
  const perIp = new Map()
  const sockets = new Map() // rawSocket -> { peerIp, secured, released, timer }

  /** 已记过拒绝审计日志（超限/超时）的 socket，避免 tlsClientError 重复记录 */
  const alreadyLogged = new WeakSet()

  /** 从 tlsSocket 找回对应的 raw TCP socket（Node 内部通过 _parent 关联） */
  function rawOf(tlsSocket) {
    if (!tlsSocket) return undefined
    if (sockets.has(tlsSocket)) return tlsSocket
    if (tlsSocket._parent && sockets.has(tlsSocket._parent)) return tlsSocket._parent
    for (const raw of sockets.keys()) {
      if (
        raw.remotePort === tlsSocket.remotePort &&
        normalizeIp(raw.remoteAddress ?? '') === normalizeIp(tlsSocket.remoteAddress ?? '')
      ) {
        return raw
      }
    }
    return undefined
  }

  function release(raw) {
    const entry = sockets.get(raw)
    if (!entry) return
    entry.released = true
    if (entry.timer) {
      clearTimeout(entry.timer)
      entry.timer = null
    }
    sockets.delete(raw)
    const n = (perIp.get(entry.peerIp) ?? 1) - 1
    if (n <= 0) perIp.delete(entry.peerIp)
    else perIp.set(entry.peerIp, n)
  }

  server.on('connection', (rawSocket) => {
    // 这是真实的对端地址（直连端口，前面没有反代）
    const peerIp = normalizeIp(rawSocket.remoteAddress ?? '')
    const current = perIp.get(peerIp) ?? 0
    if (current >= maxConnPerIp) {
      alreadyLogged.add(rawSocket)
      log(
        `TLS reject ip=${peerIp} code=TOO_MANY_CONNECTIONS active=${current} limit=${maxConnPerIp}`,
      )
      rawSocket.destroy()
      return
    }

    perIp.set(peerIp, current + 1)
    const entry = { peerIp, secured: false, released: false, timer: null }
    sockets.set(rawSocket, entry)
    rawSocket.once('close', () => release(rawSocket))

    if (handshakeTimeoutMs > 0) {
      entry.timer = setTimeout(() => {
        if (entry.secured || entry.released || alreadyLogged.has(rawSocket)) return
        alreadyLogged.add(rawSocket)
        log(`TLS reject ip=${peerIp} code=HANDSHAKE_TIMEOUT timeout=${handshakeTimeoutMs}ms`)
        rawSocket.destroy()
      }, handshakeTimeoutMs)
      entry.timer.unref?.()
    }
  })

  /** 握手完成：撤掉握手超时定时器（注意连接计数继续保留到 socket 关闭） */
  server.on('secureConnection', (tlsSocket) => {
    const raw = rawOf(tlsSocket)
    if (!raw) return
    const entry = sockets.get(raw)
    if (!entry) return
    entry.secured = true
    if (entry.timer) {
      clearTimeout(entry.timer)
      entry.timer = null
    }
  })

  /** 握手失败（含 Node 内置 handshakeTimeout 触发）：记 IP 与原因，不记敏感数据 */
  server.on('tlsClientError', (err, tlsSocket) => {
    const raw = rawOf(tlsSocket)
    if (raw && alreadyLogged.has(raw)) return
    if (raw) alreadyLogged.add(raw)
    const ip = normalizeIp(tlsSocket?.remoteAddress ?? raw?.remoteAddress ?? '')
    const code =
      err?.code === 'ERR_TLS_HANDSHAKE_TIMEOUT'
        ? 'HANDSHAKE_TIMEOUT'
        : (err?.code ?? 'HANDSHAKE_ERROR')
    log(`TLS reject ip=${ip} code=${code}`)
  })

  // 便于测试与运维观测当前占用
  server.activeConnections = () => [...perIp.entries()]

  return { server, identity }
}

/** 启动监听（Promise 在 listen 成功后 resolve） */
export function startTlsServer(opts) {
  const { server, identity } = createTlsServer(opts)
  const host = opts.host ?? tlsHost()
  const port = opts.port ?? tlsPort()
  const log = opts.log ?? (() => {})

  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => {
      server.removeListener('error', reject)
      const address = server.address()
      log(
        `TLS 监听 https://${host}:${typeof address === 'object' && address ? address.port : port}`,
      )
      resolve({ server, identity })
    })
  })
}
