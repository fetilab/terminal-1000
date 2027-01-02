// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

/**
 * GitHub Releases 更新源：响应解析、通道选择、平台资产选择与 SHA256SUMS 解析。
 *
 * 默认更新源是公开仓库 fetilab/terminal-1000 的 Releases API：
 * - 通道 stable：最新一个非 prerelease、非 draft 的 release
 * - 通道 beta / dev：最新一个非 draft 的 release（含 prerelease）
 * - tag_name 去掉前导 v 作为版本号
 *
 * 这里只做纯解析/选择，不发网络请求（便于单测直接喂 JSON）。
 */

import { z } from 'zod'
import { compareVersions, isAllowedUpdateUrl, type UpdateChannel } from './util'

/** 默认更新源：GitHub Releases API（公开仓库，无需凭证；一次取 20 条足够覆盖各通道） */
export const DEFAULT_UPDATE_SOURCE =
  'https://api.github.com/repos/fetilab/terminal-1000/releases?per_page=20'

export interface UpdateAsset {
  name: string
  /** 资产下载地址（已通过 https 校验） */
  url: string
  size?: number
}

/** 资产文件名必须是纯文件名（不允许路径分隔符/穿越），避免落盘时写到下载目录之外 */
export function isSafeAssetFileName(name: string): boolean {
  if (name === '' || name === '.' || name === '..') return false
  if (name.includes('/') || name.includes('\\') || name.includes('\0')) return false
  return true
}

export interface GithubReleaseEntry {
  version: string
  notes?: string
  url?: string
  publishedAt?: string
  prerelease: boolean
  assets: UpdateAsset[]
}

const githubAssetSchema = z.object({
  name: z.string().min(1),
  browser_download_url: z.string().min(1),
  size: z.number().int().nonnegative().optional(),
})

const githubReleaseSchema = z.object({
  tag_name: z.string().min(1),
  body: z.string().nullable().optional(),
  html_url: z.string().nullable().optional(),
  published_at: z.string().nullable().optional(),
  prerelease: z.boolean().optional(),
  draft: z.boolean().optional(),
  assets: z.array(githubAssetSchema).nullable().optional(),
})

/** 从 tag_name 去掉前导 v（v0.5.10 → 0.5.10） */
export function normalizeTagVersion(tag: string): string {
  return tag.trim().replace(/^v/i, '')
}

/**
 * 解析 GitHub Releases API 响应（release 数组），按通道选出最新一条。
 *
 * 选"最新"先按版本号比较（预发布小于同号正式版），版本相同再按发布时间倒序；
 * 不依赖 API 返回顺序，避免列表顺序变化影响结果。
 *
 * 返回 null 表示响应形状不对或该通道没有可用 release。
 */
export function parseGithubReleases(raw: unknown, channel: UpdateChannel): GithubReleaseEntry | null {
  if (!Array.isArray(raw)) return null
  const candidates: GithubReleaseEntry[] = []
  for (const item of raw) {
    const parsed = githubReleaseSchema.safeParse(item)
    if (!parsed.success) continue
    const r = parsed.data
    if (r.draft === true) continue
    if (channel === 'stable' && r.prerelease === true) continue
    const version = normalizeTagVersion(r.tag_name)
    if (version === '') continue
    const assets: UpdateAsset[] = []
    for (const a of r.assets ?? []) {
      if (!isSafeAssetFileName(a.name)) continue
      // 资产下载地址同样只接受 https（loopback http 仅用于测试/自建源，GitHub 不会返回）
      if (!isAllowedUpdateUrl(a.browser_download_url).ok) continue
      const asset: UpdateAsset = { name: a.name, url: a.browser_download_url }
      if (a.size !== undefined) asset.size = a.size
      assets.push(asset)
    }
    const entry: GithubReleaseEntry = {
      version,
      prerelease: r.prerelease === true,
      assets,
    }
    if (typeof r.body === 'string' && r.body !== '') entry.notes = r.body
    if (typeof r.html_url === 'string' && isAllowedUpdateUrl(r.html_url).ok) entry.url = r.html_url
    if (typeof r.published_at === 'string' && r.published_at !== '') entry.publishedAt = r.published_at
    candidates.push(entry)
  }
  if (candidates.length === 0) return null
  candidates.sort((a, b) => {
    const byVersion = compareVersions(b.version, a.version)
    if (byVersion !== 0) return byVersion
    return (b.publishedAt ?? '').localeCompare(a.publishedAt ?? '')
  })
  return candidates[0] ?? null
}

