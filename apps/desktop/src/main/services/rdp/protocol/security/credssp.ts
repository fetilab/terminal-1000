// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

/**
 * CredSSP（NLA）客户端：[MS-CSSP] + [MS-NLMP] + [MS-SPNG] 的组合。
 *
 * 流程（四步，后三步都在 TLS 通道里）：
 * 1. client → TSRequest{ version=6, negoTokens=SPNEGO(NTLMSSP NEGOTIATE), clientNonce }
 * 2. server → TSRequest{ negoTokens=SPNEGO(NTLMSSP CHALLENGE) }
 * 3. client → TSRequest{ negoTokens=SPNEGO(NTLMSSP AUTHENTICATE), pubKeyAuth }
 * 4. server → TSRequest{ errorCode=0 }（成功）
 *
 * `pubKeyAuth` 是"证明我在跟你直接对话、没被中间人换掉证书"的关键：
 * ```
 *   plaintext = SHA256("CredSSP Client-To-Server Binding Hash\0" || clientNonce || PublicKey)
 *   pubKeyAuth = NTLM_SEAL(ClientSigningKey, ClientSealingKey, seq=0, plaintext)
 * ```
 * 其中 `PublicKey` 是服务端 TLS 证书里的 **RSA 公钥 DER**（不是整张证书）。
 *
 * NTLM_SEAL 的两个细节必须照做（否则服务端只回一个 0x80090322）：
 * - 签名 = `LE32(1) || RC4(digest[0..8]) || LE32(seq)`，digest = HMAC_MD5(SigningKey, LE32(seq)||明文)
 * - RC4 是**有状态连续流**：先加密明文，再用同一个流加密 digest 前 8 字节
 */

import { createHash, createHmac, createPublicKey, randomBytes, X509Certificate } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { ByteReader, ByteWriter } from '../buffer'
import {
  NTLM_AUTHENTICATE,
  NTLM_NEGOTIATE,
  buildAuthenticateMessage,
  buildNegotiateMessage,
  parseChallengeMessage,
  rc4,
  type NtlmChallenge,
} from './ntlm'

/** "CredSSP Client-To-Server Binding Hash\0"（客户端算、服务端校验） */
const CLIENT_SERVER_MAGIC = Buffer.from('CredSSP Client-To-Server Binding Hash\0', 'latin1')
/** "CredSSP Server-To-Client Binding Hash\0"（服务端算、客户端校验） */
const SERVER_CLIENT_MAGIC = Buffer.from('CredSSP Server-To-Client Binding Hash\0', 'latin1')

const CLIENT_SIGN_MAGIC = Buffer.from(
  'session key to client-to-server signing key magic constant\0',
  'latin1',
)
const CLIENT_SEAL_MAGIC = Buffer.from(
  'session key to client-to-server sealing key magic constant\0',
  'latin1',
)
/**
 * 接收方向用**另一组**魔术串（[MS-NLMP] 3.4.5.1）。签名/封印密钥按方向不同：
 * 客户端发用 client-to-server、收用 server-to-client。用错的话 seal 出来的
 * 数据长度完全正常，但服务端解出来是乱码 → 只在"发凭据"那一步失败。
 */
const SERVER_SIGN_MAGIC = Buffer.from(
  'session key to server-to-client signing key magic constant\0',
  'latin1',
)
const SERVER_SEAL_MAGIC = Buffer.from(
  'session key to server-to-client sealing key magic constant\0',
  'latin1',
)

// ---------------------------------------------------------------------------
// 极简 DER
// ---------------------------------------------------------------------------

function derLen(n: number): Buffer {
  if (n < 0x80) return Buffer.from([n])
  const bytes: number[] = []
  let x = n
  while (x > 0) {
    bytes.unshift(x & 0xff)
    x >>>= 8
  }
  return Buffer.from([0x80 | bytes.length, ...bytes])
}

function der(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLen(content.length), content])
}

function derInt(v: number): Buffer {
  const bytes: number[] = []
  let x = v
  if (v === 0) bytes.push(0)
  while (x > 0) {
    bytes.unshift(x & 0xff)
    x >>>= 8
  }
  if (((bytes[0] as number) & 0x80) !== 0) bytes.unshift(0)
  return der(0x02, Buffer.from(bytes))
}

interface DerNode {
  tag: number
  content: Buffer
}

