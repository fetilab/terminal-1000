// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

/**
 * 同步通道（客户端侧）：标准 TLS + 证书指纹钉扎（TOFU）。
 *
 * - `probeServer` 只完成 TLS 握手并读取对端证书，不发送任何 HTTP 请求；
 * - `tlsRequest` 走 `https.request`，`ca: [pin.cert]` + `rejectUnauthorized: true`，
 *   并在 `checkServerIdentity` 里比较完整证书 SHA-256，失败会在发送请求数据前中止；
 * - 未钉扎抛 `UntrustedServerError`（带对端指纹），身份不符抛
 *   `ServerIdentityChangedError`（带 expected/actual），调用方据此提示用户核对。
 *
 * 绝不回退明文 HTTP；明文 HTTP 仅允许回环，由调用方（`sync/index.ts`）把关。
 */

import { createHash, X509Certificate } from 'node:crypto'
import { request as httpsRequest, type RequestOptions } from 'node:https'
import { isIP } from 'node:net'
import { connect as tlsConnect } from 'node:tls'

/** 单次 TLS 握手（探测）超时 */
const PROBE_TIMEOUT_MS = 10_000
/** 单个同步请求的响应超时 */
const REQUEST_TIMEOUT_MS = 60_000

export interface ServerPin {
  /** 证书 SHA-256 前 16 字节的小写 hex（32 位，无空格） */
  fingerprint: string
  /** 服务端证书 PEM */
  cert: string
}

export interface ProbedServer {
  fingerprint: string
  cert: string
}

export interface TlsRequestOptions {
  method?: string
  body?: unknown
  token?: string
}

export interface TlsHttpResult {
  status: number
  body: unknown
}

/** 未钉扎：首次连接必须由用户带外核对指纹后才能信任 */
export class UntrustedServerError extends Error {
  readonly code = 'UNTRUSTED_SERVER'
  constructor(readonly fingerprint: string) {
    super(
      `首次连接该同步服务端，需要你核对证书指纹：\n  ${fingerprint}\n` +
        '请在另一条可信渠道（服务器本机日志）核对一致后再信任。',
    )
    this.name = 'UntrustedServerError'
  }
}

/** 对端证书与已钉扎的不一致（可能中间人，或服务端更换了证书） */
export class ServerIdentityChangedError extends Error {
  readonly code = 'SERVER_IDENTITY_CHANGED'
  constructor(
    readonly expected: string,
    readonly actual: string,
  ) {
    super(
      `同步服务端证书与已记录的不一致（可能为中间人，也可能服务端已更换证书）：\n  已记录 ${expected}\n  本次收到 ${actual}\n` +
        '若确认服务端已更换证书，需手动更新钉扎；否则应视为中间人并中止。',
    )
    this.name = 'ServerIdentityChangedError'
  }
}

/** 去掉空格并小写，得到可比较的 raw fingerprint */
export function normalizeFingerprint(raw: string): string {
  return raw.replace(/\s+/g, '').toLowerCase()
}

/** 判断设置里的 pin 是否是 TLS 格式；旧的 TSC/1 `{ fingerprint, publicKey }` 视为未钉扎 */
export function isValidPin(pin: unknown): pin is ServerPin {
  if (typeof pin !== 'object' || pin === null) return false
  const p = pin as { fingerprint?: unknown; cert?: unknown }
  return (
    typeof p.fingerprint === 'string' &&
    p.fingerprint.length > 0 &&
    typeof p.cert === 'string' &&
    p.cert.length > 0
  )
}

function certRawFromPem(certPem: string | Buffer): Buffer {
  return new X509Certificate(certPem).raw
}

function fullHashFromDer(der: Buffer): string {
  return createHash('sha256').update(der).digest('hex')
}

/** 证书 SHA-256 前 16 字节的小写 hex（32 位，无空格） */
export function fingerprintOfCert(certPem: string | Buffer): string {
  return fullHashFromDer(certRawFromPem(certPem)).slice(0, 32)
}

/**
 * 只做 TLS 握手并取对端证书，**不发送任何 HTTP 请求**。
 *
 * 这里用 `rejectUnauthorized: false` 是为了在还没有钉扎时也能读到证书；
 * 探测不携带任何应用数据，用户核对指纹后才会通过 `trustServer` 写入钉扎。
 */
export async function probeServer(
  host: string,
  port: number,
  timeoutMs = PROBE_TIMEOUT_MS,
): Promise<ProbedServer> {
  return new Promise<ProbedServer>((resolve, reject) => {
    const socket = tlsConnect({
      host,
      port,
      rejectUnauthorized: false,
      ...(isIP(host) ? {} : { servername: host }),
    })
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      socket.destroy()
      reject(new Error(`TLS 握手超时（${host}:${port}）`))
    }, timeoutMs)
    const fail = (err: Error): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      reject(err)
    }
    socket.on('error', fail)
    socket.once('secureConnect', () => {
      if (settled) return
      const peer = socket.getPeerCertificate(false)
      if (!peer || !peer.raw || peer.raw.length === 0) {
        fail(new Error(`对端未出示证书（${host}:${port}）`))
        return
      }
      let cert: string
      try {
        cert = new X509Certificate(peer.raw).toString()
      } catch (err) {
        fail(err instanceof Error ? err : new Error(String(err)))
        return
      }
      const fingerprint = fingerprintOfCert(cert)
      settled = true
      clearTimeout(timer)
      socket.destroy()
      resolve({ fingerprint, cert })
    })
  })
}

