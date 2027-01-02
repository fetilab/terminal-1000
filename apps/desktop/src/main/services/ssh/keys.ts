// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

/**
 * SSH 密钥与 known_hosts 的纯逻辑（不依赖 Electron，便于单测）。
 *
 * 私钥格式的取舍：
 * - RSA：导出传统 PKCS#1 PEM（`-----BEGIN RSA PRIVATE KEY-----`）。ssh2 1.17 的
 *   parseKey 只认 OpenSSH 新格式与 (RSA|DSA|EC) PRIVATE KEY，**不认 PKCS#8**
 *   （`-----BEGIN PRIVATE KEY-----`），所以这里刻意不用 pkcs8。
 * - ed25519：Node 只能导出 PKCS#8，因此按 OpenSSH openssh-key-v1 格式手工编码
 *   （cipher/kdf 均为 none），ssh2 parseKey 可直接解析出私钥与公钥。
 * - 公钥：authorized_keys 单行格式（`ssh-ed25519 AAAA... comment` / `ssh-rsa AAAA... comment`）。
 * - 指纹：OpenSSH 风格 `SHA256:base64(sha256(公钥 blob))无 padding`。
 */

import { createHash, generateKeyPairSync, randomBytes, type KeyObject } from 'node:crypto'
import { AppError } from '../../errors'

export type KeyPairType = 'ed25519' | 'rsa'

export interface GenerateKeyPairOptions {
  type?: KeyPairType
  /** 仅 rsa 有效：2048 / 3072 / 4096；缺省 3072 */
  bits?: number
  /** 写入公钥行的注释（如 user@host） */
  comment?: string
}

export interface GeneratedKeyPair {
  type: KeyPairType
  /** authorized_keys 单行格式公钥 */
  publicKey: string
  /** ssh2 可解析的 PEM / OpenSSH 私钥 */
  privateKey: string
  /** OpenSSH 风格指纹：SHA256:... */
  fingerprint: string
}

export const RSA_KEY_BITS = [2048, 3072, 4096] as const
export const DEFAULT_RSA_BITS = 3072
export const DEFAULT_SSH_PORT = 22

export interface KnownHostEntry {
  host: string
  port: number
  fingerprint: string
}

/** manager 上与本模块交互的最小接口（便于单测注入假实现） */
export interface KnownHostsStore {
  listKnownHosts(): Array<{ host: string; fingerprint: string }>
  forgetHostKey(host: string, port: number): boolean
}

// ── SSH wire 编码（RFC 4251：uint32 + 字节串 / mpint）──────────────

function uint32(value: number): Buffer {
  const buf = Buffer.allocUnsafe(4)
  buf.writeUInt32BE(value >>> 0, 0)
  return buf
}

function sshString(value: string | Buffer): Buffer {
  const data = typeof value === 'string' ? Buffer.from(value, 'utf8') : value
  return Buffer.concat([uint32(data.length), data])
}

/** 正整数的 mpint：去掉多余前导 0；最高位为 1 时补一个 0 字节 */
function sshMpint(value: Buffer): Buffer {
  let start = 0
  while (start < value.length - 1 && value[start] === 0) start += 1
  let body = value.subarray(start)
  if (body.length === 0) body = Buffer.from([0])
  if ((body[0]! & 0x80) !== 0) body = Buffer.concat([Buffer.from([0]), body])
  return sshString(body)
}

/** 去掉换行与控制字符，公钥行只能是一行 */
function sanitizeComment(comment: string | undefined): string {
  return (comment ?? '').replace(/[\r\n]+/g, ' ').trim()
}

/** OpenSSH 指纹：SHA256:base64（无 = 填充） */
export function fingerprintOfPublicBlob(publicBlob: Buffer): string {
  return 'SHA256:' + createHash('sha256').update(publicBlob).digest('base64').replace(/=+$/, '')
}

interface JwkPublic {
  x?: string
  n?: string
  e?: string
  d?: string
}

function exportJwk(key: KeyObject): JwkPublic {
  return key.export({ format: 'jwk' }) as JwkPublic
}

function base64UrlToBuffer(value: string | undefined): Buffer {
  return Buffer.from(value ?? '', 'base64url')
}

function wrapBase64(text: string, width: number): string[] {
  const lines: string[] = []
  for (let i = 0; i < text.length; i += width) lines.push(text.slice(i, i + width))
  return lines
}

/** 把 ed25519 密钥编码成 OpenSSH openssh-key-v1 私钥（未加密） */
function encodeOpenSshEd25519PrivateKey(
  publicBlob: Buffer,
  seed: Buffer,
  publicKey: Buffer,
  comment: string,
): string {
  const checkInt = randomBytes(4)
  const privateSection = Buffer.concat([
    checkInt,
    checkInt,
    sshString('ssh-ed25519'),
    sshString(publicKey),
    // OpenSSH ed25519 私钥 = 32 字节 seed || 32 字节公钥
    sshString(Buffer.concat([seed, publicKey])),
    sshString(Buffer.from(comment, 'utf8')),
  ])
  const padLength = (8 - (privateSection.length % 8)) % 8
  let padded = privateSection
  if (padLength > 0) {
    const pad = Buffer.allocUnsafe(padLength)
    for (let i = 0; i < padLength; i += 1) pad[i] = i + 1
    padded = Buffer.concat([privateSection, pad])
  }

  const binary = Buffer.concat([
    Buffer.from('openssh-key-v1\0', 'utf8'),
    sshString('none'), // ciphername
    sshString('none'), // kdfname
    sshString(''), // kdfoptions
    uint32(1), // number of keys
    sshString(publicBlob),
    sshString(padded),
  ])

  return [
    '-----BEGIN OPENSSH PRIVATE KEY-----',
    ...wrapBase64(binary.toString('base64'), 70),
    '-----END OPENSSH PRIVATE KEY-----',
    '',
  ].join('\n')
}