/** 解析一层 DER 序列的子元素 */
function derChildren(buf: Buffer): DerNode[] {
  const out: DerNode[] = []
  let pos = 0
  while (pos + 2 <= buf.length) {
    const tag = buf[pos] as number
    pos += 1
    const first = buf[pos] as number
    pos += 1
    let len: number
    if (first < 0x80) {
      len = first
    } else {
      const n = first & 0x7f
      len = 0
      for (let i = 0; i < n; i += 1) len = len * 256 + (buf[pos + i] as number)
      pos += n
    }
    if (pos + len > buf.length) break
    out.push({ tag, content: buf.subarray(pos, pos + len) })
    pos += len
  }
  return out
}

// ---------------------------------------------------------------------------
// SPNEGO
// ---------------------------------------------------------------------------

const OID_SPNEGO = Buffer.from([0x06, 0x06, 0x2b, 0x06, 0x01, 0x05, 0x05, 0x02])
const OID_NTLMSSP = Buffer.from([0x06, 0x0a, 0x2b, 0x06, 0x01, 0x04, 0x01, 0x82, 0x37, 0x02, 0x02, 0x0a])

/** NegTokenInit：OID(spnego) + mechTypes[NTLMSSP] + mechToken */
export function encodeNegTokenInit(mechToken: Buffer): Buffer {
  const mechTypes = der(0xa0, der(0x30, OID_NTLMSSP))
  const token = der(0xa2, der(0x04, mechToken))
  const init = der(0x30, Buffer.concat([mechTypes, token]))
  return der(0x60, Buffer.concat([OID_SPNEGO, init]))
}

/** NegTokenResp：responseToken */
export function encodeNegTokenResp(mechToken: Buffer): Buffer {
  const token = der(0xa2, der(0x04, mechToken))
  return der(0xa1, der(0x30, token))
}

/** 从 SPNEGO 消息里取出 NTLMSSP 令牌（找不到就返回原数据，容忍不包装的服务端） */
export function extractNtlmToken(spnego: Buffer): Buffer {
  const idx = spnego.indexOf('NTLMSSP\0', 0, 'latin1')
  if (idx >= 0) {
    // NTLMSSP 令牌自带长度（类型 1/2/3 的字段偏移里能算出来），但直接返回到尾更简单：
    // 上层解析器只读它需要的字段，多余字节无害。
    return spnego.subarray(idx)
  }
  return spnego
}

// ---------------------------------------------------------------------------
// TSRequest
// ---------------------------------------------------------------------------

export interface TsRequest {
  version: number
  negoTokens: Buffer | null
  /** [2] 加密后的 TSCredentials（客户端最后一次发送） */
  authInfo: Buffer | null
  pubKeyAuth: Buffer | null
  errorCode: number | null
  clientNonce: Buffer | null
}

export function encodeTsRequest(r: TsRequest): Buffer {
  const parts: Buffer[] = [der(0xa0, derInt(r.version))]
  if (r.negoTokens) {
    // negoTokens [1] NegoData，逐字节对照真客户端抓包（xfreerdp 对真 Windows）：
    // ```
    // A1 { 30 { 30 { A0 { 04 <裸 NTLMSSP> } } } }
    // ```
    // 三个"必须照做"的地方，错一个服务端就只回一个 TLS `internal_error` alert
    // （不给错误码，从客户端看就是"TLS 建好立刻断"，极难定位）：
    // 1. **两层 SEQUENCE**（少一层 Windows 解析不出 NegoData）；
    // 2. 令牌外面套 `[0] OCTET STRING`；
    // 3. 里面是**裸 NTLMSSP**，不能套 SPNEGO —— `60 { OID spnego, ... }` 那种
    //    GSS-API 包装凭据协商形式 Windows 不接受。
    parts.push(der(0xa1, der(0x30, der(0x30, der(0xa0, der(0x04, r.negoTokens))))))
  }
  if (r.authInfo) parts.push(der(0xa2, der(0x04, r.authInfo)))
  if (r.pubKeyAuth) parts.push(der(0xa3, der(0x04, r.pubKeyAuth)))
  if (r.errorCode !== null && r.errorCode !== undefined) {
    parts.push(der(0xa4, derInt(r.errorCode)))
  }
  // clientNonce [5]：**显式标签**，里面还要一层 OCTET STRING
  if (r.clientNonce) parts.push(der(0xa5, der(0x04, r.clientNonce)))
  return der(0x30, Buffer.concat(parts))
}

