// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

/**
 * 更新检查与下载的测试。
 *
 * 这里最要紧的是 **`isAllowedUpdateUrl`：它是安全边界** ——
 * 判断错了就等于给用户开了一条明文更新通道（"检查"是安全的、"点下载"却被送到 http，
 * 那这一环等于白做）。所以 https / 非 loopback http 的组合要逐个钉住。
 *
 * 检查/下载测试一律注入假 fetch 与临时下载目录，**绝不访问真实网络或真实用户目录**。
 */

import { createHash } from 'node:crypto'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  DEFAULT_UPDATE_SOURCE,
  checkForUpdate,
  compareVersions,
  configureUpdateRuntime,
  downloadUpdate,
  isAllowedUpdateUrl,
  parseManifest,
  resetUpdateRuntime,
  resolveUpdateSource,
  resolveUpdateSourceConfig,
  updateHandlers,
  type UpdateFetch,
  type UpdateRuntime,
} from './index'
import {
  findChecksumAsset,
  normalizeTagVersion,
  parseGithubReleases,
  parseSha256Sums,
  selectDownloadAsset,
} from './github'

const REPO = 'https://github.com/fetilab/terminal-1000'
const originalUpdateUrl = process.env.T1000_UPDATE_URL

const tempDirs: string[] = []

beforeEach(() => {
  delete process.env.T1000_UPDATE_URL
  resetUpdateRuntime()
})

afterEach(async () => {
  resetUpdateRuntime()
  if (originalUpdateUrl === undefined) delete process.env.T1000_UPDATE_URL
  else process.env.T1000_UPDATE_URL = originalUpdateUrl
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) await rm(dir, { recursive: true, force: true })
  }
})

describe('compareVersions 版本比较', () => {
  it('按数字段比较，而不是字符串比较', () => {
    // 字符串比较会得出 "0.10.0" < "0.9.0" 的错误结论
    expect(compareVersions('0.10.0', '0.9.0')).toBeGreaterThan(0)
    expect(compareVersions('1.0.0', '0.99.99')).toBeGreaterThan(0)
    expect(compareVersions('0.1.0', '0.1.0')).toBe(0)
  })

  it('段数不同时缺位按 0 处理', () => {
    expect(compareVersions('1.2', '1.2.0')).toBe(0)
    expect(compareVersions('1.2.1', '1.2')).toBeGreaterThan(0)
  })

  it('★ 预发布版本小于同号正式版（0.2.0-beta < 0.2.0）', () => {
    expect(compareVersions('0.2.0-beta', '0.2.0')).toBeLessThan(0)
    expect(compareVersions('0.2.0', '0.2.0-beta')).toBeGreaterThan(0)
    // 但预发布版本仍**大于**更早的正式版
    expect(compareVersions('0.2.0-beta', '0.1.9')).toBeGreaterThan(0)
  })

  it('容忍前缀 v 与空白（更新源写法不统一）', () => {
    expect(compareVersions('v1.0.0', '1.0.0')).toBe(0)
    expect(compareVersions(' 1.0.0 ', '1.0.0')).toBe(0)
  })

  it('非法段按 0 处理而不是抛错（畸形清单不该让检查崩掉）', () => {
    expect(compareVersions('1.x.0', '1.0.0')).toBe(0)
  })
})

describe('isAllowedUpdateUrl 安全边界', () => {
  it('https 一律允许', () => {
    expect(isAllowedUpdateUrl('https://example.com/update.json').ok).toBe(true)
  })

  it('★ 非 loopback 的 http 一律拒绝（明文更新通道）', () => {
    for (const u of [
      'http://example.com/update.json',
      'http://192.0.2.10/update.json',
      'http://10.0.0.1/x.json',
    ]) {
      const r = isAllowedUpdateUrl(u)
      expect(r.ok, `${u} 不应被允许`).toBe(false)
      expect(r.reason).toMatch(/https/)
    }
  })

  it('loopback 上的 http 允许（本地/内网自建源与测试）', () => {
    for (const u of [
      'http://127.0.0.1:8080/update.json',
      'http://localhost/update.json',
      'http://[::1]:9000/update.json',
    ]) {
      expect(isAllowedUpdateUrl(u).ok, `${u} 应被允许`).toBe(true)
    }
  })

  it('非 http(s) 协议一律拒绝（file: 读本地文件、其它协议等）', () => {
    for (const u of ['file:///etc/passwd', 'ftp://x/y', 'data:text/plain,x']) {
      expect(isAllowedUpdateUrl(u).ok, `${u} 不应被允许`).toBe(false)
    }
  })

  it('非法 URL 返回可读原因而不是抛错', () => {
    const r = isAllowedUpdateUrl('not a url')
    expect(r.ok).toBe(false)
    expect(r.reason).toBeTruthy()
  })

  it('★ 不能靠伪装绕过：http + 形似本地的主机名仍要拒', () => {
    // 域名以 localhost 开头、但不是 loopback 地址
    expect(isAllowedUpdateUrl('http://localhost.evil.com/x.json').ok).toBe(false)
    // 127.x 只有 127.0.0.1 是 loopback（这里按主机名精确匹配，不做网段推断）
    expect(isAllowedUpdateUrl('http://127.0.0.2/x.json').ok).toBe(false)
  })
})

