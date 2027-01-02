// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

/**
 * SSH 密钥生成与 known_hosts 逻辑测试。
 *
 * 重点验证：
 * - 公钥是 authorized_keys 单行格式，blob 与 ssh2 parseKey 解析的一致；
 * - 私钥能被 ssh2 parseKey 解析，并且能真的用来通过 ssh2 Client 公钥认证；
 * - 指纹是 OpenSSH 风格 SHA256:base64（无 = 填充）；
 * - host:port 键拆分（含 IPv6）与忘记/持久化。
 */

import { afterEach, describe, expect, it } from 'vitest'
import { createHash, createPrivateKey, generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client, Server, utils, type ParsedKey } from 'ssh2'
import { AppError } from '../../errors'
import {
  DEFAULT_RSA_BITS,
  RSA_KEY_BITS,
  fingerprintOfPublicBlob,
  forgetKnownHost,
  generateKeyPair,
  listKnownHosts,
  splitKnownHostKey,
  type KnownHostsStore,
} from './keys'
import { SshManager, type ManagerEvents } from './manager'

const NOOP_EVENTS: ManagerEvents = {
  onState: () => {},
  onData: () => {},
  onDebug: () => {},
  onError: () => {},
  onClosed: () => {},
  onHostKeyAsk: () => {},
  onAuthPrompt: () => {},
}

function parsePublic(key: string): ParsedKey {
  const parsed = utils.parseKey(key)
  expect(parsed).not.toBeInstanceOf(Error)
  return parsed as ParsedKey
}

function parsePrivate(key: string): ParsedKey {
  const parsed = utils.parseKey(key)
  expect(parsed).not.toBeInstanceOf(Error)
  return parsed as ParsedKey
}