function isTlsVerificationError(err: Error): boolean {
  const code = (err as NodeJS.ErrnoException).code
  if (!code) return false
  return (
    code.startsWith('ERR_TLS_CERT') ||
    code.startsWith('CERT_') ||
    code.startsWith('DEPTH_') ||
    code.startsWith('UNABLE_TO_') ||
    code.startsWith('SELF_SIGNED')
  )
}

/**
 * 通过 TLS 向同步后端发一次 HTTP 请求。
 *
 * 钉扎校验有两层：
 * 1. `rejectUnauthorized: true` + `ca: [pin.cert]`：证书链必须被钉扎证书本身信任；
 * 2. `checkServerIdentity` 比较**完整**证书 SHA-256（及短指纹），失败即中止握手，
 *    HTTP 请求数据不会发出。
 *
 * 自签证书与钉扎不同时，OpenSSL 会在 `checkServerIdentity` 之前就以链校验失败拒绝；
 * 这种情况下再探测一次拿到实际证书指纹，以便按 `SERVER_IDENTITY_CHANGED` 报告。
 */
export async function tlsRequest(
  host: string,
  port: number,
  path: string,
  options: TlsRequestOptions,
  pin: ServerPin | null | undefined,
): Promise<TlsHttpResult> {
  if (!isValidPin(pin)) {
    // 未钉扎：先探测拿到指纹，再拒绝（绝不自动信任，也不发任何请求数据）
    const probed = await probeServer(host, port)
    throw new UntrustedServerError(probed.fingerprint)
  }

  const expectedFingerprint = normalizeFingerprint(pin.fingerprint)
  let expectedFull: string
  try {
    expectedFull = fullHashFromDer(certRawFromPem(pin.cert))
  } catch (err) {
    throw new Error(`已钉扎的证书无法解析：${err instanceof Error ? err.message : String(err)}`)
  }

  let mismatchActual: string | null = null
  const method = options.method ?? 'GET'
  const headers: Record<string, string | number> = {}
  if (options.token) headers['authorization'] = `Bearer ${options.token}`
  let payload: Buffer | undefined
  if (options.body !== undefined) {
    payload = Buffer.from(JSON.stringify(options.body), 'utf8')
    headers['content-type'] = 'application/json'
    headers['content-length'] = payload.byteLength
  } else if (method === 'POST' || method === 'PUT') {
    headers['content-length'] = 0
  }

  const requestOptions: RequestOptions = {
    host,
    port,
    path,
    method,
    headers,
    ca: [pin.cert],
    rejectUnauthorized: true,
    // 不复用连接：钉扎变化后不能复用旧证书建立的 TLS 会话
    agent: false,
    ...(isIP(host) ? {} : { servername: host }),
    checkServerIdentity: (_hostname, cert) => {
      if (!cert || !cert.raw || cert.raw.length === 0) {
        return new Error('对端未出示证书')
      }
      const actualFull = fullHashFromDer(cert.raw)
      const actualShort = actualFull.slice(0, 32)
      if (actualFull !== expectedFull || actualShort !== expectedFingerprint) {
        mismatchActual = actualShort
        return new Error(`证书指纹不匹配（已记录 ${expectedFingerprint}，本次收到 ${actualShort}）`)
      }
      return undefined
    },
  }

  return await new Promise<TlsHttpResult>((resolve, reject) => {
    let settled = false
    const req = httpsRequest(requestOptions, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => chunks.push(chunk))
      res.on('error', (err: Error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(err)
      })
      res.on('end', () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        const text = Buffer.concat(chunks).toString('utf8')
        let body: unknown
        try {
          body = text ? JSON.parse(text) : undefined
        } catch {
          body = undefined
        }
        resolve({ status: res.statusCode ?? 0, body })
      })
    })
    const timer = setTimeout(() => {
      req.destroy(new Error('同步请求超时'))
    }, REQUEST_TIMEOUT_MS)
    req.on('error', (err: Error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (mismatchActual !== null) {
        reject(new ServerIdentityChangedError(expectedFingerprint, mismatchActual))
        return
      }
      if (isTlsVerificationError(err)) {
        // 自签证书不同会在 checkServerIdentity 之前被链校验拒绝：再探测一次区分身份变化
        void probeServer(host, port)
          .then((probed) => {
            if (
              normalizeFingerprint(probed.fingerprint) !== expectedFingerprint ||
              fullHashFromDer(certRawFromPem(probed.cert)) !== expectedFull
            ) {
              reject(new ServerIdentityChangedError(expectedFingerprint, probed.fingerprint))
            } else {
              reject(err)
            }
          })
          .catch(() => reject(err))
        return
      }
      reject(err)
    })
    if (payload !== undefined) req.end(payload)
    else req.end()
  })
}
