// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

/**
 * NTLMv2 / NTLMSSP 消息（[MS-NLMP]）。
 *
 * 只实现 CredSSP 需要的那一小块：Negotiate → Challenge → Authenticate，
 * 认证方式固定为 **NTLMv2 + Extended Session Security**（Windows 2000 之后都支持，
 * 且是现代服务端唯一愿意接受的组合）。
 *
 * 这里的字节布局完全按 [MS-NLMP] 2.2.1.1/2.2.1.2/2.2.1.3，字段顺序与大小写都照规范，
 * 因为**任何一点偏差服务端都只会回「凭据无效」**，不会告诉你哪里错了。
 */

import { createHmac, randomBytes } from 'node:crypto'
import { ByteReader, ByteWriter } from '../buffer'
import { ntowfV1 } from './md4'

/** NTLMSSP 消息类型 */
export const NTLM_NEGOTIATE = 1
export const NTLM_CHALLENGE = 2
export const NTLM_AUTHENTICATE = 3

/** NegotiateFlags（只列用到的，[MS-NLMP] 2.2.2.5） */
export const FLAG = {
  UNICODE: 0x00000001,
  OEM: 0x00000002,
  REQUEST_TARGET: 0x00000004,
  SIGN: 0x00000010,
  SEAL: 0x00000020,
  NTLM: 0x00000200,
  ALWAYS_SIGN: 0x00008000,
  EXTENDED_SESSIONSECURITY: 0x00080000,
  TARGET_INFO: 0x00800000,
  VERSION: 0x02000000,
  NEGOTIATE_128: 0x20000000,
  KEY_EXCH: 0x40000000,
  NEGOTIATE_56: 0x80000000,
  /** NTLMSSP_NEGOTIATE_LM_KEY（0x80）：老式 LM 会话密钥，跟着真客户端一起发，不出错但某些服务端会挑 */
  LM_KEY: 0x00000080,
} as const

const SIGNATURE = Buffer.from('NTLMSSP\0', 'latin1')

/**
 * 客户端 VERSION 字段（8 字节）。
 *
 * `0a 00 67 58 00 00 00 0f` = Windows 10/11 22631、revision 0x0F。
 * 用真实客户端那一组值而不是随便填：部分服务端会把它记进日志/许可判定。
 */
const CLIENT_VERSION = Buffer.from('0a0067580000000f', 'hex')

function hmacMd5(key: Buffer, data: Buffer): Buffer {
  return createHmac('md5', key).update(data).digest()
}

/** `NTOWFv2` = HMAC_MD5(MD4(UTF16LE(password)), UTF16LE(UPPER(user) + domain)) */
export function ntowfV2(password: string, username: string, domain: string): Buffer {
  const key = ntowfV1(password)
  const data = Buffer.from(`${username.toUpperCase()}${domain}`, 'utf16le')
  return hmacMd5(key, data)
}

/**
 * 客户端协商标志。
 *
 * 取值**照抄一个真能连上 Windows 的客户端**（`0xE20882B7`），而不是自己挑一个
 * "最小可用集合"：NLA 的第一步里，`NEGOTIATE_VERSION` 决定后面 AUTHENTICATE
 * 要不要带 VERSION 字段，`KEY_EXCH` 决定要不要带加密后的会话密钥 ——
 * 少一个就整条链断，而服务端只会回一个 TLS alert（连错误码都不给）。
 */
export function defaultNegotiateFlags(): number {
  return (
    FLAG.UNICODE |
    FLAG.OEM |
    FLAG.REQUEST_TARGET |
    FLAG.SIGN |
    FLAG.SEAL |
    FLAG.LM_KEY |
    FLAG.NTLM |
    FLAG.ALWAYS_SIGN |
    FLAG.EXTENDED_SESSIONSECURITY |
    FLAG.VERSION |
    FLAG.NEGOTIATE_128 |
    FLAG.KEY_EXCH |
    FLAG.NEGOTIATE_56
  )
}

/**
 * 构造 NEGOTIATE_MESSAGE。
 *
 * 带 `NEGOTIATE_VERSION` 时固定部分多 8 字节（32 → 40），DomainName/Workstation
 * 的偏移随之是 40；但**这两个字段是空的，偏移要写 0**（真客户端就是这么发的，
 * 写成"指向消息末尾"Windows 也不认）。
 */
export function buildNegotiateMessage(flags = defaultNegotiateFlags()): Buffer {
  const withVersion = (flags & FLAG.VERSION) !== 0
  const w = new ByteWriter()
  w.raw(SIGNATURE).u32(NTLM_NEGOTIATE).u32(flags)
  // DomainNameFields / WorkstationFields：类型 1 里是空的安全缓冲区（各 8 字节）
  w.u16(0).u16(0).u32(0)
  w.u16(0).u16(0).u32(0)
  if (withVersion) w.raw(CLIENT_VERSION)
  return w.build()
}