function fingerprintOfBlob(blob: Buffer): string {
  return 'SHA256:' + createHash('sha256').update(blob).digest('base64').replace(/=+$/, '')
}

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 't1000-ssh-keys-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('generateKeyPair', () => {
  it('默认生成 ed25519：authorized_keys 公钥 + OpenSSH 私钥 + SHA256 指纹', () => {
    const pair = generateKeyPair()
    expect(pair.type).toBe('ed25519')

    const parts = pair.publicKey.split(' ')
    expect(parts).toHaveLength(2)
    expect(parts[0]).toBe('ssh-ed25519')
    const blob = Buffer.from(parts[1]!, 'base64')
    // blob 开头是 string "ssh-ed25519"
    expect(blob.readUInt32BE(0)).toBe('ssh-ed25519'.length)
    expect(blob.subarray(4, 15).toString('utf8')).toBe('ssh-ed25519')

    expect(pair.fingerprint).toBe(fingerprintOfBlob(blob))
    expect(pair.fingerprint).toBe(fingerprintOfPublicBlob(blob))
    expect(pair.fingerprint).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/)
    expect(pair.fingerprint.endsWith('=')).toBe(false)

    // 公钥可被 ssh2 解析，且解析出的 blob 与手工拼的一致
    const parsedPub = parsePublic(pair.publicKey)
    expect(parsedPub.type).toBe('ssh-ed25519')
    expect(parsedPub.isPrivateKey()).toBe(false)
    expect(parsedPub.getPublicSSH().equals(blob)).toBe(true)

    // 私钥为 OpenSSH 新格式，ssh2 能解析且导出同一公钥
    expect(pair.privateKey.startsWith('-----BEGIN OPENSSH PRIVATE KEY-----')).toBe(true)
    expect(pair.privateKey.trimEnd().endsWith('-----END OPENSSH PRIVATE KEY-----')).toBe(true)
    const parsedPriv = parsePrivate(pair.privateKey)
    expect(parsedPriv.type).toBe('ssh-ed25519')
    expect(parsedPriv.isPrivateKey()).toBe(true)
    expect(parsedPriv.getPublicSSH().equals(blob)).toBe(true)
  })

  it('ed25519 注释写入公钥行并清理换行', () => {
    const pair = generateKeyPair({ type: 'ed25519', comment: ' alice@laptop\nsecond ' })
    const parts = pair.publicKey.split(' ')
    expect(parts).toHaveLength(4)
    expect(parts[0]).toBe('ssh-ed25519')
    expect(parts.slice(2).join(' ')).toBe('alice@laptop second')
    expect(pair.publicKey).not.toContain('\n')
    // 注释也写入私钥内部，但不影响 ssh2 解析
    expect(parsePrivate(pair.privateKey).getPublicSSH().toString('base64')).toBe(parts[1])
  })

  it('生成 RSA 2048：ssh-rsa 公钥 + PKCS#1 PEM 私钥，ssh2 可解析', () => {
    const pair = generateKeyPair({ type: 'rsa', bits: 2048, comment: 'deploy@ci' })
    expect(pair.type).toBe('rsa')

    const parts = pair.publicKey.split(' ')
    expect(parts).toHaveLength(3)
    expect(parts[0]).toBe('ssh-rsa')
    expect(parts[2]).toBe('deploy@ci')
    const blob = Buffer.from(parts[1]!, 'base64')
    expect(blob.readUInt32BE(0)).toBe(7)
    expect(blob.subarray(4, 11).toString('utf8')).toBe('ssh-rsa')

    expect(pair.fingerprint).toBe(fingerprintOfBlob(blob))
    expect(pair.fingerprint).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/)

    const parsedPub = parsePublic(pair.publicKey)
    expect(parsedPub.type).toBe('ssh-rsa')
    expect(parsedPub.getPublicSSH().equals(blob)).toBe(true)

    // ssh2 1.17 不认 PKCS#8，这里必须是传统 PKCS#1 PEM
    expect(pair.privateKey.startsWith('-----BEGIN RSA PRIVATE KEY-----')).toBe(true)
    const parsedPriv = parsePrivate(pair.privateKey)
    expect(parsedPriv.type).toBe('ssh-rsa')
    expect(parsedPriv.isPrivateKey()).toBe(true)
    expect(parsedPriv.getPublicSSH().equals(blob)).toBe(true)
  })

  it('RSA 默认 3072 位，且只接受 2048/3072/4096', () => {
    expect(DEFAULT_RSA_BITS).toBe(3072)
    expect([...RSA_KEY_BITS]).toEqual([2048, 3072, 4096])

    const pair = generateKeyPair({ type: 'rsa' })
    expect(pair.type).toBe('rsa')
    const priv = createPrivateKey(pair.privateKey)
    expect(priv.asymmetricKeyDetails?.modulusLength).toBe(3072)
    expect(parsePrivate(pair.privateKey).type).toBe('ssh-rsa')

    for (const bits of [1024, 2050, 8192]) {
      try {
        generateKeyPair({ type: 'rsa', bits })
        throw new Error('应当拒绝 ' + bits)
      } catch (err) {
        expect(err).toBeInstanceOf(AppError)
        expect((err as AppError).code).toBe('BAD_REQUEST')
      }
    }
  })

  it('生成的 ed25519 / RSA 私钥可被 ssh2 Client 用于公钥认证', async () => {
    const hostKey = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
      publicKeyEncoding: { type: 'pkcs1', format: 'pem' },
    }).privateKey

    const acceptedMethods: string[] = []
    const server = new Server({ hostKeys: [hostKey] }, (client) => {
      client.on('authentication', (ctx) => {
        acceptedMethods.push(ctx.method)
        if (ctx.method === 'publickey') ctx.accept()
        else ctx.reject(['publickey'])
      })
      client.on('ready', () => {
        client.end()
      })
      client.on('error', () => {
        /* 测试中忽略 */
      })
    })

    await new Promise<void>((resolve, reject) => {
      server.on('error', reject)
      server.listen(0, '127.0.0.1', () => resolve())
    })
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('无法获取测试服务端端口')

    const connect = (privateKey: string): Promise<void> =>
      new Promise((resolve, reject) => {
        const conn = new Client()
        conn.on('ready', () => {
          conn.end()
          resolve()
        })
        conn.on('error', reject)
        conn.connect({
          host: '127.0.0.1',
          port: address.port,
          username: 'key-test',
          privateKey,
          hostVerifier: () => true,
          readyTimeout: 10_000,
        })
      })

    try {
      await connect(generateKeyPair({ type: 'ed25519', comment: 'client@ed25519' }).privateKey)
      await connect(generateKeyPair({ type: 'rsa', bits: 2048 }).privateKey)
      expect(acceptedMethods.filter((m) => m === 'publickey').length).toBeGreaterThanOrEqual(2)
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})