function formatAuthorizedKey(algo: string, publicBlob: Buffer, comment: string): string {
  const line = `${algo} ${publicBlob.toString('base64')}`
  return comment ? `${line} ${comment}` : line
}

/**
 * 生成一对 SSH 密钥（不落盘）。
 *
 * 失败（非法类型 / 非法 RSA 位数）抛 AppError.badRequest，由 IPC 层透传成 BAD_REQUEST。
 */
export function generateKeyPair(options: GenerateKeyPairOptions = {}): GeneratedKeyPair {
  const type = options.type ?? 'ed25519'
  const comment = sanitizeComment(options.comment)

  if (type === 'ed25519') {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519')
    const pubJwk = exportJwk(publicKey)
    const privJwk = exportJwk(privateKey)
    const rawPublic = base64UrlToBuffer(pubJwk.x)
    const seed = base64UrlToBuffer(privJwk.d)
    if (rawPublic.length !== 32 || seed.length !== 32) {
      throw AppError.internal('生成 ed25519 密钥失败：密钥长度异常')
    }
    const publicBlob = Buffer.concat([sshString('ssh-ed25519'), sshString(rawPublic)])
    const privateKeyPem = encodeOpenSshEd25519PrivateKey(publicBlob, seed, rawPublic, comment)
    return {
      type,
      publicKey: formatAuthorizedKey('ssh-ed25519', publicBlob, comment),
      privateKey: privateKeyPem,
      fingerprint: fingerprintOfPublicBlob(publicBlob),
    }
  }

  if (type === 'rsa') {
    const bits = options.bits ?? DEFAULT_RSA_BITS
    if (!(RSA_KEY_BITS as readonly number[]).includes(bits)) {
      throw AppError.badRequest(`RSA 密钥位数只支持 ${RSA_KEY_BITS.join(' / ')}，收到: ${bits}`)
    }
    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: bits })
    const pubJwk = exportJwk(publicKey)
    const modulus = base64UrlToBuffer(pubJwk.n)
    const exponent = base64UrlToBuffer(pubJwk.e)
    if (modulus.length === 0 || exponent.length === 0) {
      throw AppError.internal('生成 RSA 密钥失败：公钥参数缺失')
    }
    // RFC 4253：ssh-rsa 公钥 blob = string "ssh-rsa" + mpint e + mpint n
    const publicBlob = Buffer.concat([
      sshString('ssh-rsa'),
      sshMpint(exponent),
      sshMpint(modulus),
    ])
    const privateKeyPem = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString()
    return {
      type,
      publicKey: formatAuthorizedKey('ssh-rsa', publicBlob, comment),
      privateKey: privateKeyPem,
      fingerprint: fingerprintOfPublicBlob(publicBlob),
    }
  }

  throw AppError.badRequest(`不支持的密钥类型: ${String(type)}`)
}

// ── known_hosts ─────────────────────────────────────────────────

/**
 * 把管理器的 `host:port` 键拆成 host / port。
 *
 * 以最后一个冒号分隔（照顾 IPv6 里的多个冒号）：
 * - `example.com:2222` → { host: 'example.com', port: 2222 }
 * - `[::1]:2200` → { host: '[::1]', port: 2200 }
 * - `2001:db8::1:22` → { host: '2001:db8::1', port: 22 }
 * - `::1` / `host:abc` / `host:99999` → 拆不出来，回退 { host: 原串, port: 22 }
 */
export function splitKnownHostKey(key: string): { host: string; port: number } {
  const fallback = { host: key, port: DEFAULT_SSH_PORT }
  const idx = key.lastIndexOf(':')
  if (idx <= 0 || idx === key.length - 1) return fallback
  const hostPart = key.slice(0, idx)
  const portPart = key.slice(idx + 1)
  // 裸 IPv6（没有端口）时最后一段会被误当端口，例如 "::1" → host ":" port 1；
  // host 以冒号结尾说明左边是裸 IPv6，按回退处理。
  if (!hostPart || hostPart.endsWith(':')) return fallback
  if (!/^\d{1,5}$/.test(portPart)) return fallback
  const port = Number(portPart)
  if (!Number.isInteger(port) || port < 1 || port > 65535) return fallback
  return { host: hostPart, port }
}

/** 列出已知主机（把管理器存储的 host:port 拆开） */
export function listKnownHosts(store: KnownHostsStore): { hosts: KnownHostEntry[] } {
  const hosts = store
    .listKnownHosts()
    .map((entry) => {
      const { host, port } = splitKnownHostKey(entry.host)
      return { host, port, fingerprint: entry.fingerprint }
    })
    .sort((a, b) => a.host.localeCompare(b.host) || a.port - b.port)
  return { hosts }
}

/** 忘记一条已知主机指纹；返回是否确实删除了记录 */
export function forgetKnownHost(
  store: KnownHostsStore,
  input: { host: string; port?: number },
): { forgotten: boolean } {
  const host = input.host.trim()
  const port = input.port ?? DEFAULT_SSH_PORT
  if (!host) throw AppError.badRequest('主机不能为空')
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw AppError.badRequest(`端口不合法: ${port}`)
  }
  const forgotten = store.forgetHostKey(host, port)
  return { forgotten: forgotten === true }
}