/**
 * 从 `[1] negoTokens` 的内容里取出裸令牌。
 *
 * 服务端可能按 NegoData 包装（`30 { A0 { 04 tok } }`），也可能直接给裸 NTLMSSP；
 * 两种都吃。只要能找到 `NTLMSSP\0` 签名就以它为准 —— 这是唯一可靠的锚点。
 */
function unwrapNegoTokens(content: Buffer): Buffer {
  const idx = content.indexOf('NTLMSSP\0', 0, 'latin1')
  if (idx >= 0) return content.subarray(idx)
  return content
}

export function parseTsRequest(buf: Buffer): TsRequest {
  if ((buf[0] as number) !== 0x30) throw new Error('TSRequest 不是 SEQUENCE')
  const seq = derChildren(buf)
  const body = seq[0]?.content ?? Buffer.alloc(0)
  const children = derChildren(body)
  const out: TsRequest = {
    version: 0,
    negoTokens: null,
    authInfo: null,
    pubKeyAuth: null,
    errorCode: null,
    clientNonce: null,
  }
  for (const c of children) {
    if (c.tag === 0xa0) {
      const v = derChildren(c.content)[0]
      if (v) out.version = v.content.readUIntBE(0, Math.max(1, v.content.length))
    } else if (c.tag === 0xa1) {
      // [1] negoTokens：可能是 NegoData 包装，也可能是裸令牌
      out.negoTokens = unwrapNegoTokens(c.content)
    } else if (c.tag === 0xa2) {
      out.authInfo =
        c.content[0] === 0x04 ? (derChildren(c.content)[0]?.content ?? c.content) : c.content
    } else if (c.tag === 0xa3) {
      out.pubKeyAuth = c.content[0] === 0x04 ? derChildren(c.content)[0]?.content ?? c.content : c.content
    } else if (c.tag === 0xa4) {
      const v = derChildren(c.content)[0]
      if (v) out.errorCode = v.content.readUIntBE(0, Math.max(1, v.content.length))
    } else if (c.tag === 0xa5) {
      // 显式标签里还有一层 OCTET STRING
      out.clientNonce = c.content[0] === 0x04 ? derChildren(c.content)[0]?.content ?? c.content : c.content
    }
  }
  return out
}

// ---------------------------------------------------------------------------
// NTLM 加密（seal）
// ---------------------------------------------------------------------------

/**
 * 由 ExportedSessionKey 派生 SigningKey / SealingKey。
 *
 * CredSSP 的 seal 是**双向**的：客户端发出的（AUTHENTICATE 后的凭据、pubKeyAuth）
 * 用 client-to-server 魔术串，接收的（服务端的公钥回声）用 server-to-client。
 * 两套密钥、两个独立的 RC4 流、两个独立的序号计数器。
 */
export function deriveNtlmKeys(exportedSessionKey: Buffer): {
  signingKey: Buffer
  sealingKey: Buffer
  sendSigningKey: Buffer
  sendSealingKey: Buffer
  recvSigningKey: Buffer
  recvSealingKey: Buffer
} {
  const md5 = (magic: Buffer): Buffer =>
    createHash('md5').update(Buffer.concat([exportedSessionKey, magic])).digest()
  const sendSigningKey = md5(CLIENT_SIGN_MAGIC)
  const sendSealingKey = md5(CLIENT_SEAL_MAGIC)
  const recvSigningKey = md5(SERVER_SIGN_MAGIC)
  const recvSealingKey = md5(SERVER_SEAL_MAGIC)
  return {
    signingKey: sendSigningKey,
    sealingKey: sendSealingKey,
    sendSigningKey,
    sendSealingKey,
    recvSigningKey,
    recvSealingKey,
  }
}

/**
 * NTLM SEAL（带状态的 RC4，双向）。
 *
 * `rc4State` 是调用方持有的连续流（同一方向的所有消息共用），不能每条消息新建 ——
 * 服务端按同样的流解密，密钥流一旦错位后面全乱。
 *
 * 与 [MS-NLMP] 3.4.4 / FreeRDP `ntlm_EncryptMessage` 逐字节对齐：
 * 1. `digest = HMAC_MD5(signingKey, seqNum(4,LE) || data)`
 * 2. **先**用 RC4 流加密 data
 * 3. **再**用同一条流加密 `digest[0..8]`
 * 4. 签名 = `version(4,LE=1) || checksum(8) || seqNum(4)`，共 16 字节，拼在密文前面
 *
 * 第 2、3 步的顺序不能反：反过来长度完全一样，但服务端解出来是乱码。
 */