describe('known_hosts', () => {
  it('splitKnownHostKey 按最后一个冒号拆分，照顾 IPv6 与异常回退', () => {
    expect(splitKnownHostKey('example.com:2222')).toEqual({ host: 'example.com', port: 2222 })
    expect(splitKnownHostKey('10.0.0.1:22')).toEqual({ host: '10.0.0.1', port: 22 })
    expect(splitKnownHostKey('[::1]:2200')).toEqual({ host: '[::1]', port: 2200 })
    expect(splitKnownHostKey('2001:db8::1:22')).toEqual({ host: '2001:db8::1', port: 22 })
    // 无端口 / 非法端口回退到 port=22、host=原串
    expect(splitKnownHostKey('example.com')).toEqual({ host: 'example.com', port: 22 })
    expect(splitKnownHostKey('::1')).toEqual({ host: '::1', port: 22 })
    expect(splitKnownHostKey('host:abc')).toEqual({ host: 'host:abc', port: 22 })
    expect(splitKnownHostKey('host:99999')).toEqual({ host: 'host:99999', port: 22 })
    expect(splitKnownHostKey('host:0')).toEqual({ host: 'host:0', port: 22 })
  })

  it('listKnownHosts 返回 host/port/fingerprint 并按 host 排序', () => {
    const store: KnownHostsStore = {
      listKnownHosts: () => [
        { host: 'b.example.com:2222', fingerprint: 'SHA256:bbb' },
        { host: 'a.example.com:22', fingerprint: 'SHA256:aaa' },
        { host: '[::1]:2200', fingerprint: 'SHA256:ccc' },
      ],
      forgetHostKey: () => false,
    }
    const { hosts } = listKnownHosts(store)
    expect(hosts).toContainEqual({ host: 'b.example.com', port: 2222, fingerprint: 'SHA256:bbb' })
    expect(hosts).toContainEqual({ host: 'a.example.com', port: 22, fingerprint: 'SHA256:aaa' })
    expect(hosts).toContainEqual({ host: '[::1]', port: 2200, fingerprint: 'SHA256:ccc' })
    expect(hosts).toHaveLength(3)
  })

  it('forgetKnownHost 返回是否忘记，端口缺省 22，非法入参抛 BAD_REQUEST', () => {
    const calls: Array<[string, number]> = []
    const existing = new Set(['example.com:22', '10.0.0.1:2222'])
    const store: KnownHostsStore = {
      listKnownHosts: () => [],
      forgetHostKey: (host, port) => {
        calls.push([host, port])
        return existing.delete(`${host}:${port}`)
      },
    }

    expect(forgetKnownHost(store, { host: 'example.com' })).toEqual({ forgotten: true })
    expect(forgetKnownHost(store, { host: 'example.com' })).toEqual({ forgotten: false })
    expect(forgetKnownHost(store, { host: '10.0.0.1', port: 2222 })).toEqual({ forgotten: true })
    expect(calls).toEqual([
      ['example.com', 22],
      ['example.com', 22],
      ['10.0.0.1', 2222],
    ])

    expect(() => forgetKnownHost(store, { host: '  ' })).toThrow(AppError)
    expect(() => forgetKnownHost(store, { host: 'h', port: 0 })).toThrow(AppError)
    expect(() => forgetKnownHost(store, { host: 'h', port: 70000 })).toThrow(AppError)
  })

  it('SshManager 持久化 known hosts，forget 后落盘且重载仍一致', () => {
    const file = join(makeTempDir(), 'known-hosts.json')
    const manager = new SshManager(NOOP_EVENTS, file)
    manager.rememberHostKey('example.com', 2222, 'SHA256:abc')
    manager.rememberHostKey('192.168.1.9', 22, 'SHA256:def')

    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({
      'example.com:2222': 'SHA256:abc',
      '192.168.1.9:22': 'SHA256:def',
    })
    expect(listKnownHosts(manager).hosts).toEqual([
      { host: '192.168.1.9', port: 22, fingerprint: 'SHA256:def' },
      { host: 'example.com', port: 2222, fingerprint: 'SHA256:abc' },
    ])

    expect(forgetKnownHost(manager, { host: 'example.com', port: 2222 })).toEqual({ forgotten: true })
    expect(forgetKnownHost(manager, { host: 'example.com', port: 2222 })).toEqual({ forgotten: false })
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ '192.168.1.9:22': 'SHA256:def' })

    // 重新加载模拟重启后状态
    const reloaded = new SshManager(NOOP_EVENTS, file)
    expect(listKnownHosts(reloaded).hosts).toEqual([
      { host: '192.168.1.9', port: 22, fingerprint: 'SHA256:def' },
    ])
  })
})
