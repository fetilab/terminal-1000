// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

/**
 * update 域：检查更新 + 下载安装包（带 SHA256 校验）。
 *
 * ## 默认更新源
 * 未设置环境变量 T1000_UPDATE_URL 时，默认读取公开仓库 fetilab/terminal-1000 的
 * GitHub Releases API（stable 取最新正式版，beta/dev 取最新含预发布）。
 * 设置了 T1000_UPDATE_URL 时仍按原有自建清单格式（{channels:{...}} 或扁平 {version,...}）解析。
 *
 * ## 下载（不自动执行/安装）
 * - 按当前平台从最新 release 资产中选择安装包（Linux 优先 .AppImage，其次 .deb；
 *   Windows 选 Setup*.exe；其他平台明确不支持）
 * - 同时取该 release 的 SHA256SUMS 校验文件校验 sha256；校验失败/不一致立即删除临时文件并报错
 * - 流式写入下载目录（app.getPath('downloads')，可注入便于测试），文件名为资产原名
 * - 600MB 上限；失败清理临时文件；**不自动执行/安装**
 *
 * ## 安全约束
 * - **只接受 https**（例外：loopback 上的 http，便于本地/内网自建更新源与测试）。
 *   更新检查会给出"下载并安装"的指引，明文通道等于把这条路径交给中间人。
 * - **不自动执行任何东西**：下载只落盘，不启动安装程序。
 * - 限制响应体大小与超时，避免恶意/异常的超大响应把内存吃满或挂死。
 * - 不输出/记录任何凭证；GitHub 请求只带公开的 User-Agent / Accept 头。
 */

import { createHash, randomBytes } from 'node:crypto'
import { mkdir, open, rename, rm } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import path from 'node:path'
import { app, shell } from 'electron'
import { z } from 'zod'
import { parseInput } from '../../errors'
import { createLogger } from '../../logger'
import { getSettings } from '../settings'
import type { IpcHandler } from '../../ipc/router'
import {
  DEFAULT_UPDATE_SOURCE,
  findChecksumAsset,
  parseGithubReleases,
  parseSha256Sums,
  selectDownloadAsset,
  type GithubReleaseEntry,
  type UpdateAsset,
} from './github'
import { compareVersions, isAllowedUpdateUrl, type UpdateChannel } from './util'

export { compareVersions, isAllowedUpdateUrl } from './util'
export type { UpdateChannel } from './util'
export { DEFAULT_UPDATE_SOURCE } from './github'
export type { GithubReleaseEntry, UpdateAsset } from './github'

const log = createLogger('update')

/** 响应体上限：更新清单是几百字节的 JSON，1MB 已是非常宽松的上限 */
const MAX_MANIFEST_BYTES = 1024 * 1024
/** SHA256SUMS 响应体上限（几十行文本） */
const MAX_CHECKSUM_BYTES = 1024 * 1024
/** 一次检查网络请求的超时 */
const FETCH_TIMEOUT_MS = 10_000
/** 安装包下载空闲超时：超过这么久没收到数据就中止 */
const DOWNLOAD_IDLE_TIMEOUT_MS = 60_000
/** 安装包大小上限：600MB（足够覆盖 Electron 安装包，同时防止写满磁盘） */
const MAX_DOWNLOAD_BYTES = 600 * 1024 * 1024
/** GitHub API 要求带 User-Agent；不包含任何凭证 */
const USER_AGENT = 'terminal-1000-updater'
const GITHUB_ACCEPT = 'application/vnd.github+json'

export interface UpdateCheckResult {
  /** 当前版本 */
  current: string
  /** 更新源里的版本（拿不到为 null） */
  latest: string | null
  hasUpdate: boolean
  channel: UpdateChannel
  notes?: string
  downloadUrl?: string
  publishedAt?: string
  /** 实际使用的更新源 */
  source: string | null
  /** 没拿到结果时的原因（面向用户，可直接显示） */
  reason?: string
  /** 发布页地址（GitHub 为 release 的 html_url） */
  releaseUrl?: string
  /** GitHub release 的资产清单（已过滤为 https 地址） */
  assets?: UpdateAsset[]
  /** 是否为预发布版本 */
  prerelease?: boolean
}

