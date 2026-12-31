// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

/**
 * **对已部署 TLS 服务端**的端到端验收（门控：设 `T1000_TLS_E2E=host:port` 才跑；
 * 兼容旧环境变量 `T1000_TSC1_E2E`）。
 *
 * 与 `tls.e2e.test.ts` 的区别：那个在进程内起服务端，验证互通；
 * 这个连真实部署的服务端，验证公网链路、TOFU 指纹核对与完整业务往返。
 *
 * 运行示例：
 *   T1000_TLS_E2E=<你的域名>:8788 pnpm vitest run src/main/services/sync/tls.remote.test.ts
 */

import { describe, expect, it } from 'vitest'
import {
  ServerIdentityChangedError,
  fingerprintOfCert,
  probeServer,
  tlsRequest,
} from './tls'

const target = process.env['T1000_TLS_E2E'] ?? process.env['T1000_TSC1_E2E']
const sep = (target ?? '').lastIndexOf(':')
const host = sep > 0 ? (target ?? '').slice(0, sep).replace(/^\[|\]$/g, '') : undefined
const port = sep > 0 ? Number((target ?? '').slice(sep + 1)) : 0

const enabled = host !== undefined && host !== '' && Number.isInteger(port) && port > 0

describe.skipIf(!enabled)('TLS 对已部署服务端的真机验收', () => {
  it('★ 探测身份（只握手不发数据）并拿到指纹与证书', async () => {
    const probed = await probeServer(host!, port)
    // raw 指纹格式：32 位小写 hex（展示时由 UI 按 4 字符分组）
    expect(probed.fingerprint).toMatch(/^[0-9a-f]{32}$/)
    expect(fingerprintOfCert(probed.cert)).toBe(probed.fingerprint)
  }, 20_000)

  it('★ 钉扎后能完成完整业务往返（注册 → 推送 → 拉回）', async () => {
    const probed = await probeServer(host!, port)
    const pin = { fingerprint: probed.fingerprint, cert: probed.cert }

    // 注册一个临时账号（用户名带时间戳，避免与既有账号冲突）
    const username = `e2e${Date.now().toString(36)}`
    const reg = await tlsRequest(
      host!,
      port,
      '/api/v1/register',
      { method: 'POST', body: { username, password: 'E2e#Passw0rd!2026' } },
      pin,
    )
    expect(reg.status).toBe(200)
    const token = (reg.body as { token?: string } | undefined)?.token
    expect(typeof token).toBe('string')

    // 推送一段密文（服务端只存密文，这里用 base64 字符串模拟）
    const ciphertext = Buffer.from('tls-e2e-payload'.repeat(20)).toString('base64')
    const pushed = await tlsRequest(
      host!,
      port,
      '/api/v1/blobs/conn-1',
      { method: 'PUT', token: token!, body: { ciphertext } },
      pin,
    )
    expect(pushed.status).toBe(200)

    // 拉回并逐字节比对
    const pulled = await tlsRequest(
      host!,
      port,
      '/api/v1/blobs/conn-1',
      { method: 'GET', token: token! },
      pin,
    )
    expect(pulled.status).toBe(200)
    const back = (pulled.body as { ciphertext?: string } | undefined)?.ciphertext
    expect(Buffer.from(back ?? '', 'base64').toString()).toBe('tls-e2e-payload'.repeat(20))

    // 无令牌必须被拒（鉴权在 TLS 通道内仍然生效 —— 加密不替代认证）
    const noAuth = await tlsRequest(
      host!,
      port,
      '/api/v1/blobs/conn-1',
      { method: 'GET' },
      pin,
    )
    expect(noAuth.status).toBe(401)
  }, 30_000)

  it('★ 指纹不符 → 拒绝连接（防换人）', async () => {
    const probed = await probeServer(host!, port)
    const err = await tlsRequest(
      host!,
      port,
      '/api/v1/health',
      { method: 'GET' },
      { fingerprint: 'deadbeefdeadbeefdeadbeefdeadbeef', cert: probed.cert },
    ).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ServerIdentityChangedError)
    expect((err as ServerIdentityChangedError).expected).toBe(
      'deadbeefdeadbeefdeadbeefdeadbeef',
    )
    expect((err as ServerIdentityChangedError).actual).toBe(probed.fingerprint)
  }, 20_000)
})
