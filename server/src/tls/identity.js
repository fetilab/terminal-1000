// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

/**
 * TLS 服务端长期身份：自签 X.509 证书的生成、载入与指纹。
 *
 * 规范约定
 * - 存放在 `<dataDir>/tls/`：`cert.pem`（0644 可公开）、`key.pem`（**0600**），
 *   目录权限 0700
 * - EC P-256（或 RSA 2048），CN `terminal-1000-sync`，SAN 至少含
 *   `DNS:localhost`、`IP:127.0.0.1`、`IP:::1`，有效期 3650 天
 * - 证书由 openssl CLI 生成（execFileSync），后端保持零 npm 依赖
 * - 指纹：`sha256(DER(cert))` 的 hex 前 16 字节（32 个小写 hex，无空格），
 *   与客户端 `fingerprintOfCert` 完全一致；显示时按 4 字符分组（8 组）
 *
 * 纪律（安全相关）
 * - 私钥文件权限 **0600**，目录 **0700**
 * - 私钥**绝不出现在日志、响应、错误信息里**；CLI 只读 cert.pem
 * - 生成走临时目录再原子 rename，避免断电留下半个文件
 * - CLI 只读，文件不存在时**不自动生成**
 */

import { execFileSync } from 'node:child_process'
import { createHash, randomBytes, X509Certificate } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs'
import { join } from 'node:path'
import { dataDir } from '../util.js'

/** `<dataDir>` 下的 TLS 子目录名 */
export const TLS_DIR = 'tls'

/** 证书/私钥文件名与权限 */
export const CERT_FILE = 'cert.pem'
export const KEY_FILE = 'key.pem'
export const CERT_MODE = 0o644
export const KEY_MODE = 0o600
export const DIR_MODE = 0o700

/** 证书有效期（天） */
export const CERT_DAYS = 3650

/** 证书 CN 与 SAN（必须与客户端约定一致） */
export const CERT_CN = 'terminal-1000-sync'
export const CERT_SAN = 'DNS:localhost,IP:127.0.0.1,IP:::1'

/** TLS 目录路径 */
export function tlsIdentityDir(dir = dataDir()) {
  return join(dir, TLS_DIR)
}

export function certPath(dir = dataDir()) {
  return join(tlsIdentityDir(dir), CERT_FILE)
}

export function keyPath(dir = dataDir()) {
  return join(tlsIdentityDir(dir), KEY_FILE)
}

/**
 * 证书指纹：`sha256(DER(cert))` 的 hex 前 16 字节（32 个小写 hex，无空格）。
 *
 * @param {string | Buffer} certPem 证书 PEM
 * @returns {string} 32 位小写十六进制
 */
export function fingerprintOfCert(certPem) {
  const x509 = new X509Certificate(certPem)
  return createHash('sha256').update(x509.raw).digest('hex').slice(0, 32)
}

/** raw 指纹 → 显示格式（8 组 4 字符，空格分隔） */
export function formatFingerprint(raw) {
  const hex = String(raw ?? '')
    .toLowerCase()
    .replace(/\s+/g, '')
  const groups = hex.match(/.{1,4}/g) ?? []
  return groups.join(' ')
}

/** 确保 TLS 目录存在且权限为 0700 */
function ensureTlsDir(tlsDir) {
  mkdirSync(tlsDir, { recursive: true, mode: DIR_MODE })
  try {
    chmodSync(tlsDir, DIR_MODE)
  } catch {
    /* 部分文件系统不支持 chmod；权限警告会在载入时给出 */
  }
}

/**
 * 用 openssl CLI 生成自签证书（先写临时目录再 rename 到最终路径）。
 *
 * 不直接覆盖最终路径：中途失败/断电不会留下半写状态。
 */