export interface NtlmChallenge {
  serverChallenge: Buffer
  targetName: string
  targetInfo: Buffer
  flags: number
}

/** 解析 CHALLENGE_MESSAGE（类型 2） */
export function parseChallengeMessage(buf: Buffer): NtlmChallenge {
  const r = new ByteReader(buf)
  const sig = r.bytes(8)
  if (!sig.equals(SIGNATURE)) throw new Error('不是 NTLMSSP 消息')
  const type = r.u32()
  if (type !== NTLM_CHALLENGE) throw new Error(`期望 CHALLENGE(2)，实际 ${type}`)
  const targetNameLen = r.u16()
  r.u16()
  const targetNameOff = r.u32()
  const flags = r.u32()
  const serverChallenge = r.bytes(8)
  r.bytes(8) // Reserved
  const targetInfoLen = r.u16()
  r.u16()
  const targetInfoOff = r.u32()

  const targetName =
    targetNameLen > 0 && targetNameOff + targetNameLen <= buf.length
      ? new ByteReader(buf, targetNameOff, targetNameLen).utf16(Math.floor(targetNameLen / 2))
      : ''
  const targetInfo =
    targetInfoLen > 0 && targetInfoOff + targetInfoLen <= buf.length
      ? Buffer.from(buf.subarray(targetInfoOff, targetInfoOff + targetInfoLen))
      : Buffer.alloc(0)

  return { serverChallenge, targetName, targetInfo, flags }
}

export interface NtlmAuthOptions {
  username: string
  password: string
  domain: string
  workstation?: string
  /** 覆盖时间戳（测试用） */
  timestamp?: Buffer
  /** 覆盖客户端挑战（测试用） */
  clientChallenge?: Buffer
  /** 覆盖协商标志（默认用服务端 CHALLENGE 里的，为 0 时回落到客户端默认） */
  flags?: number
  /** 计算 MIC 所需的原文（两个都给才算 MIC） */
  negotiateMessage?: Buffer
  challengeMessage?: Buffer
}

export interface NtlmAuthResult {
  message: Buffer
  sessionBaseKey: Buffer
  /** 实际用于 RC4 的会话密钥（CredSSP 的 pubKeyAuth 要用它） */
  exportedSessionKey: Buffer
  ntProofStr: Buffer
  ntChallengeResponse: Buffer
  lmChallengeResponse: Buffer
  /** 是否有 MIC（有原文才算得出来） */
  mic: Buffer | null
}

/**
 * AUTHENTICATE 固定头的长度。
 *
 * `8(签名) + 4(类型) + 6×8(安全缓冲区描述) + 4(标志) = 64`，
 * 带 `NEGOTIATE_VERSION` 再加 8，带 MIC 再加 16。
 * 偏移量算错时服务端读到的就是"空字段"，只会回 `STATUS_LOGON_FAILURE`。
 */
export function authenticateHeaderLength(flags: number, hasMic: boolean): number {
  return 64 + ((flags & FLAG.VERSION) !== 0 ? 8 : 0) + (hasMic ? 16 : 0)
}

/**
 * 构造 AUTHENTICATE_MESSAGE（NTLMv2）。
 *
 * 关键点：
 * - `NTLMv2_CLIENT_CHALLENGE` 里 **Reserved 字段必须是 0**，时间戳是
 *   **大端 FILETIME**（100ns 自 1601-01-01），targetInfo 原样回带服务端给的那份；
 * - 服务端在 targetInfo 里带 `MsvAvFlags` 且置了 MIC_PRESENT 时，**必须**有 MIC，
 *   否则即使密码对也会被拒（[MS-NLMP] 3.1.5.1.2）：
 *   `MIC = HMAC_MD5(ExportedSessionKey, NEGOTIATE || CHALLENGE || AUTHENTICATE(MIC 置零))`
 */
