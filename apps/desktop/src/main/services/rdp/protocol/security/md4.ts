// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

/**
 * MD4（RFC 1320）。
 *
 * 为什么自己写：NTLM 的 `NTOWFv2` 定义在 MD4 上，而 OpenSSL 3 把 MD4 移进了
 * legacy provider —— Node 22 的 `crypto.createHash('md4')` 直接抛
 * `digital envelope routines::unsupported`。**不能**用 MD5/SHA 代替（会算出错的
 * NTLM 响应，服务端只会回一个「凭据无效」）。
 *
 * 实现按 RFC 伪代码逐轮展开，不追求速度（每次连接算一次口令哈希而已）。
 */

/** 32 位循环左移 */
function rol(x: number, n: number): number {
  return ((x << n) | (x >>> (32 - n))) >>> 0
}

export function md4(input: Buffer): Buffer {
  const msgLen = input.length
  // 填充：0x80，然后补 0 至 (len % 64) == 56，再写 64 位小端比特长度
  const padLen = (msgLen + 9 + 63) & ~63
  const buf = Buffer.alloc(padLen)
  input.copy(buf, 0)
  buf[msgLen] = 0x80
  const bitsLo = (msgLen * 8) >>> 0
  const bitsHi = Math.floor((msgLen * 8) / 0x100000000) >>> 0
  buf.writeUInt32LE(bitsLo, padLen - 8)
  buf.writeUInt32LE(bitsHi, padLen - 4)

  let a = 0x67452301
  let b = 0xefcdab89
  let c = 0x98badcfe
  let d = 0x10325476

  const x = new Array<number>(16)
  for (let off = 0; off < padLen; off += 64) {
    for (let i = 0; i < 16; i += 1) x[i] = buf.readUInt32LE(off + i * 4)

    const aa = a
    const bb = b
    const cc = c
    const dd = d

    // ---- 第 1 轮：F(x,y,z) = (x & y) | (~x & z)，无加法常数
    for (let i = 0; i < 16; i += 1) {
      const k = i
      const s = [3, 7, 11, 19][i % 4] as number
      const f = ((b & c) | (~b & d)) >>> 0
      const t = (a + f + (x[k] as number)) >>> 0
      a = d
      d = c
      c = b
      b = rol(t, s)
    }

    // ---- 第 2 轮：G(x,y,z) = (x & y) | (x & z) | (y & z)，+0x5a827999，顺序 0,4,8,12...
    for (let i = 0; i < 16; i += 1) {
      const k = (i % 4) * 4 + Math.floor(i / 4)
      const s = [3, 5, 9, 13][i % 4] as number
      const g = ((b & c) | (b & d) | (c & d)) >>> 0
      const t = (a + g + (x[k] as number) + 0x5a827999) >>> 0
      a = d
      d = c
      c = b
      b = rol(t, s)
    }

    // ---- 第 3 轮：H(x,y,z) = x ^ y ^ z，+0x6ed9eba1，顺序 0,8,4,12,2,10,6,14...
    for (let i = 0; i < 16; i += 1) {
      const k = [0, 8, 4, 12, 2, 10, 6, 14, 1, 9, 5, 13, 3, 11, 7, 15][i] as number
      const s = [3, 9, 11, 15][i % 4] as number
      const h = (b ^ c ^ d) >>> 0
      const t = (a + h + (x[k] as number) + 0x6ed9eba1) >>> 0
      a = d
      d = c
      c = b
      b = rol(t, s)
    }

    a = (a + aa) >>> 0
    b = (b + bb) >>> 0
    c = (c + cc) >>> 0
    d = (d + dd) >>> 0
  }

  const out = Buffer.alloc(16)
  out.writeUInt32LE(a, 0)
  out.writeUInt32LE(b, 4)
  out.writeUInt32LE(c, 8)
  out.writeUInt32LE(d, 12)
  return out
}

/** NTLM 的 `NTOWFv1`（NT 单向函数，等于 MD4(UTF-16LE(password))） */
export function ntowfV1(password: string): Buffer {
  return md4(Buffer.from(password, 'utf16le'))
}
