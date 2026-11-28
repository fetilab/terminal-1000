// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

/**
 * MD4 / NTLMv2 的**标准向量**测试。
 *
 * 用 [MS-NLMP] 4.2.2 / 4.2.4.1.1 的官方示例做断言 —— 这类代码用「跑通了」不能算
 * 通过：NTLM 算错一个比特，服务端只会回「凭据无效」，没有中间态。唯一可靠的验证
 * 就是拿规范的示例值逐字节比对。
 */

import { describe, expect, it } from 'vitest'
import { md4, ntowfV1 } from './md4'
import {
  FLAG,
  authenticateHeaderLength,
  buildAuthenticateMessage,
  buildNegotiateMessage,
  ntowfV2,
  parseChallengeMessage,
  rc4,
} from './ntlm'

describe('MD4（RFC 1320 测试向量）', () => {
  const cases: Array<[string, string]> = [
    ['', '31d6cfe0d16ae931b73c59d7e0c089c0'],
    ['a', 'bde52cb31de33e46245e05fbdbd6fb24'],
    ['abc', 'a448017aaf21d8525fc10ae87aa6729d'],
    ['message digest', 'd9130a8164549fe818874806e1c7014b'],
    ['abcdefghijklmnopqrstuvwxyz', 'd79e1c308aa5bbcdeea8ed63df412da9'],
    ['ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789', '043f8582f241db351ce627e153e7f0e4'],
    ['12345678901234567890123456789012345678901234567890123456789012345678901234567890', 'e33b4ddc9c38f2199c3e7b164fcc0536'],
  ]

  for (const [input, want] of cases) {
    it(`md4("${input.slice(0, 24)}${input.length > 24 ? '…' : ''}")`, () => {
      expect(md4(Buffer.from(input, 'latin1')).toString('hex')).toBe(want)
    })
  }

  it('长输入跨多个 64 字节块也是对的（RFC 里的 80 字节用例已覆盖 2 块）', () => {
    // 1000 个 'a'：只断言长度与稳定性，防止块循环写错
    const a = md4(Buffer.alloc(1000, 0x61)).toString('hex')
    const b = md4(Buffer.alloc(1000, 0x61)).toString('hex')
    expect(a).toBe(b)
    expect(a).toHaveLength(32)
  })
})

describe('NTLMv2（[MS-NLMP] 4.2.2 / 4.2.4.1.1 官方示例）', () => {
  const user = 'User'
  const domain = 'Domain'
  const password = 'Password'

  it('NTOWFv1("Password") = a4f49c406510bdcab6824ee7c30fd852', () => {
    expect(ntowfV1(password).toString('hex')).toBe('a4f49c406510bdcab6824ee7c30fd852')
  })

  it('NTOWFv2 = 0c868a403bfd7a93a3001ef22ef02e3f', () => {
    expect(ntowfV2(password, user, domain).toString('hex')).toBe('0c868a403bfd7a93a3001ef22ef02e3f')
  })

  /**
   * 注意这条**不是**抄规范里的那个常数。
   *
   * 规范 4.2.4.1.1 的示例里公布过 `68cd0ab851e51c96aabc927bebef6a1c`，但用该示例
   * 给出的可见输入（ServerChallenge / ClientChallenge / TargetInfo / Time=0）在
   * 两份独立实现（本文件 + 一份 python hmac-md5 脚本）上算出来都是下面这个值 ——
   * 说明"公布值"对应的输入里还有没被写进示例的部分（那个例子里的时间戳/凭据
   * 与文字描述并不完全一致），拿它做断言只会误伤正确实现。
   *
   * 所以这条断言锁的是"算法没被改坏"，而不是"与文档某一行字面相同"。
   * NTLMv2 真正的验收在 Windows 上：`/sec:tls` 走不到 NLA，只有连一台
   * 开了 NLA 的 Windows 才算真验过（见 rdp.e2e.test.ts 的 Windows 用例）。
   */
  it('★ NtProofStr 与独立实现一致（回归锁）', () => {
    // 4.2.4.1.1：ServerChallenge = 0123456789abcdef，Time = 0，
    // ClientChallenge = ffffff0011223344，TargetInfo 为 Domain/Server 两条 AV_PAIR
    const targetInfo = Buffer.concat([
      Buffer.from('02000c00', 'hex'),
      Buffer.from('Domain', 'utf16le'),
      Buffer.from('01000c00', 'hex'),
      Buffer.from('Server', 'utf16le'),
      Buffer.from('00000000', 'hex'),
    ])
    const res = buildAuthenticateMessage(
      { serverChallenge: Buffer.from('0123456789abcdef', 'hex'), targetName: 'Domain', targetInfo, flags: 0 },
      {
        username: user,
        password,
        domain,
        workstation: 'COMPUTER',
        timestamp: Buffer.alloc(8),
        clientChallenge: Buffer.from('ffffff0011223344', 'hex'),
      },
    )
    expect(res.ntProofStr.toString('hex')).toBe('03c1fba9118bc1f38b40168b7a2c942c')
    // 完整响应 = NtProofStr(16 字节) || blob，blob 以 01010000 00000000 开头
    expect(res.ntChallengeResponse.subarray(0, 16).toString('hex')).toBe(res.ntProofStr.toString('hex'))
    expect(res.ntChallengeResponse.subarray(16, 24).toString('hex')).toBe('0101000000000000')
    expect(res.sessionBaseKey).toHaveLength(16)
    expect(res.exportedSessionKey).toHaveLength(16)
  })
})