export class NtlmSeal {
  private readonly sendSigningKey: Buffer
  private readonly sendRc4: Rc4Stream
  private readonly recvSigningKey: Buffer
  private readonly recvRc4: Rc4Stream
  private sendSeq = 0
  private recvSeq = 0

  constructor(exportedSessionKey: Buffer) {
    const k = deriveNtlmKeys(exportedSessionKey)
    this.sendSigningKey = k.sendSigningKey
    this.sendRc4 = new Rc4Stream(k.sendSealingKey)
    this.recvSigningKey = k.recvSigningKey
    this.recvRc4 = new Rc4Stream(k.recvSealingKey)
  }

  seal(plaintext: Buffer): Buffer {
    const seqNum = this.sendSeq
    this.sendSeq += 1
    const seqBuf = Buffer.alloc(4)
    seqBuf.writeUInt32LE(seqNum >>> 0, 0)
    const digest = createHmac('md5', this.sendSigningKey)
      .update(Buffer.concat([seqBuf, plaintext]))
      .digest()
    const ciphertext = this.sendRc4.update(plaintext)
    const checksum = this.sendRc4.update(digest.subarray(0, 8))
    const version = Buffer.alloc(4)
    version.writeUInt32LE(1, 0)
    const sigSeq = Buffer.alloc(4)
    sigSeq.writeUInt32LE(seqNum >>> 0, 0)
    return Buffer.concat([version, checksum, sigSeq, ciphertext])
  }

  /** 解开服务端的 seal 数据（16 字节签名 + 密文），并校验签名 */
  unseal(data: Buffer): Buffer {
    if (data.length < 16) throw new Error(`CredSSP：seal 数据太短（${String(data.length)}B）`)
    const signature = data.subarray(0, 16)
    const ciphertext = data.subarray(16)
    const seqNum = this.recvSeq
    this.recvSeq += 1
    const plaintext = this.recvRc4.update(ciphertext)
    const seqBuf = Buffer.alloc(4)
    seqBuf.writeUInt32LE(seqNum >>> 0, 0)
    const digest = createHmac('md5', this.recvSigningKey)
      .update(Buffer.concat([seqBuf, plaintext]))
      .digest()
    const checksum = this.recvRc4.update(digest.subarray(0, 8))
    const expected = Buffer.alloc(16)
    expected.writeUInt32LE(1, 0)
    checksum.copy(expected, 4)
    expected.writeUInt32LE(seqNum >>> 0, 12)
    if (!signature.equals(expected)) {
      throw new Error('CredSSP：服务端 seal 签名校验失败（会话密钥或方向密钥不匹配）')
    }
    return plaintext
  }
}

/** 可增量使用的 RC4（NTLM seal 要求状态连续） */
export class Rc4Stream {
  private readonly S = new Uint8Array(256)
  private i = 0
  private j = 0

  constructor(key: Buffer) {
    for (let k = 0; k < 256; k += 1) this.S[k] = k
    let j = 0
    for (let k = 0; k < 256; k += 1) {
      j = (j + (this.S[k] as number) + (key[k % key.length] as number)) & 0xff
      const t = this.S[k] as number
      this.S[k] = this.S[j] as number
      this.S[j] = t
    }
  }

  update(data: Buffer): Buffer {
    const out = Buffer.allocUnsafe(data.length)
    for (let k = 0; k < data.length; k += 1) {
      this.i = (this.i + 1) & 0xff
      this.j = (this.j + (this.S[this.i] as number)) & 0xff
      const t = this.S[this.i] as number
      this.S[this.i] = this.S[this.j] as number
      this.S[this.j] = t
      const ks = this.S[((this.S[this.i] as number) + (this.S[this.j] as number)) & 0xff] as number
      out[k] = (data[k] as number) ^ ks
    }
    return out
  }
}

// ---------------------------------------------------------------------------
// 服务端公钥（CredSSP 的 PublicKey）
// ---------------------------------------------------------------------------