/** 各架构在资产文件名里的常见写法（用于多资产时消歧） */
const ARCH_ALIASES: Record<string, string[]> = {
  x64: ['x86_64', 'x64', 'amd64'],
  arm64: ['aarch64', 'arm64'],
  ia32: ['i386', 'i686', 'x86'],
  arm: ['armv7l', 'armhf', 'arm'],
}

function pickForArch(list: UpdateAsset[], arch: string): UpdateAsset | undefined {
  const first = list[0]
  if (first === undefined) return undefined
  if (list.length === 1) return first
  const aliases = ARCH_ALIASES[arch.toLowerCase()] ?? [arch.toLowerCase()]
  const matched = list.find((a) => {
    const lower = a.name.toLowerCase()
    return aliases.some((alias) => lower.includes(alias))
  })
  return matched ?? first
}

export interface AssetSelection {
  ok: boolean
  asset?: UpdateAsset
  reason?: string
}

/**
 * 按平台/架构从 release 资产中选安装包：
 * - linux：优先 .AppImage，没有则 .deb
 * - win32：Setup*.exe
 * - 其他平台：明确返回不支持
 */
export function selectDownloadAsset(
  assets: UpdateAsset[],
  platform: string,
  arch: string,
): AssetSelection {
  if (platform === 'linux') {
    const appImages = assets.filter((a) => /\.appimage$/i.test(a.name))
    const debs = assets.filter((a) => /\.deb$/i.test(a.name))
    const chosen = pickForArch(appImages, arch) ?? pickForArch(debs, arch)
    if (chosen !== undefined) return { ok: true, asset: chosen }
    return { ok: false, reason: '该版本没有适用于 Linux 的安装包（.AppImage / .deb）' }
  }
  if (platform === 'win32') {
    const installers = assets.filter((a) => /setup.*\.exe$/i.test(a.name))
    const chosen = pickForArch(installers, arch)
    if (chosen !== undefined) return { ok: true, asset: chosen }
    return { ok: false, reason: '该版本没有适用于 Windows 的安装包（Setup*.exe）' }
  }
  return {
    ok: false,
    reason: `当前平台（${platform}）暂不支持应用内下载安装包，请前往发布页手动下载`,
  }
}

/** 资产名是否是 SHA256SUMS 校验文件（SHA256SUMS.txt 或带版本后缀的同类文件） */
export function isChecksumAssetName(name: string): boolean {
  return /sha256sums/i.test(name)
}

/** 在 release 资产中找校验和文件：优先精确的 SHA256SUMS.txt，否则任意含 sha256sums 的资产 */
export function findChecksumAsset(assets: UpdateAsset[]): UpdateAsset | undefined {
  const candidates = assets.filter((a) => isChecksumAssetName(a.name))
  if (candidates.length === 0) return undefined
  return candidates.find((a) => /^sha256sums\.txt$/i.test(a.name)) ?? candidates[0]
}

/**
 * 解析 SHA256SUMS 文本：每行 `<64位hex>  <文件名>`（兼容 `*文件名`、`./` 前缀与全路径）。
 * 返回 文件名（含 basename）→ 小写 hex 的映射。
 */
export function parseSha256Sums(text: string): Map<string, string> {
  const map = new Map<string, string>()
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line === '' || line.startsWith('#')) continue
    const m = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(line)
    if (m === null) continue
    const hash = (m[1] ?? '').toLowerCase()
    const full = (m[2] ?? '').trim().replace(/^\.\//, '')
    if (full === '') continue
    const base = full.split('/').pop() ?? full
    if (!map.has(base)) map.set(base, hash)
    if (!map.has(full)) map.set(full, hash)
  }
  return map
}