export function buildAuthenticateMessage(
  challenge: NtlmChallenge,
  options: NtlmAuthOptions,
): NtlmAuthResult {
  const domain = options.domain
  const workstation = options.workstation ?? 'T1000'
  const flags =
    options.flags ?? (challenge.flags !== 0 ? challenge.flags : defaultNegotiateFlags())

  const responseKeyNT = ntowfV2(options.password, options.username, domain)

  // FILETIME：100ns 单位，自 1601-01-01 起
  const timestamp = options.timestamp ?? filetimeNow()
  const clientChallenge = options.clientChallenge ?? randomBytes8()

  // NTLMv2_CLIENT_CHALLENGE（2.2.2.1）
  const blob = Buffer.concat([
    Buffer.from([0x01, 0x01, 0x00, 0x00]), // RespType, HiRespType, Reserved1
    Buffer.alloc(4), // Reserved2
    timestamp, // 8
    clientChallenge, // 8
    Buffer.alloc(4), // Reserved3
    challenge.targetInfo, // AvPairs
    Buffer.alloc(4), // Reserved4
  ])

  const ntProofInput = Buffer.concat([challenge.serverChallenge, blob])
  const ntProofStr = hmacMd5(responseKeyNT, ntProofInput)
  const ntChallengeResponse = Buffer.concat([ntProofStr, blob])
  const lmChallengeResponse = Buffer.concat([
    hmacMd5(responseKeyNT, Buffer.concat([challenge.serverChallenge, clientChallenge])),
    clientChallenge,
  ])

  const sessionBaseKey = hmacMd5(responseKeyNT, ntProofStr)

  // 导出会话密钥：KEY_EXCH 时是随机的 16 字节，用 RC4(KeyExchangeKey) 加密后随消息发送。
  // KeyExchangeKey 在 ESS 下等于 SessionBaseKey。
  const exportedSessionKey = randomBytes(16)
  const encryptedRandomSessionKey =
    (flags & FLAG.KEY_EXCH) !== 0 ? rc4(sessionBaseKey, exportedSessionKey) : Buffer.alloc(0)

  const withVersion = (flags & FLAG.VERSION) !== 0
  const hasMic =
    options.negotiateMessage !== undefined && options.challengeMessage !== undefined
  const headerLen = authenticateHeaderLength(flags, hasMic)

  const domainBuf = Buffer.from(domain, 'utf16le')
  const userBuf = Buffer.from(options.username, 'utf16le')
  const wsBuf = Buffer.from(workstation, 'utf16le')

  let offset = headerLen
  const fields: Buffer[] = []
  const push = (b: Buffer): { len: number; off: number } => {
    const rec = { len: b.length, off: offset }
    fields.push(b)
    offset += b.length
    return rec
  }

  const lm = push(lmChallengeResponse)
  const nt = push(ntChallengeResponse)
  const dm = push(domainBuf)
  const us = push(userBuf)
  const wk = push(wsBuf)
  const sk = push(encryptedRandomSessionKey)

  const w = new ByteWriter()
  w.raw(SIGNATURE).u32(NTLM_AUTHENTICATE)
  for (const f of [lm, nt, dm, us, wk, sk]) {
    w.u16(f.len).u16(f.len).u32(f.off)
  }
  w.u32(flags)
  if (withVersion) w.raw(CLIENT_VERSION)
  if (hasMic) w.raw(Buffer.alloc(16)) // 先占位，算完回填
  for (const f of fields) w.raw(f)

  const message = w.build()
  let mic: Buffer | null = null
  if (hasMic && options.negotiateMessage && options.challengeMessage) {
    mic = hmacMd5(
      exportedSessionKey,
      Buffer.concat([options.negotiateMessage, options.challengeMessage, message]),
    )
    // MIC 紧跟 VERSION 之后（固定 16 字节）
    mic.copy(message, 64 + (withVersion ? 8 : 0))
  }

  return {
    message,
    sessionBaseKey,
    exportedSessionKey,
    ntProofStr,
    ntChallengeResponse,
    lmChallengeResponse,
    mic,
  }
}

/** 当前时间的 FILETIME（大端 8 字节） */
export function filetimeNow(): Buffer {
  // 1601-01-01 到 1970-01-01 的 100ns 数
  const EPOCH_DIFF = 116444736000000000n
  const ms = BigInt(Date.now())
  const ft = ms * 10000n + EPOCH_DIFF
  const b = Buffer.alloc(8)
  b.writeBigUInt64BE(ft, 0)
  return b
}

function randomBytes8(): Buffer {
  return randomBytes(8)
}

/**
 * RC4（NTLM 的 KEY_EXCH 与 CredSSP 的 pubKeyAuth 都要用）。
 *
 * OpenSSL 3 移除了 RC4，Node 的 `createCipheriv('rc4')` 已不可用 —— 自己实现，
 * 反正只有几十行（KSA + PRGA）。
 */
export function rc4(key: Buffer, data: Buffer): Buffer {
  const S = new Uint8Array(256)
  for (let i = 0; i < 256; i += 1) S[i] = i
  let j = 0
  for (let i = 0; i < 256; i += 1) {
    j = (j + (S[i] as number) + (key[i % key.length] as number)) & 0xff
    const t = S[i] as number
    S[i] = S[j] as number
    S[j] = t
  }
  const out = Buffer.allocUnsafe(data.length)
  let i = 0
  j = 0
  for (let k = 0; k < data.length; k += 1) {
    i = (i + 1) & 0xff
    j = (j + (S[i] as number)) & 0xff
    const t = S[i] as number
    S[i] = S[j] as number
    S[j] = t
    const ks = S[((S[i] as number) + (S[j] as number)) & 0xff] as number
    out[k] = (data[k] as number) ^ ks
  }
  return out
}