describe('parseManifest 清单解析', () => {
  it('支持 channels 形状（按通道取）', () => {
    const raw = {
      channels: {
        stable: { version: '1.0.0', notes: '稳定版说明', url: 'https://x/1.0.0' },
        beta: { version: '1.1.0-beta.1', notes: '测试版说明' },
      },
    }
    expect(parseManifest(raw, 'stable')?.version).toBe('1.0.0')
    expect(parseManifest(raw, 'beta')?.version).toBe('1.1.0-beta.1')
    expect(parseManifest(raw, 'stable')?.notes).toBe('稳定版说明')
  })

  it('支持扁平形状（视为当前通道）', () => {
    expect(parseManifest({ version: '2.0.0', url: 'https://x/2.0.0' }, 'dev')?.version).toBe('2.0.0')
  })

  it('通道在清单里不存在时返回 null（不是"已是最新"）', () => {
    expect(parseManifest({ channels: { stable: { version: '1.0.0' } } }, 'beta')).toBeNull()
  })

  it('缺少 version 或形状不对时返回 null', () => {
    expect(parseManifest({ channels: { stable: {} } }, 'stable')).toBeNull()
    expect(parseManifest({ notes: '只有说明' }, 'stable')).toBeNull()
    expect(parseManifest(null, 'stable')).toBeNull()
    expect(parseManifest('字符串', 'stable')).toBeNull()
    expect(parseManifest([], 'stable')).toBeNull()
  })

  it('可选字段缺失时不报错（只有 version 也算合法清单）', () => {
    const r = parseManifest({ version: '1.0.0' }, 'stable')
    expect(r?.version).toBe('1.0.0')
    expect(r?.url).toBeUndefined()
    expect(r?.notes).toBeUndefined()
  })
})

// ── 测试工具 ─────────────────────────────────────────

interface FetchCall {
  url: string
  init: RequestInit
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })
}

function mockFetch(
  handler: (url: string, init: RequestInit) => Response | Promise<Response>,
): { fn: UpdateFetch; calls: FetchCall[] } {
  const calls: FetchCall[] = []
  const fn: UpdateFetch = async (url, init) => {
    calls.push({ url, init })
    return handler(url, init)
  }
  return { fn, calls }
}

function installRuntime(fetchImpl: UpdateFetch, patch: Partial<UpdateRuntime> = {}): void {
  configureUpdateRuntime({
    fetch: fetchImpl,
    getVersion: () => '0.5.9',
    getDownloadsDir: () => tmpdir(),
    platform: 'linux',
    arch: 'x64',
    ...patch,
  })
}

interface ReleaseFixtureOptions {
  tag: string
  prerelease?: boolean
  draft?: boolean
  body?: string | null
  publishedAt?: string
  assets?: Array<{ name: string; size?: number }>
}

function makeRelease(opts: ReleaseFixtureOptions) {
  const tag = opts.tag
  const assets = (opts.assets ?? []).map((a) => {
    const out: { name: string; browser_download_url: string; size?: number } = {
      name: a.name,
      browser_download_url: `${REPO}/releases/download/${tag}/${a.name}`,
    }
    if (a.size !== undefined) out.size = a.size
    return out
  })
  return {
    tag_name: tag,
    name: tag,
    body: opts.body === undefined ? `notes for ${tag}` : opts.body,
    html_url: `${REPO}/releases/tag/${tag}`,
    published_at: opts.publishedAt ?? '2026-01-01T00:00:00Z',
    prerelease: opts.prerelease ?? false,
    draft: opts.draft ?? false,
    assets,
  }
}

const STABLE_ASSETS = [
  { name: 'terminal-1000-0.5.10.AppImage', size: 1200 },
  { name: 'terminal-1000_0.5.10_amd64.deb', size: 1100 },
  { name: 'terminal-1000.Setup.0.5.10.exe', size: 1000 },
  { name: 'SHA256SUMS.txt', size: 200 },
]