/**
 * 从 TLS 证书里取 **RSA 公钥 DER**（PKCS#1 的 RSAPublicKey），
 * 而不是 SubjectPublicKeyInfo —— CredSSP 哈希的是去掉算法头的裸公钥。
 */
export function extractRsaPublicKey(certDer: Buffer): Buffer {
  const cert = new X509Certificate(certDer)
  // `cert.publicKey` **本来就是 KeyObject（type=public）**，不能再喂给
  // `createPublicKey()` —— 那个函数只接受私钥或 PEM/DER 编码，传 KeyObject
  // 会抛 `Invalid key object type public, expected private`。
  const der = cert.publicKey.export({ type: 'pkcs1', format: 'der' })
  return Buffer.isBuffer(der) ? der : Buffer.from(der)
}

// ---------------------------------------------------------------------------
// 客户端
// ---------------------------------------------------------------------------

export interface CredSspOptions {
  username: string
  password: string
  domain: string
  /** 服务端 TLS 证书 DER */
  certificate: Buffer | null
  /** 允许注入随机数/时间（测试） */
  clientNonce?: Buffer
}

export interface CredSspIo {
  read: () => Promise<Buffer>
  write: (b: Buffer) => void
}

/**
 * 把第一条 TSRequest 原文写到 `T1000_RDP_CREDSSP_DUMP` 指定的文件。
 *
 * NLA 失败时服务端**不给错误码**（只有一个 TLS `internal_error` alert），
 * 所以排字节级问题时必须能看到自己实际发了什么，再和已知能连上的客户端
 * （`xfreerdp`，用假服务端抓包）逐字节对比。
 */
function dumpFirstPacket(buf: Buffer): void {
  const path = process.env.T1000_RDP_CREDSSP_DUMP
  if (path === undefined || path === '') return
  try {
    writeFileSync(path, buf)
  } catch {
    /* 调试手段失败不能影响连接 */
  }
}

export class CredSspClient {
  private readonly opts: CredSspOptions
  private challenge: NtlmChallenge | null = null
  private exportedSessionKey: Buffer | null = null
  private seal: NtlmSeal | null = null
  private readonly clientNonce: Buffer

  constructor(opts: CredSspOptions) {
    this.opts = opts
    this.clientNonce = opts.clientNonce ?? randomBytes(32)
  }