export interface UpdateDownloadResult {
  /** 是否下载成功并通过校验 */
  ok: boolean
  /** 保存到本地的安装包路径（成功时） */
  path?: string
  bytes?: number
  sha256?: string
  /** 是否通过 SHA256SUMS 校验（成功恒为 true） */
  verified: boolean
  releaseUrl?: string
  version?: string
  /** 选中的资产文件名 */
  asset?: string
  /** 失败原因（面向用户，可直接显示） */
  reason?: string
}

export type UpdateFetch = (url: string, init: RequestInit) => Promise<Response>

/**
 * 可注入的运行期依赖（便于单测不依赖 Electron：app.getPath('downloads') 在 node 单测里不可用）。
 */
export interface UpdateRuntime {
  fetch: UpdateFetch
  getVersion: () => string
  getDownloadsDir: () => string
  openExternal: (url: string) => Promise<void>
  platform: string
  arch: string
  downloadIdleTimeoutMs: number
  maxDownloadBytes: number
}

const DEFAULT_RUNTIME: UpdateRuntime = {
  fetch: (url, init) => globalThis.fetch(url, init),
  getVersion: () => app.getVersion(),
  getDownloadsDir: () => app.getPath('downloads'),
  openExternal: (url) => shell.openExternal(url),
  platform: process.platform,
  arch: process.arch,
  downloadIdleTimeoutMs: DOWNLOAD_IDLE_TIMEOUT_MS,
  maxDownloadBytes: MAX_DOWNLOAD_BYTES,
}

let runtime: UpdateRuntime = { ...DEFAULT_RUNTIME }

/** 覆盖运行期依赖（测试或特殊运行环境用；只传要覆盖的字段） */
export function configureUpdateRuntime(patch: Partial<UpdateRuntime>): void {
  runtime = { ...runtime, ...patch }
}

/** 恢复默认运行期依赖（测试 afterEach 用） */
export function resetUpdateRuntime(): void {
  runtime = { ...DEFAULT_RUNTIME }
}

export interface UpdateSourceConfig {
  url: string
  /** github = GitHub Releases API；manifest = 环境变量指定的自建清单 */
  kind: 'github' | 'manifest'
}

/**
 * 解析当前更新源。
 *
 * 优先取环境变量 `T1000_UPDATE_URL`（自建源与测试，沿用原有 manifest 逻辑），
 * 否则使用默认 GitHub Releases API（公开仓库 fetilab/terminal-1000）。
 */
export function resolveUpdateSourceConfig(): UpdateSourceConfig {
  const fromEnv = process.env.T1000_UPDATE_URL
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') {
    return { url: fromEnv.trim(), kind: 'manifest' }
  }
  return { url: DEFAULT_UPDATE_SOURCE, kind: 'github' }
}

/** 当前更新源地址（向后兼容：保留 string | null 签名，现在总是有默认源） */
export function resolveUpdateSource(): string | null {
  return resolveUpdateSourceConfig().url
}

const channelEntrySchema = z.object({
  version: z.string().min(1),
  notes: z.string().optional(),
  url: z.string().optional(),
  publishedAt: z.string().optional(),
})

/**
 * 解析自建更新清单。
 *
 * 支持两种常见形状，减少自建源的适配成本：
 * - `{ channels: { stable: {...}, beta: {...} } }`
 * - 扁平 `{ version, notes, url }`（视为当前通道）
 */
export function parseManifest(
  raw: unknown,
  channel: UpdateChannel,
): { version: string; notes?: string; url?: string; publishedAt?: string } | null {
  if (raw === null || typeof raw !== 'object') return null
  const obj = raw as Record<string, unknown>

  const channels = obj['channels']
  if (channels !== null && typeof channels === 'object') {
    const entry = (channels as Record<string, unknown>)[channel]
    const parsed = channelEntrySchema.safeParse(entry)
    if (!parsed.success) return null
    const out: { version: string; notes?: string; url?: string; publishedAt?: string } = {
      version: parsed.data.version,
    }
    if (parsed.data.notes !== undefined) out.notes = parsed.data.notes
    if (parsed.data.url !== undefined) out.url = parsed.data.url
    if (parsed.data.publishedAt !== undefined) out.publishedAt = parsed.data.publishedAt
    return out
  }

  const flat = channelEntrySchema.safeParse(obj)
  if (!flat.success) return null
  const out: { version: string; notes?: string; url?: string; publishedAt?: string } = {
    version: flat.data.version,
  }
  if (flat.data.notes !== undefined) out.notes = flat.data.notes
  if (flat.data.url !== undefined) out.url = flat.data.url
  if (flat.data.publishedAt !== undefined) out.publishedAt = flat.data.publishedAt
  return out
}