function standardReleases() {
  return [
    makeRelease({
      tag: 'v0.6.0-beta.1',
      prerelease: true,
      body: 'beta notes',
      publishedAt: '2026-01-02T00:00:00Z',
      assets: [{ name: 'terminal-1000-0.6.0-beta.1.AppImage' }, { name: 'SHA256SUMS.txt' }],
    }),
    makeRelease({
      tag: 'v0.5.10',
      body: 'stable notes',
      publishedAt: '2026-01-01T00:00:00Z',
      assets: STABLE_ASSETS,
    }),
    makeRelease({
      tag: 'v0.5.9',
      body: 'old notes',
      publishedAt: '2025-12-01T00:00:00Z',
      assets: [{ name: 'terminal-1000-0.5.9.AppImage' }],
    }),
    makeRelease({
      tag: 'v0.7.0',
      draft: true,
      body: 'draft notes',
      publishedAt: '2026-01-03T00:00:00Z',
      assets: [{ name: 'terminal-1000-0.7.0.AppImage' }],
    }),
  ]
}

describe('默认更新源（GitHub Releases）', () => {
  it('未设置 T1000_UPDATE_URL 时默认使用 GitHub Releases API', () => {
    expect(resolveUpdateSource()).toBe(DEFAULT_UPDATE_SOURCE)
    expect(resolveUpdateSourceConfig()).toEqual({ url: DEFAULT_UPDATE_SOURCE, kind: 'github' })
    expect(DEFAULT_UPDATE_SOURCE).toBe(
      'https://api.github.com/repos/fetilab/terminal-1000/releases?per_page=20',
    )
  })

  it('stable 取最新非 prerelease 非 draft，tag_name 去掉前导 v', async () => {
    const m = mockFetch(() => jsonResponse(standardReleases()))
    installRuntime(m.fn)
    const r = await checkForUpdate('stable')
    expect(r.latest).toBe('0.5.10')
    expect(r.hasUpdate).toBe(true) // 0.5.9 -> 0.5.10
    expect(r.current).toBe('0.5.9')
    expect(r.channel).toBe('stable')
    expect(r.notes).toBe('stable notes')
    expect(r.downloadUrl).toBe(`${REPO}/releases/tag/v0.5.10`)
    expect(r.releaseUrl).toBe(`${REPO}/releases/tag/v0.5.10`)
    expect(r.publishedAt).toBe('2026-01-01T00:00:00Z')
    expect(r.assets?.map((a) => a.name)).toContain('terminal-1000-0.5.10.AppImage')
    expect(r.source).toBe(DEFAULT_UPDATE_SOURCE)
    // 请求头：GitHub API 要求 User-Agent 与 Accept；不携带凭证
    const headers = m.calls[0]?.init.headers as Record<string, string>
    expect(headers['user-agent']).toBeTruthy()
    expect(headers['accept']).toBe('application/vnd.github+json')
    const headerText = JSON.stringify(headers).toLowerCase()
    expect(headerText).not.toContain('authorization')
    expect(headerText).not.toContain('token')
  })

  it('beta/dev 取最新（含 prerelease，仍排除 draft）', async () => {
    const m = mockFetch(() => jsonResponse(standardReleases()))
    installRuntime(m.fn)
    const beta = await checkForUpdate('beta')
    expect(beta.latest).toBe('0.6.0-beta.1')
    expect(beta.prerelease).toBe(true)
    expect(beta.notes).toBe('beta notes')
    expect(beta.downloadUrl).toBe(`${REPO}/releases/tag/v0.6.0-beta.1`)
    const dev = await checkForUpdate('dev')
    expect(dev.latest).toBe('0.6.0-beta.1')
    expect(dev.channel).toBe('dev')
  })

  it('没有可用 release 时返回 reason 而不是"已是最新"', async () => {
    const m = mockFetch(() => jsonResponse([makeRelease({ tag: 'v0.7.0', draft: true })]))
    installRuntime(m.fn)
    const r = await checkForUpdate('stable')
    expect(r.latest).toBeNull()
    expect(r.hasUpdate).toBe(false)
    expect(r.reason).toMatch(/没有适用于 stable 通道/)
  })

  it('tag_name 前导 v 规范化', () => {
    expect(normalizeTagVersion('v0.5.10')).toBe('0.5.10')
    expect(normalizeTagVersion('V1.2.3')).toBe('1.2.3')
    expect(normalizeTagVersion('0.5.10')).toBe('0.5.10')
  })

  it('parseGithubReleases 过滤 draft、按通道过滤 prerelease、丢弃非 https 资产', () => {
    const raw = [
      makeRelease({ tag: 'v0.5.10', assets: [{ name: 'a.AppImage' }] }),
      {
        ...makeRelease({ tag: 'v0.5.11', prerelease: true }),
        assets: [
          { name: 'evil.exe', browser_download_url: 'http://evil.example.com/x.exe' },
          { name: 'ok.AppImage', browser_download_url: 'https://github.com/x/ok.AppImage' },
        ],
      },
    ]
    const stable = parseGithubReleases(raw, 'stable')
    expect(stable?.version).toBe('0.5.10')
    const beta = parseGithubReleases(raw, 'beta')
    expect(beta?.version).toBe('0.5.11')
    expect(beta?.assets.map((a) => a.name)).toEqual(['ok.AppImage'])
  })

  it('parseGithubReleases 不依赖数组顺序，按版本号选最新', () => {
    const raw = [
      makeRelease({ tag: 'v0.5.9' }),
      makeRelease({ tag: 'v0.5.10' }),
      makeRelease({ tag: 'v0.5.8' }),
    ]
    expect(parseGithubReleases(raw, 'stable')?.version).toBe('0.5.10')
  })

  it('parseGithubReleases 形状不对时返回 null', () => {
    expect(parseGithubReleases({}, 'stable')).toBeNull()
    expect(parseGithubReleases('x', 'stable')).toBeNull()
    expect(parseGithubReleases([{ nope: 1 }], 'stable')).toBeNull()
  })

  it('parseGithubReleases 丢弃含路径分隔符/穿越的资产名（防止写出下载目录）', () => {
    const raw = [
      {
        ...makeRelease({ tag: 'v0.5.10' }),
        assets: [
          { name: '../../evil.AppImage', browser_download_url: 'https://github.com/x/evil' },
          { name: 'sub/dir.AppImage', browser_download_url: 'https://github.com/x/sub' },
          { name: 'ok.AppImage', browser_download_url: 'https://github.com/x/ok' },
        ],
      },
    ]
    const release = parseGithubReleases(raw, 'stable')
    expect(release?.assets.map((a) => a.name)).toEqual(['ok.AppImage'])
  })
})