  /** 执行完整 CredSSP 交换；失败抛错（带上服务端 errorCode） */
  async authenticate(io: CredSspIo): Promise<void> {
    // ---- 1. NEGOTIATE
    const negotiate = buildNegotiateMessage()
    // 注意：这里**不套 SPNEGO**，NegoData 里放的就是裸 NTLMSSP NEGOTIATE。
    // 早期套了 GSS-API 的 `60 { OID, ... }`，Windows 一律甩 TLS alert 断开。
    const first = encodeTsRequest({ version: 6, negoTokens: negotiate, authInfo: null, pubKeyAuth: null, errorCode: null, clientNonce: this.clientNonce })
    dumpFirstPacket(first)
    io.write(first)

    // ---- 2. CHALLENGE
    const raw2 = await io.read()
    const t2 = parseTsRequest(raw2)
    if (t2.errorCode !== null) throw new Error(`CredSSP 第 2 步失败（errorCode=0x${t2.errorCode.toString(16)}）`)
    if (!t2.negoTokens) throw new Error('CredSSP：服务端没有返回 NTLM 挑战')
    const challengeBuf = extractNtlmToken(t2.negoTokens)
    if (challengeBuf.length < 12 || challengeBuf.readUInt32LE(8) !== 2) {
      throw new Error(`CredSSP：期望 NTLM CHALLENGE(2)，实际 ${String(challengeBuf.readUInt32LE(8))}`)
    }
    this.challenge = parseChallengeMessage(challengeBuf)

    // ---- 3. AUTHENTICATE + pubKeyAuth
    const auth = buildAuthenticateMessage(this.challenge, {
      username: this.opts.username,
      password: this.opts.password,
      domain: this.opts.domain,
      workstation: 'T1000',
      // MIC 要用 NEGOTIATE / CHALLENGE 的**原始字节**算，少一个就给不出 MIC，
      // 而服务端在 targetInfo 里要求 MIC 时会直接回 LOGON_FAILURE
      negotiateMessage: negotiate,
      challengeMessage: challengeBuf,
    })
    this.exportedSessionKey = auth.exportedSessionKey
    this.seal = new NtlmSeal(this.exportedSessionKey)
    const pubKeyAuth = this.computePubKeyAuth()
    io.write(
      encodeTsRequest({
        version: 6,
        negoTokens: auth.message,
        authInfo: null,
        pubKeyAuth,
        errorCode: null,
        clientNonce: this.clientNonce,
      }),
    )

    // ---- 4. 服务端的公钥回声（不是"认证结果"！）
    //
    // 这一步最容易误解：服务端回的那个小 TSRequest 里的 `pubKeyAuth` 是**服务端**
    // 用导出会话密钥 seal 过的 `SHA256(ServerClientHashMagic || nonce || 服务端公钥)`，
    // 客户端必须解开并逐字节比对 —— 这就是 CredSSP 的通道绑定校验，也是唯一的
    // MITM 防护。早期这里把它当成"认证成功"就直接往下走 MCS，于是凭据从来没发出去，
    // Windows 在 MCS 阶段静默断连（现象极像"包被拒"，其实是根本没认证完）。
    const t4 = parseTsRequest(await io.read())
    if (t4.errorCode !== null && t4.errorCode !== 0) {
      throw new Error(
        `NLA 认证被拒绝（CredSSP errorCode=0x${t4.errorCode.toString(16)}）：${explainCredSspError(t4.errorCode)}`,
      )
    }
    if (t4.pubKeyAuth) this.verifyServerPublicKeyEcho(t4.pubKeyAuth)
    else if (t4.errorCode === null) throw new Error('CredSSP：服务端既没给公钥回声也没给错误码')

    // ---- 5. 发送加密后的 TSCredentials（服务端拿到它才算真正登录）
    const credentials = encodeTsCredentials(this.opts.domain, this.opts.username, this.opts.password)
    io.write(
      encodeTsRequest({
        version: 6,
        negoTokens: null,
        authInfo: this.seal.seal(credentials),
        pubKeyAuth: null,
        errorCode: null,
        clientNonce: this.clientNonce,
      }),
    )
  }

  /**
   * HYBRID_EX 专用：认证结果提前到 MCS 之前下发（4 字节 AUTHZ_*）。
   *
   * 只有协商成 `PROTOCOL_HYBRID_EX` 才会有这条消息 —— 普通 HYBRID 下服务端
   * 收完 TSCredentials 就不再发任何东西，死等会把连接挂住。
   */
  async readEarlyUserAuth(io: CredSspIo): Promise<void> {
    const buf = await io.read()
    if (buf.length < 4) return
    const code = buf.readUInt32LE(0)
    if (code !== 0) {
      throw new Error(
        `服务端在早期认证阶段就拒绝了本次登录（早认证结果 0x${code.toString(16)}）：${explainCredSspError(code)}`,
      )
    }
  }

  /** 校验服务端的公钥回声：解开 seal，比对 SHA256(ServerClientHashMagic||nonce||pubkey) */
  private verifyServerPublicKeyEcho(sealed: Buffer): void {
    const seal = this.seal
    if (!seal) throw new Error('CredSSP：会话密钥尚未导出')
    if (!this.opts.certificate) throw new Error('CredSSP：拿不到服务端证书，无法做通道绑定校验')
    const pubKey = extractRsaPublicKey(this.opts.certificate)
    const expected = createHash('sha256')
      .update(Buffer.concat([SERVER_CLIENT_MAGIC, this.clientNonce, pubKey]))
      .digest()
    const actual = seal.unseal(sealed)
    if (!actual.equals(expected)) {
      throw new Error(
        'CredSSP 通道绑定校验失败：服务端公钥回声与本机看到的证书不一致（可能存在中间人）',
      )
    }
  }

  private computePubKeyAuth(): Buffer {
    if (!this.opts.certificate) throw new Error('CredSSP：拿不到服务端证书，无法计算通道绑定')
    const seal = this.seal
    if (!seal) throw new Error('CredSSP：会话密钥尚未导出')
    const pubKey = extractRsaPublicKey(this.opts.certificate)
    const digest = createHash('sha256')
      .update(Buffer.concat([CLIENT_SERVER_MAGIC, this.clientNonce, pubKey]))
      .digest()
    return seal.seal(digest)
  }
}