function generateIdentityFiles(dir) {
  const tlsDir = tlsIdentityDir(dir)
  ensureTlsDir(tlsDir)

  const tmpDir = join(tlsDir, `.gen-${process.pid}-${randomBytes(4).toString('hex')}`)
  mkdirSync(tmpDir, { recursive: true, mode: DIR_MODE })
  try {
    chmodSync(tmpDir, DIR_MODE)
  } catch {
    /* ignore */
  }

  const tmpKey = join(tmpDir, KEY_FILE)
  const tmpCert = join(tmpDir, CERT_FILE)

  const args = [
    'req',
    '-x509',
    '-newkey',
    'ec',
    '-pkeyopt',
    'ec_paramgen_curve:prime256v1',
    '-nodes',
    '-sha256',
    '-days',
    String(CERT_DAYS),
    '-subj',
    `/CN=${CERT_CN}`,
    '-addext',
    `subjectAltName=${CERT_SAN}`,
    '-addext',
    'basicConstraints=critical,CA:TRUE',
    '-keyout',
    tmpKey,
    '-out',
    tmpCert,
  ]

  try {
    execFileSync(process.env.T1000_OPENSSL ?? 'openssl', args, {
      cwd: tmpDir,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch (err) {
    const stderr = err && err.stderr ? Buffer.from(err.stderr).toString('utf8').trim() : ''
    const detail = stderr || (err instanceof Error ? err.message : String(err))
    throw new Error(`生成 TLS 自签证书失败（需要 openssl CLI）：${detail}`)
  }

  try {
    // 显式 chmod：openssl 生成的权限受 umask 影响，不能假设。
    chmodSync(tmpKey, KEY_MODE)
    chmodSync(tmpCert, CERT_MODE)
  } catch {
    /* 权限警告会在载入时给出 */
  }

  try {
    // 先落私钥再落公开证书；任一时刻缺失时载入会显式报"不完整"，不会悄悄重建。
    renameSync(tmpKey, join(tlsDir, KEY_FILE))
    renameSync(tmpCert, join(tlsDir, CERT_FILE))
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

/** 读取权限警告（不阻断启动；一个 world-readable 的长期私钥等于把身份送人） */
function permissionWarning(tlsDir) {
  if (process.platform === 'win32') return undefined
  const warnings = []
  try {
    const keyFile = join(tlsDir, KEY_FILE)
    const keyMode = statSync(keyFile).mode & 0o777
    if (keyMode !== KEY_MODE) {
      warnings.push(
        `TLS 私钥权限为 ${keyMode.toString(8)}，建议收紧到 ${KEY_MODE.toString(8)}：chmod ${KEY_MODE.toString(8)} ${keyFile}`,
      )
    }
    const dirMode = statSync(tlsDir).mode & 0o777
    if (dirMode !== DIR_MODE) {
      warnings.push(
        `TLS 目录权限为 ${dirMode.toString(8)}，建议收紧到 ${DIR_MODE.toString(8)}：chmod ${DIR_MODE.toString(8)} ${tlsDir}`,
      )
    }
  } catch {
    /* 读权限失败不阻断启动 */
  }
  return warnings.length > 0 ? warnings.join('；') : undefined
}

/** 从磁盘载入既有身份 */
function loadIdentity(tlsDir) {
  const certFile = join(tlsDir, CERT_FILE)
  const keyFile = join(tlsDir, KEY_FILE)

  let cert
  let key
  try {
    cert = readFileSync(certFile, 'utf8')
    key = readFileSync(keyFile, 'utf8')
  } catch (err) {
    throw new Error(
      `TLS 身份文件读取失败（${tlsDir}）：${err instanceof Error ? err.message : String(err)}`,
    )
  }

  let fingerprint
  try {
    fingerprint = fingerprintOfCert(cert)
  } catch (err) {
    throw new Error(
      `TLS 证书无法解析（${certFile}）：${err instanceof Error ? err.message : String(err)}`,
    )
  }

  return {
    fingerprint,
    cert,
    key,
    // 公开身份文件；私钥路径另见 keyPath
    path: certFile,
    certPath: certFile,
    keyPath: keyFile,
    dir: tlsDir,
    created: false,
    warning: permissionWarning(tlsDir),
  }
}

/**
 * 载入或首次生成 TLS 服务端身份。
 *
 * @param {string} [dir] 数据根目录（测试用临时目录）
 * @returns `{ fingerprint, cert, key, path, certPath, keyPath, dir, created, warning }`
 *   - `fingerprint` 是 raw 32 hex（小写无空格）
 *   - `cert` / `key` 是 PEM 文本
 *   - `created` 表示本次调用是否新生成
 *   - `warning` 非空表示磁盘权限有问题（不阻断启动，但要显式提醒）
 */
export function loadOrCreateIdentity(dir = dataDir()) {
  const tlsDir = tlsIdentityDir(dir)
  const certFile = join(tlsDir, CERT_FILE)
  const keyFile = join(tlsDir, KEY_FILE)

  const hasCert = existsSync(certFile)
  const hasKey = existsSync(keyFile)

  if (!hasCert && !hasKey) {
    generateIdentityFiles(dir)
    const identity = loadIdentity(tlsDir)
    return { ...identity, created: true, warning: permissionWarning(tlsDir) }
  }

  if (!hasCert || !hasKey) {
    throw new Error(
      `TLS 身份文件不完整（${tlsDir}）：${CERT_FILE} 与 ${KEY_FILE} 必须同时存在；不会自动覆盖已有文件`,
    )
  }

  return loadIdentity(tlsDir)
}

/** 只读当前证书指纹；身份不存在时返回 undefined */
export function readIdentityFingerprint(dir = dataDir()) {
  const certFile = certPath(dir)
  if (!existsSync(certFile)) return undefined
  try {
    return fingerprintOfCert(readFileSync(certFile, 'utf8'))
  } catch {
    return undefined
  }
}

// ------------------------------------------------------------------ CLI 入口

/**
 * `node server/src/tls/identity.js --fingerprint`
 *
 * 输出与启动日志一致的显示格式（8 组 4 字符），便于逐字符口述核对。
 *
 * 注意
 * - 只读，只读 `cert.pem`，**绝不打印/读取私钥**
 * - 文件不存在时**不自动生成**：只读查询不应悄悄改变服务端身份
 */
function runCli(argv) {
  const wantsFingerprint = argv.includes('--fingerprint') || argv.includes('--print-fingerprint')

  if (!wantsFingerprint) {
    console.log('用法: node server/src/tls/identity.js --fingerprint')
    console.log('  打印当前 TLS 服务端证书指纹（8 组 4 字符），供带外核对/更新钉扎。')
    console.log('  数据目录由 T1000_DATA_DIR 指定（默认 ./data）。')
    return 0
  }

  const dir = dataDir()
  const certFile = certPath(dir)

  if (!existsSync(certFile)) {
    console.error(`未找到 TLS 证书: ${certFile}`)
    console.error('该实例还没有 TLS 身份（首次启动时会自动生成）。此处不会自动创建 ——')
    console.error('若你原本已有身份却看不到这个文件，说明数据目录不对（检查 T1000_DATA_DIR）。')
    return 1
  }

  let fingerprint
  try {
    fingerprint = fingerprintOfCert(readFileSync(certFile, 'utf8'))
  } catch (err) {
    console.error(
      `证书存在但无法解析: ${certFile}（${err instanceof Error ? err.message : String(err)}）`,
    )
    return 1
  }

  console.log(formatFingerprint(fingerprint))
  return 0
}

// 仅在被直接执行时跑 CLI（被 import 时无副作用）
const invokedDirectly = process.argv[1] && import.meta.url === `file://${process.argv[1]}`
if (invokedDirectly) {
  process.exit(runCli(process.argv.slice(2)))
}