describe('T1000_UPDATE_URL 环境变量覆盖（保留自建清单兼容）', () => {
  it('设置后使用自建 manifest 源，仍按原 channels 格式解析', async () => {
    process.env.T1000_UPDATE_URL = 'https://updates.example.com/manifest.json'
    const m = mockFetch(() =>
      jsonResponse({
        channels: {
          stable: {
            version: '0.6.0',
            notes: '自建源说明',
            url: 'https://updates.example.com/dl/0.6.0',
          },
          beta: { version: '0.7.0-beta.1' },
        },
      }),
    )
    installRuntime(m.fn)
    expect(resolveUpdateSourceConfig()).toEqual({
      url: 'https://updates.example.com/manifest.json',
      kind: 'manifest',
    })
    const r = await checkForUpdate('stable')
    expect(r.latest).toBe('0.6.0')
    expect(r.hasUpdate).toBe(true)
    expect(r.notes).toBe('自建源说明')
    expect(r.downloadUrl).toBe('https://updates.example.com/dl/0.6.0')
    expect(r.source).toBe('https://updates.example.com/manifest.json')
    expect(r.releaseUrl).toBeUndefined()
    expect(r.assets).toBeUndefined()
    expect(m.calls[0]?.url).toBe('https://updates.example.com/manifest.json')
    const headers = m.calls[0]?.init.headers as Record<string, string>
    expect(headers['accept']).toBe('application/json')
  })

  it('环境变量为空白时回退默认 GitHub 源', () => {
    process.env.T1000_UPDATE_URL = '   '
    expect(resolveUpdateSourceConfig().kind).toBe('github')
  })

  it('自建源 http 非 loopback 被拒绝且不发请求', async () => {
    process.env.T1000_UPDATE_URL = 'http://updates.example.com/manifest.json'
    const m = mockFetch(() => jsonResponse({ version: '9.9.9' }))
    installRuntime(m.fn)
    const r = await checkForUpdate('stable')
    expect(r.latest).toBeNull()
    expect(r.reason).toMatch(/https/)
    expect(m.calls).toHaveLength(0)
  })
})