/**
 * `TSCredentials`（[MS-CSSP] 2.2.1.2）的 DER 编码：
 * ```
 * SEQUENCE {
 *   [0] INTEGER  credType = 1                        -- TSCREDS_USER_PASSWD
 *   [1] OCTET STRING {                               -- TSPasswordCreds
 *     SEQUENCE {
 *       [0] OCTET STRING  domainName   (UTF-16LE，不带 NUL)
 *       [1] OCTET STRING  userName
 *       [2] OCTET STRING  password
 *     }
 *   }
 * }
 * ```
 * 三处字符串一律 **UTF-16LE 且不含结尾 NUL**（FreeRDP 用 `len * sizeof(WCHAR)`），
 * 多一个 NUL 服务端就会把 `\0` 当成密码的一部分。
 */
export function encodeTsCredentials(domain: string, username: string, password: string): Buffer {
  const w = (s: string): Buffer => Buffer.from(s, 'utf16le')
  const passwordCreds = der(
    0x30,
    Buffer.concat([
      der(0xa0, der(0x04, w(domain))),
      der(0xa1, der(0x04, w(username))),
      der(0xa2, der(0x04, w(password))),
    ]),
  )
  return der(
    0x30,
    Buffer.concat([der(0xa0, derInt(1)), der(0xa1, der(0x04, passwordCreds))]),
  )
}

/** CredSSP/SSPI 错误码的中文解释（这些代码用户看到也是懵的，必须翻译） */
export function explainCredSspError(code: number): string {
  const table: Record<number, string> = {
    0x00000000: '成功',
    0x80090301: '算法不支持',
    0x80090302: '安全上下文无效',
    0x80090303: '令牌无效',
    0x80090304: '凭据无效',
    0x80090305: '会话密钥不完整',
    0x80090307: '凭据缺失',
    0x80090308: '令牌格式错误',
    0x8009030c: '登录失败：用户名或口令不正确（也可能是账号被锁定/口令过期）',
    0x8009030d: '凭据无法被识别',
    0x80090312: '服务端不接受提供的凭据（NLA 拒绝）',
    0x80090317: '凭据上下文已过期',
    0x80090318: '握手未完成',
    0x80090322: '目标未知：通道绑定校验失败（通常是中间人/证书被替换，或时间偏差过大）',
    0x80090327: '证书链不完整',
    0x80090328: '证书已过期',
    0x80090329: '签名无效',
    0xc000006d: '登录失败：用户名或口令不正确',
    0xc000006e: '登录失败：账号限制（例如只允许特定时段/工作站登录）',
    0xc000006f: '登录失败：当前时间不允许登录',
    0xc0000070: '登录失败：不允许从这台工作站登录',
    0xc0000071: '登录失败：口令已过期',
    0xc0000072: '登录失败：账号已被禁用',
    0xc000015b: '登录失败：未授予该用户在此计算机上登录的权限',
    0xc0000234: '登录失败：账号已被锁定',
  }
  const hit = table[code >>> 0]
  if (hit) return hit
  if ((code & 0xffff0000) >>> 0 === 0xc0000000) return 'Windows 登录失败（NTSTATUS 错误）'
  return '未知错误码'
}

/** 从 DER 头部算出整条消息长度；不足返回 0 */
export function derMessageLength(buf: Buffer): number {
  if (buf.length < 2) return 0
  const first = buf[1] as number
  if (first < 0x80) return 2 + first
  const n = first & 0x7f
  if (buf.length < 2 + n) return 0
  let len = 0
  for (let i = 0; i < n; i += 1) len = len * 256 + (buf[2 + i] as number)
  return 2 + n + len
}

/** 测试/诊断用：把 NTLM 消息类型读出来 */
export function ntlmMessageType(buf: Buffer): number {
  if (buf.length < 12) return -1
  const idx = buf.indexOf('NTLMSSP\0', 0, 'latin1')
  if (idx < 0) return -1
  return buf.readUInt32LE(idx + 8)
}

export const NTLM_TYPES = { NEGOTIATE: NTLM_NEGOTIATE, AUTHENTICATE: NTLM_AUTHENTICATE }

/** 供测试构造 CHALLENGE */
export function makeFakeChallenge(serverChallenge: Buffer, targetInfo: Buffer): NtlmChallenge {
  return { serverChallenge, targetName: '', targetInfo, flags: 0 }
}