/** 最近一次检查结果（缓存给界面展示；不持久化，避免"上次检查"看起来像"刚刚检查"） */
let lastResult: UpdateCheckResult | null = null

export function getLastUpdateResult(): UpdateCheckResult | null {
  return lastResult
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${bytes} B`
}

function describeHttpError(res: Response, kind: 'github' | 'manifest' | 'download'): Error {
  const status = res.status
  if (kind === 'download') return new Error(`下载源返回 HTTP ${status}`)
  if (kind === 'github') {
    const remaining = res.headers.get('x-ratelimit-remaining')
    if (status === 403 && remaining === '0') {
      const reset = res.headers.get('x-ratelimit-reset')
      const resetMs = reset !== null && /^\d+$/.test(reset) ? Number(reset) * 1000 : null
      const when =
        resetMs !== null && Number.isFinite(resetMs)
          ? `，约 ${new Date(resetMs).toISOString()} 重置`
          : ''
      return new Error(`GitHub API 速率限制（HTTP 403${when}）`)
    }
    if (status === 403) return new Error('GitHub API 拒绝访问（HTTP 403，可能触发了速率限制）')
    if (status === 404) return new Error('GitHub 仓库或发布信息不存在（HTTP 404）')
    if (status >= 500) return new Error(`GitHub API 暂时不可用（HTTP ${status}）`)
    return new Error(`GitHub API 返回 HTTP ${status}`)
  }
  return new Error(`更新源返回 HTTP ${status}`)
}

async function fetchWithTimeout(
  url: string,
  headers: Record<string, string>,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await runtime.fetch(url, { signal: controller.signal, headers, redirect: 'follow' })
  } catch (err) {
    if (controller.signal.aborted) throw new Error(`请求超时（${timeoutMs}ms）`)
    throw err
  } finally {
    clearTimeout(timer)
  }
}

async function readTextLimited(res: Response, maxBytes: number, what: string): Promise<string> {
  const lenHeader = res.headers.get('content-length')
  if (lenHeader !== null) {
    const len = Number(lenHeader)
    if (Number.isFinite(len) && len > maxBytes) throw new Error(`${what}异常大，已拒绝解析`)
  }
  const text = await res.text()
  if (Buffer.byteLength(text, 'utf8') > maxBytes) throw new Error(`${what}异常大，已拒绝解析`)
  return text
}

async function fetchGithubRelease(source: string, channel: UpdateChannel): Promise<GithubReleaseEntry> {
  const res = await fetchWithTimeout(
    source,
    {
      accept: GITHUB_ACCEPT,
      'user-agent': USER_AGENT,
      'x-github-api-version': '2022-11-28',
    },
    FETCH_TIMEOUT_MS,
  )
  if (!res.ok) throw describeHttpError(res, 'github')
  const text = await readTextLimited(res, MAX_MANIFEST_BYTES, '更新清单')
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    throw new Error('更新源返回的不是合法 JSON')
  }
  const release = parseGithubReleases(raw, channel)
  if (release === null) throw new Error(`GitHub Releases 中没有适用于 ${channel} 通道的发布版本`)
  return release
}

/**
 * 执行一次检查。
 *
 * @param channel 更新通道
 */
export async function checkForUpdate(channel: UpdateChannel): Promise<UpdateCheckResult> {
  const current = runtime.getVersion()
  const { url: source, kind } = resolveUpdateSourceConfig()

  const allowed = isAllowedUpdateUrl(source)
  if (!allowed.ok) {
    const result: UpdateCheckResult = {
      current,
      latest: null,
      hasUpdate: false,
      channel,
      source,
      reason: `更新源不可用：${allowed.reason ?? '地址不合法'}`,
    }
    lastResult = result
    return result
  }

  try {
    let entry: {
      version: string
      notes?: string
      url?: string
      publishedAt?: string
      assets?: UpdateAsset[]
      prerelease?: boolean
    }
    if (kind === 'github') {
      entry = await fetchGithubRelease(source, channel)
    } else {
      const res = await fetchWithTimeout(
        source,
        { accept: 'application/json', 'user-agent': USER_AGENT },
        FETCH_TIMEOUT_MS,
      )
      if (!res.ok) throw describeHttpError(res, kind)
      const text = await readTextLimited(res, MAX_MANIFEST_BYTES, '更新清单')
      let raw: unknown
      try {
        raw = JSON.parse(text)
      } catch {
        throw new Error('更新源返回的不是合法 JSON')
      }
      const manifest = parseManifest(raw, channel)
      if (manifest === null) {
        throw new Error('更新清单格式无法识别（需要 {channels:{...}} 或 {version,...}）')
      }
      entry = manifest
    }

    // 更新源里的下载地址同样要过 https 检查：否则"检查"这一环是安全的，
    // "点下载"那一环却把用户送到明文地址 —— 等于白做。
    const safeUrl =
      entry.url !== undefined && isAllowedUpdateUrl(entry.url).ok ? entry.url : undefined

    const hasUpdate = compareVersions(entry.version, current) > 0
    const result: UpdateCheckResult = {
      current,
      latest: entry.version,
      hasUpdate,
      channel,
      source,
    }
    if (entry.notes !== undefined) result.notes = entry.notes
    if (safeUrl !== undefined) result.downloadUrl = safeUrl
    else if (kind === 'github' && entry.assets !== undefined && entry.assets.length > 0) {
      const firstAsset = entry.assets[0]
      if (firstAsset !== undefined) result.downloadUrl = firstAsset.url
    }
    if (entry.publishedAt !== undefined) result.publishedAt = entry.publishedAt
    if (kind === 'github') {
      if (entry.url !== undefined) result.releaseUrl = entry.url
      if (entry.assets !== undefined) result.assets = entry.assets
      if (entry.prerelease === true) result.prerelease = true
    }

    lastResult = result
    log.info(`检查更新完成：当前 ${current} / 最新 ${entry.version}（${channel}），有更新=${hasUpdate}`)
    return result
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    const result: UpdateCheckResult = {
      current,
      latest: null,
      hasUpdate: false,
      channel,
      source,
      // 失败**不能**当成"已是最新"：那会让用户以为一切正常
      reason: `检查更新失败：${message}`,
    }
    lastResult = result
    log.warn('检查更新失败', err)
    return result
  }
}

async function* responseChunks(res: Response): AsyncGenerator<Uint8Array> {
  const body = res.body
  if (body !== null && typeof body.getReader === 'function') {
    const reader = body.getReader()
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) return
        if (value !== undefined) yield value
      }
    } finally {
      try {
        reader.releaseLock()
      } catch {
        /* 已释放 */
      }
    }
  }
  if (typeof res.arrayBuffer === 'function') {
    const buf = await res.arrayBuffer()
    if (buf.byteLength > 0) yield new Uint8Array(buf)
    return
  }
  const text = await res.text()
  if (text.length > 0) yield new TextEncoder().encode(text)
}

async function downloadToFile(
  url: string,
  filePath: string,
  maxBytes: number,
): Promise<{ bytes: number; sha256: string }> {
  if (!isAllowedUpdateUrl(url).ok) throw new Error('安装包下载地址不是允许的 https 地址')
  const controller = new AbortController()
  let idleTimer: ReturnType<typeof setTimeout> | undefined
  let timedOut = false
  const armIdle = (): void => {
    if (idleTimer !== undefined) clearTimeout(idleTimer)
    idleTimer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, runtime.downloadIdleTimeoutMs)
  }
  armIdle()
  let handle: FileHandle | undefined
  try {
    const res = await runtime.fetch(url, {
      signal: controller.signal,
      headers: { 'user-agent': USER_AGENT, accept: 'application/octet-stream, */*' },
      redirect: 'follow',
    })
    if (!res.ok) throw describeHttpError(res, 'download')
    const lenHeader = res.headers.get('content-length')
    if (lenHeader !== null) {
      const len = Number(lenHeader)
      if (Number.isFinite(len) && len > maxBytes) {
        throw new Error(`安装包过大（${formatBytes(len)}），超过上限 ${formatBytes(maxBytes)}`)
      }
    }
    const fh = await open(filePath, 'w')
    handle = fh
    const hash = createHash('sha256')
    let bytes = 0
    for await (const chunk of responseChunks(res)) {
      armIdle()
      bytes += chunk.byteLength
      if (bytes > maxBytes) {
        controller.abort()
        throw new Error(`安装包超过大小上限（${formatBytes(maxBytes)}），已中止下载`)
      }
      hash.update(chunk)
      let offset = 0
      while (offset < chunk.byteLength) {
        const { bytesWritten } = await fh.write(chunk, offset, chunk.byteLength - offset)
        if (bytesWritten <= 0) throw new Error('写入下载文件失败')
        offset += bytesWritten
      }
    }
    await fh.close()
    handle = undefined
    return { bytes, sha256: hash.digest('hex') }
  } catch (err) {
    if (timedOut) throw new Error(`下载超时（${runtime.downloadIdleTimeoutMs}ms 无数据）`)
    throw err
  } finally {
    if (idleTimer !== undefined) clearTimeout(idleTimer)
    if (handle !== undefined) await handle.close().catch(() => {})
  }
}

async function fetchExpectedSha256(
  checksumAsset: UpdateAsset,
  assetName: string,
): Promise<{ ok: true; hash: string } | { ok: false; reason: string }> {
  const res = await fetchWithTimeout(
    checksumAsset.url,
    { accept: 'text/plain, */*', 'user-agent': USER_AGENT },
    FETCH_TIMEOUT_MS,
  )
  if (!res.ok) {
    return {
      ok: false,
      reason: `下载 ${checksumAsset.name} 失败：${describeHttpError(res, 'download').message}`,
    }
  }
  const text = await readTextLimited(res, MAX_CHECKSUM_BYTES, checksumAsset.name)
  const sums = parseSha256Sums(text)
  const hash = sums.get(assetName)
  if (hash === undefined) {
    return { ok: false, reason: `${checksumAsset.name} 中没有 ${assetName} 的 SHA-256 记录` }
  }
  return { ok: true, hash }
}

/**
 * 下载当前平台对应的安装包并校验 SHA256SUMS。
 *
 * 失败时返回 `{ ok: false, verified: false, reason }`（与检查更新的 reason 风格一致，
 * IPC 调用方可直接展示）；校验失败/不一致会先删除临时文件再返回。
 * 成功时安装包保存在下载目录，**不自动执行/安装**。
 */
export async function downloadUpdate(channel: UpdateChannel): Promise<UpdateDownloadResult> {
  const { url: source, kind } = resolveUpdateSourceConfig()
  if (kind !== 'github') {
    return {
      ok: false,
      verified: false,
      reason: '当前更新源不是 GitHub Releases，暂不支持应用内下载；请用系统浏览器打开下载页手动下载',
    }
  }
  const allowed = isAllowedUpdateUrl(source)
  if (!allowed.ok) {
    return { ok: false, verified: false, reason: `更新源不可用：${allowed.reason ?? '地址不合法'}` }
  }

  try {
    const release = await fetchGithubRelease(source, channel)
    const extra: Partial<UpdateDownloadResult> = { version: release.version }
    if (release.url !== undefined) extra.releaseUrl = release.url

    const selection = selectDownloadAsset(release.assets, runtime.platform, runtime.arch)
    if (!selection.ok || selection.asset === undefined) {
      return {
        ok: false,
        verified: false,
        reason: selection.reason ?? '该版本没有适用于当前平台的安装包',
        ...extra,
      }
    }
    const asset = selection.asset

    const checksumAsset = findChecksumAsset(release.assets)
    if (checksumAsset === undefined) {
      return {
        ok: false,
        verified: false,
        reason: `该版本未提供 SHA256SUMS 校验文件，拒绝下载（无法校验 ${asset.name}）`,
        asset: asset.name,
        ...extra,
      }
    }
    const expected = await fetchExpectedSha256(checksumAsset, asset.name)
    if (!expected.ok) {
      return { ok: false, verified: false, reason: expected.reason, asset: asset.name, ...extra }
    }
    if (asset.size !== undefined && asset.size > runtime.maxDownloadBytes) {
      return {
        ok: false,
        verified: false,
        reason: `安装包过大（${formatBytes(asset.size)}），超过上限 ${formatBytes(runtime.maxDownloadBytes)}`,
        asset: asset.name,
        ...extra,
      }
    }

    const dir = runtime.getDownloadsDir()
    await mkdir(dir, { recursive: true })
    const finalPath = path.join(dir, asset.name)
    const tempPath = path.join(
      dir,
      `.${asset.name}.${process.pid}.${randomBytes(6).toString('hex')}.part`,
    )
    let tempCreated = false
    try {
      tempCreated = true
      const downloaded = await downloadToFile(asset.url, tempPath, runtime.maxDownloadBytes)
      if (downloaded.sha256 !== expected.hash) {
        throw new Error(
          `SHA-256 校验失败：期望 ${expected.hash}，实际 ${downloaded.sha256}（已删除下载的临时文件）`,
        )
      }
      // 覆盖同名旧文件（不询问，简单可靠）；先删再 rename 以兼容 Windows
      await rm(finalPath, { force: true })
      await rename(tempPath, finalPath)
      tempCreated = false
      const result: UpdateDownloadResult = {
        ok: true,
        path: finalPath,
        bytes: downloaded.bytes,
        sha256: downloaded.sha256,
        verified: true,
        asset: asset.name,
        ...extra,
      }
      log.info(`更新安装包已下载并通过 SHA-256 校验：${asset.name}（${downloaded.bytes} 字节）`)
      return result
    } catch (err) {
      if (tempCreated) await rm(tempPath, { force: true }).catch(() => {})
      throw err
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    log.warn('下载更新安装包失败', err)
    return { ok: false, verified: false, reason: `下载更新失败：${message}` }
  }
}

function currentUpdateChannel(): UpdateChannel {
  try {
    const ch = getSettings().app?.updateChannel
    if (ch === 'stable' || ch === 'beta' || ch === 'dev') return ch
  } catch {
    /* 设置读不到就用默认通道 */
  }
  return 'stable'
}

/** 启动时按设置自动检查（有新版本时由界面提示；不发静默下载） */
export function scheduleStartupCheck(): void {
  setTimeout(() => {
    try {
      const settings = getSettings()
      if (settings.app?.autoCheckUpdate === false) return
      void checkForUpdate(currentUpdateChannel())
    } catch (err) {
      log.warn('启动检查更新失败', err)
    }
  }, 8_000).unref?.()
}

// ── IPC ─────────────────────────────────────────────

const checkSchema = z.object({ channel: z.enum(['stable', 'beta', 'dev']).optional() })
const openSchema = z.object({ url: z.string().min(1) })

export const updateHandlers: Record<string, IpcHandler> = {
  /** 当前版本与上次检查结果（不发网络请求） */
  getInfo: () => {
    return { current: runtime.getVersion(), channel: currentUpdateChannel(), last: lastResult }
  },

  /** 主动检查更新（走网络） */
  check: async (payload) => {
    const { channel } = parseInput(checkSchema, payload ?? {})
    return checkForUpdate(channel ?? currentUpdateChannel())
  },

  /** 用系统浏览器打开下载页（不自动下载/安装） */
  openDownload: async (payload) => {
    const { url } = parseInput(openSchema, payload)
    const allowed = isAllowedUpdateUrl(url)
    if (!allowed.ok) throw new Error(allowed.reason ?? '地址不被允许')
    await runtime.openExternal(url)
    return { opened: true }
  },

  /** 下载当前平台对应的安装包并校验 SHA256SUMS（保存到下载目录，不自动安装） */
  download: async (payload) => {
    const { channel } = parseInput(checkSchema, payload ?? {})
    return downloadUpdate(channel ?? currentUpdateChannel())
  },
}