describe('更新检查非 200 报错', () => {
  it('GitHub 403 速率限制给出明确原因', async () => {
    const m = mockFetch(() =>
      jsonResponse({ message: 'API rate limit exceeded' }, 403, {
        'x-ratelimit-remaining': '0',
        'x-ratelimit-reset': '1767225600',
      }),
    )
    installRuntime(m.fn)
    const r = await checkForUpdate('stable')
    expect(r.latest).toBeNull()
    expect(r.hasUpdate).toBe(false)
    expect(r.reason).toMatch(/速率限制/)
    expect(r.reason).toMatch(/403/)
  })

  it('GitHub 404 / 500 报错并区分', async () => {
    installRuntime(mockFetch(() => jsonResponse({ message: 'Not Found' }, 404)).fn)
    const notFound = await checkForUpdate('stable')
    expect(notFound.latest).toBeNull()
    expect(notFound.reason).toMatch(/HTTP 404/)
    installRuntime(mockFetch(() => jsonResponse({}, 500)).fn)
    const serverErr = await checkForUpdate('stable')
    expect(serverErr.latest).toBeNull()
    expect(serverErr.reason).toMatch(/HTTP 500/)
  })

  it('自建源非 200 返回 HTTP 状态码', async () => {
    process.env.T1000_UPDATE_URL = 'https://updates.example.com/manifest.json'
    installRuntime(mockFetch(() => new Response('bad gateway', { status: 502 })).fn)
    const r = await checkForUpdate('stable')
    expect(r.latest).toBeNull()
    expect(r.reason).toMatch(/HTTP 502/)
  })

  it('网络异常返回失败原因，不当成"已是最新"', async () => {
    installRuntime(async () => {
      throw new Error('network down')
    })
    const r = await checkForUpdate('stable')
    expect(r.latest).toBeNull()
    expect(r.hasUpdate).toBe(false)
    expect(r.reason).toMatch(/network down/)
  })
})

describe('selectDownloadAsset 平台资产选择', () => {
  const assets = [
    { name: 'terminal-1000-0.5.10.AppImage', url: 'https://x/a.AppImage' },
    { name: 'terminal-1000_0.5.10_amd64.deb', url: 'https://x/a.deb' },
    { name: 'terminal-1000.Setup.0.5.10.exe', url: 'https://x/a.exe' },
    { name: 'SHA256SUMS.txt', url: 'https://x/SHA256SUMS.txt' },
  ]

  it('linux 优先 AppImage', () => {
    const r = selectDownloadAsset(assets, 'linux', 'x64')
    expect(r.ok).toBe(true)
    expect(r.asset?.name).toBe('terminal-1000-0.5.10.AppImage')
  })

  it('linux 没有 AppImage 时回退 .deb', () => {
    const noAppImage = assets.filter((a) => !a.name.endsWith('.AppImage'))
    const r = selectDownloadAsset(noAppImage, 'linux', 'x64')
    expect(r.ok).toBe(true)
    expect(r.asset?.name).toBe('terminal-1000_0.5.10_amd64.deb')
  })

  it('win32 选 Setup*.exe', () => {
    const r = selectDownloadAsset(assets, 'win32', 'x64')
    expect(r.ok).toBe(true)
    expect(r.asset?.name).toBe('terminal-1000.Setup.0.5.10.exe')
  })

  it('多架构 AppImage 按 arch 消歧', () => {
    const multi = [
      { name: 'terminal-1000-0.5.10-arm64.AppImage', url: 'https://x/arm.AppImage' },
      { name: 'terminal-1000-0.5.10-x86_64.AppImage', url: 'https://x/x64.AppImage' },
    ]
    expect(selectDownloadAsset(multi, 'linux', 'x64').asset?.name).toBe(
      'terminal-1000-0.5.10-x86_64.AppImage',
    )
    expect(selectDownloadAsset(multi, 'linux', 'arm64').asset?.name).toBe(
      'terminal-1000-0.5.10-arm64.AppImage',
    )
  })

  it('其他平台明确返回不支持的原因', () => {
    const r = selectDownloadAsset(assets, 'darwin', 'arm64')
    expect(r.ok).toBe(false)
    expect(r.reason).toMatch(/不支持/)
    expect(r.reason).toMatch(/darwin/)
  })

  it('缺少对应平台安装包时返回原因', () => {
    const appImageOnly = assets.filter((a) => a.name.endsWith('.AppImage'))
    const r = selectDownloadAsset(appImageOnly, 'win32', 'x64')
    expect(r.ok).toBe(false)
    expect(r.reason).toMatch(/Windows/)
  })
})