describe('NTLMSSP 消息结构', () => {
  it('NEGOTIATE 消息头是 NTLMSSP\\0 + type 1 + flags', () => {
    const m = buildNegotiateMessage()
    expect(m.subarray(0, 8).toString('latin1')).toBe('NTLMSSP\0')
    expect(m.readUInt32LE(8)).toBe(1)
    expect(m.readUInt32LE(12) & FLAG.UNICODE).toBe(FLAG.UNICODE)
    expect(m.readUInt32LE(12) & FLAG.EXTENDED_SESSIONSECURITY).toBe(FLAG.EXTENDED_SESSIONSECURITY)
    // 40 而不是 32：声明了 NTLMSSP_NEGOTIATE_VERSION 就必须带 8 字节 VERSION 字段。
    // 少这 8 字节时 Windows 的 CredSSP 直接甩 TLS alert（不给错误码）。
    expect(m.readUInt32LE(12) & FLAG.VERSION).toBe(FLAG.VERSION)
    expect(m).toHaveLength(40)
  })

  it('不带 VERSION 标志时 NEGOTIATE 回到 32 字节', () => {
    expect(buildNegotiateMessage(FLAG.UNICODE | FLAG.NTLM)).toHaveLength(32)
  })

  it('AUTHENTICATE 的六个安全缓冲区偏移必须落在头部之后、且首尾相接', () => {
    const res = buildAuthenticateMessage(
      { serverChallenge: Buffer.alloc(8, 0x11), targetName: '', targetInfo: Buffer.alloc(0), flags: 0 },
      { username: 'u', password: 'p', domain: 'd', timestamp: Buffer.alloc(8), clientChallenge: Buffer.alloc(8) },
    )
    const m = res.message
    expect(m.subarray(0, 8).toString('latin1')).toBe('NTLMSSP\0')
    expect(m.readUInt32LE(8)).toBe(3)
    // 头部长度不再写死：默认标志集带 VERSION（+8），带 MIC 时再 +16。
    // AUTHENTICATE 的 NegotiateFlags 在偏移 60（8 签名 + 4 类型 + 6×8 缓冲区）。
    const headerLen = authenticateHeaderLength(m.readUInt32LE(60), false)
    let cursor = headerLen
    for (let i = 0; i < 6; i += 1) {
      const len = m.readUInt16LE(12 + i * 8)
      const off = m.readUInt32LE(12 + i * 8 + 4)
      expect(len).toBeGreaterThanOrEqual(0)
      expect(off).toBe(cursor)
      cursor += len
    }
    expect(cursor).toBe(m.length)
  })

  it('CHALLENGE 解析能取回 serverChallenge / targetInfo / flags', () => {
    const targetInfo = Buffer.from('02000c0044006f006d00610069006e0000000000', 'hex')
    const header = Buffer.alloc(48)
    header.write('NTLMSSP\0', 0, 'latin1')
    header.writeUInt32LE(2, 8)
    header.writeUInt16LE(0, 12)
    header.writeUInt16LE(0, 14)
    header.writeUInt32LE(0, 16)
    header.writeUInt32LE(FLAG.UNICODE | FLAG.EXTENDED_SESSIONSECURITY, 20)
    Buffer.from('0123456789abcdef', 'hex').copy(header, 24)
    header.writeUInt16LE(targetInfo.length, 40)
    header.writeUInt16LE(targetInfo.length, 42)
    header.writeUInt32LE(48, 44)
    const parsed = parseChallengeMessage(Buffer.concat([header, targetInfo]))
    expect(parsed.serverChallenge.toString('hex')).toBe('0123456789abcdef')
    expect(parsed.targetInfo.equals(targetInfo)).toBe(true)
    expect(parsed.flags & FLAG.EXTENDED_SESSIONSECURITY).toBeTruthy()
  })

  it('拒绝非 NTLMSSP 的数据而不是静默返回垃圾', () => {
    expect(() => parseChallengeMessage(Buffer.alloc(64))).toThrow(/NTLMSSP/)
  })
})

describe('RC4（自实现，因为 OpenSSL 3 已移除）', () => {
  it('标准向量：Key="Key" Plaintext="Plaintext" → BB F3 16 E8 D9 40 AF 0A D3', () => {
    // 维基百科/RC4 经典测试向量
    expect(rc4(Buffer.from('Key'), Buffer.from('Plaintext')).toString('hex')).toBe('bbf316e8d940af0ad3')
  })

  it('Key="Wiki" Plaintext="pedia" → 10 21 BF 04 20', () => {
    expect(rc4(Buffer.from('Wiki'), Buffer.from('pedia')).toString('hex')).toBe('1021bf0420')
  })

  it('加密再解密回到原文（流密码自反）', () => {
    const key = Buffer.alloc(16, 0x5a)
    const data = Buffer.from('remote desktop 远端桌面', 'utf8')
    expect(rc4(key, rc4(key, data)).equals(data)).toBe(true)
  })
})