describe('SHA256SUMS 解析与资产匹配', () => {
  it('解析标准行、* 前缀、./ 前缀与路径', () => {
    const h1 = 'a'.repeat(64)
    const h2 = 'b'.repeat(64)
    const h3 = 'c'.repeat(64)
    const text = [
      `${h1}  terminal-1000-0.5.10.AppImage`,
      `${h2} *terminal-1000_0.5.10_amd64.deb`,
      `${h3}  ./dist/terminal-1000.Setup.0.5.10.exe`,
      '',
      '# comment',
    ].join('\n')
    const sums = parseSha256Sums(text)
    expect(sums.get('terminal-1000-0.5.10.AppImage')).toBe(h1)
    expect(sums.get('terminal-1000_0.5.10_amd64.deb')).toBe(h2)
    expect(sums.get('terminal-1000.Setup.0.5.10.exe')).toBe(h3)
  })

  it('资产名可能是 SHA256SUMS.txt 或带版本后缀', () => {
    expect(findChecksumAsset([{ name: 'SHA256SUMS.txt', url: 'https://x/1' }])?.name).toBe(
      'SHA256SUMS.txt',
    )
    expect(
      findChecksumAsset([{ name: 'terminal-1000-SHA256SUMS-0.5.10.txt', url: 'https://x/2' }])?.name,
    ).toBe('terminal-1000-SHA256SUMS-0.5.10.txt')
    expect(findChecksumAsset([{ name: 'a.AppImage', url: 'https://x/3' }])).toBeUndefined()
  })
})

interface DownloadFixtureOptions {
  content?: string
  expectedHash?: string
  /** undefined = 默认真实 hash；null = 该 release 没有 SHA256SUMS 资产；string = 自定义内容 */
  checksumBody?: string | null
  checksumAssetName?: string
  checksumStatus?: number
  assetStatus?: number
  assetSize?: number
  maxBytes?: number
  platform?: string
  arch?: string
}

function downloadFixture(options: DownloadFixtureOptions = {}) {
  const platform = options.platform ?? 'linux'
  const content = options.content ?? 'fake-installer-bytes'
  const realHash = createHash('sha256').update(content).digest('hex')
  const hash = options.expectedHash ?? realHash
  const assetName =
    platform === 'win32' ? 'terminal-1000.Setup.0.5.10.exe' : 'terminal-1000-0.5.10.AppImage'
  const checksumAssetName = options.checksumAssetName ?? 'SHA256SUMS.txt'
  const assetEntry: { name: string; size?: number } = { name: assetName }
  if (options.assetSize !== undefined) assetEntry.size = options.assetSize
  const assetEntries: Array<{ name: string; size?: number }> = [assetEntry]
  if (options.checksumBody !== null) assetEntries.push({ name: checksumAssetName })
  const checksumBody =
    options.checksumBody === undefined ? `${hash}  ${assetName}\n` : options.checksumBody
  const releases = [
    makeRelease({ tag: 'v0.5.10', body: 'stable notes', assets: assetEntries }),
  ]
  const assetUrl = `${REPO}/releases/download/v0.5.10/${assetName}`
  const checksumUrl = `${REPO}/releases/download/v0.5.10/${checksumAssetName}`
  const calls: FetchCall[] = []
  const fetchImpl: UpdateFetch = async (url, init) => {
    calls.push({ url, init })
    if (url === DEFAULT_UPDATE_SOURCE) return jsonResponse(releases)
    if (url === checksumUrl) {
      if (options.checksumStatus !== undefined && options.checksumStatus !== 200) {
        return new Response('error', { status: options.checksumStatus })
      }
      return new Response(checksumBody ?? '', { status: 200 })
    }
    if (url === assetUrl) {
      if (options.assetStatus !== undefined && options.assetStatus !== 200) {
        return new Response('error', { status: options.assetStatus })
      }
      return new Response(content, { status: 200 })
    }
    return new Response('unexpected url', { status: 404 })
  }
  return { fetchImpl, calls, content, realHash, assetName, checksumAssetName, assetUrl, checksumUrl }
}

async function setupDownloadRuntime(options: DownloadFixtureOptions = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 't1000-update-'))
  tempDirs.push(dir)
  const fixture = downloadFixture(options)
  const patch: Partial<UpdateRuntime> = {
    fetch: fixture.fetchImpl,
    getVersion: () => '0.5.9',
    getDownloadsDir: () => dir,
    platform: options.platform ?? 'linux',
    arch: options.arch ?? 'x64',
  }
  if (options.maxBytes !== undefined) patch.maxDownloadBytes = options.maxBytes
  configureUpdateRuntime(patch)
  return { dir, ...fixture }
}

describe('downloadUpdate 下载与 SHA256 校验', () => {
  it('linux 下载 AppImage 并通过 SHA256SUMS 校验，文件落盘且无临时文件残留', async () => {
    const { dir, assetName, realHash, content, calls, assetUrl, checksumUrl } =
      await setupDownloadRuntime()
    const r = await downloadUpdate('stable')
    expect(r.ok).toBe(true)
    expect(r.verified).toBe(true)
    expect(r.path).toBe(path.join(dir, assetName))
    expect(r.bytes).toBe(Buffer.byteLength(content))
    expect(r.sha256).toBe(realHash)
    expect(r.version).toBe('0.5.10')
    expect(r.releaseUrl).toBe(`${REPO}/releases/tag/v0.5.10`)
    expect(r.asset).toBe(assetName)
    expect(r.reason).toBeUndefined()
    expect(await readFile(r.path as string, 'utf8')).toBe(content)
    expect(await readdir(dir)).toEqual([assetName])
    // 请求顺序：release API → SHA256SUMS → 安装包
    expect(calls.map((c) => c.url)).toEqual([DEFAULT_UPDATE_SOURCE, checksumUrl, assetUrl])
    for (const c of calls) {
      const headerText = JSON.stringify(c.init.headers ?? {}).toLowerCase()
      expect(headerText).not.toContain('authorization')
      expect(headerText).not.toContain('token')
    }
  })

  it('win32 下载 Setup*.exe', async () => {
    const { dir, assetName, content } = await setupDownloadRuntime({
      platform: 'win32',
      arch: 'x64',
    })
    const r = await downloadUpdate('stable')
    expect(r.ok).toBe(true)
    expect(r.asset).toBe('terminal-1000.Setup.0.5.10.exe')
    expect(await readFile(path.join(dir, assetName), 'utf8')).toBe(content)
  })

  it('校验文件资产名带版本后缀也能匹配', async () => {
    const { dir, assetName, content } = await setupDownloadRuntime({
      checksumAssetName: 'terminal-1000-SHA256SUMS-0.5.10.txt',
    })
    const r = await downloadUpdate('stable')
    expect(r.ok).toBe(true)
    expect(r.verified).toBe(true)
    expect(await readFile(path.join(dir, assetName), 'utf8')).toBe(content)
  })

  it('不支持的平台返回 reason 且不下载安装包', async () => {
    const { dir, calls } = await setupDownloadRuntime({ platform: 'darwin', arch: 'arm64' })
    const r = await downloadUpdate('stable')
    expect(r.ok).toBe(false)
    expect(r.verified).toBe(false)
    expect(r.reason).toMatch(/不支持/)
    expect(r.reason).toMatch(/darwin/)
    expect(await readdir(dir)).toEqual([])
    expect(calls).toHaveLength(1) // 只请求了 release 列表
  })

  it('★ SHA256 不一致：删除临时文件、不落盘并报错', async () => {
    const { dir, assetName } = await setupDownloadRuntime({ expectedHash: '0'.repeat(64) })
    const r = await downloadUpdate('stable')
    expect(r.ok).toBe(false)
    expect(r.verified).toBe(false)
    expect(r.reason).toMatch(/SHA-256 校验失败/)
    expect(await readdir(dir)).toEqual([])
    await expect(readFile(path.join(dir, assetName), 'utf8')).rejects.toThrow()
  })

  it('缺少 SHA256SUMS 资产时拒绝下载，不写任何文件', async () => {
    const { dir, calls } = await setupDownloadRuntime({ checksumBody: null })
    const r = await downloadUpdate('stable')
    expect(r.ok).toBe(false)
    expect(r.verified).toBe(false)
    expect(r.reason).toMatch(/SHA256SUMS/)
    expect(await readdir(dir)).toEqual([])
    expect(calls).toHaveLength(1) // 只请求了 release 列表，没有下载安装包
  })

  it('SHA256SUMS 中没有该资产记录时拒绝下载', async () => {
    const { dir } = await setupDownloadRuntime({
      checksumBody: `${'a'.repeat(64)}  other-file.AppImage\n`,
    })
    const r = await downloadUpdate('stable')
    expect(r.ok).toBe(false)
    expect(r.reason).toMatch(/没有/)
    expect(r.reason).toMatch(/SHA-256 记录/)
    expect(await readdir(dir)).toEqual([])
  })

  it('SHA256SUMS 下载失败时拒绝下载并清理', async () => {
    const { dir } = await setupDownloadRuntime({ checksumStatus: 500 })
    const r = await downloadUpdate('stable')
    expect(r.ok).toBe(false)
    expect(r.reason).toMatch(/SHA256SUMS/)
    expect(await readdir(dir)).toEqual([])
  })

  it('资产元数据超过大小上限时提前拒绝，不下载安装包', async () => {
    const { dir, calls } = await setupDownloadRuntime({ assetSize: 1024, maxBytes: 100 })
    const r = await downloadUpdate('stable')
    expect(r.ok).toBe(false)
    expect(r.reason).toMatch(/过大|大小上限/)
    expect(await readdir(dir)).toEqual([])
    expect(calls).toHaveLength(2) // releases + SHA256SUMS，未请求安装包
  })

  it('流式下载超过大小上限时中止并清理临时文件', async () => {
    const { dir } = await setupDownloadRuntime({
      content: 'x'.repeat(200),
      maxBytes: 50,
    })
    const r = await downloadUpdate('stable')
    expect(r.ok).toBe(false)
    expect(r.reason).toMatch(/大小上限|过大/)
    expect(await readdir(dir)).toEqual([])
  })

  it('安装包下载返回 HTTP 500 时失败并清理', async () => {
    const { dir } = await setupDownloadRuntime({ assetStatus: 500 })
    const r = await downloadUpdate('stable')
    expect(r.ok).toBe(false)
    expect(r.reason).toMatch(/HTTP 500/)
    expect(await readdir(dir)).toEqual([])
  })

  it('下载流中途出错：失败且清理临时文件', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 't1000-update-'))
    tempDirs.push(dir)
    const fixture = downloadFixture()
    const failingFetch: UpdateFetch = async (url, init) => {
      if (url === fixture.assetUrl) {
        let sent = false
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (!sent) {
              sent = true
              controller.enqueue(new TextEncoder().encode('partial'))
            } else {
              controller.error(new Error('connection reset'))
            }
          },
        })
        return new Response(stream, { status: 200 })
      }
      return fixture.fetchImpl(url, init)
    }
    configureUpdateRuntime({
      fetch: failingFetch,
      getVersion: () => '0.5.9',
      getDownloadsDir: () => dir,
      platform: 'linux',
      arch: 'x64',
    })
    const r = await downloadUpdate('stable')
    expect(r.ok).toBe(false)
    expect(r.reason).toMatch(/connection reset/)
    expect(await readdir(dir)).toEqual([])
  })

  it('目标文件已存在时覆盖（不询问）', async () => {
    const { dir, assetName, content } = await setupDownloadRuntime()
    await writeFile(path.join(dir, assetName), 'old-content')
    const r = await downloadUpdate('stable')
    expect(r.ok).toBe(true)
    expect(await readFile(path.join(dir, assetName), 'utf8')).toBe(content)
    expect((await readdir(dir)).sort()).toEqual([assetName])
  })

  it('自建清单源不支持应用内下载（明确返回原因）', async () => {
    process.env.T1000_UPDATE_URL = 'https://updates.example.com/manifest.json'
    const m = mockFetch(() => jsonResponse({ version: '0.6.0' }))
    installRuntime(m.fn)
    const r = await downloadUpdate('stable')
    expect(r.ok).toBe(false)
    expect(r.verified).toBe(false)
    expect(r.reason).toMatch(/GitHub Releases/)
    expect(m.calls).toHaveLength(0)
  })
})

describe('update.download IPC handler', () => {
  const ctx = {} as never

  it('暴露 download handler 并对 channel 做 zod 校验', async () => {
    const handler = updateHandlers['download']
    expect(typeof handler).toBe('function')
    if (!handler) return
    await expect(Promise.resolve(handler({ channel: 'nightly' }, ctx))).rejects.toThrow()
  })

  it('payload 为空时使用默认通道并完成下载', async () => {
    const { dir, assetName, content } = await setupDownloadRuntime()
    const handler = updateHandlers['download']
    expect(handler).toBeTypeOf('function')
    if (!handler) return
    const r = (await handler({}, ctx)) as { ok: boolean; verified: boolean }
    expect(r.ok).toBe(true)
    expect(r.verified).toBe(true)
    expect(await readFile(path.join(dir, assetName), 'utf8')).toBe(content)
  })

  it('payload 带 channel 时按指定通道检查/下载', async () => {
    const { dir, content } = await setupDownloadRuntime()
    const handler = updateHandlers['download']
    if (!handler) return
    const r = (await handler({ channel: 'beta' }, ctx)) as { ok: boolean; path?: string }
    expect(r.ok).toBe(true)
    expect(await readFile(path.join(dir, 'terminal-1000-0.5.10.AppImage'), 'utf8')).toBe(content)
  })
})
