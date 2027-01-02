// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

import { useCallback, useEffect, useState } from 'react'
import { Section } from '../../components/Button'
import { Button } from '../../components/Button'
import { Banner } from '../../components/Feedback'
import { toast } from '../../components/Toast'
import { invoke } from '../../lib/ipc'
import { errorText } from '../../lib/format'

interface UpdateResult {
  current: string
  latest: string | null
  hasUpdate: boolean
  channel: string
  notes?: string
  downloadUrl?: string
  source: string | null
  reason?: string
}

interface DownloadResult {
  path?: string
  bytes?: number
  sha256?: string
  verified?: boolean
  version?: string
  reason?: string
  supported?: boolean
}

/** 设置 → 外观与通用 底部的维护面板：更新、诊断、新窗口。 */
export function SettingsMaintenancePanel(): React.JSX.Element {
  const [info, setInfo] = useState<{ current: string; channel: string; last: UpdateResult | null } | null>(null)
  const [checking, setChecking] = useState(false)
  const [downloading, setDownloading] = useState(false)
  const [result, setResult] = useState<UpdateResult | null>(null)
  const [downloadResult, setDownloadResult] = useState<DownloadResult | null>(null)
  const [diagnostic, setDiagnostic] = useState<{ path: string; bytes: number } | null>(null)
  const [diagnosing, setDiagnosing] = useState(false)

  useEffect(() => {
    void invoke<'update', 'getInfo', Record<string, never>, { current: string; channel: string; last: UpdateResult | null }>(
      'update',
      'getInfo',
      {},
    )
      .then((r) => {
        setInfo(r)
        if (r?.last) setResult(r.last)
      })
      .catch(() => undefined)
  }, [])

  const check = useCallback(async (): Promise<void> => {
    setChecking(true)
    try {
      const r = await invoke<'update', 'check', { channel?: string }, UpdateResult>('update', 'check', {})
      setResult(r)
      if (r.hasUpdate) toast.ok(`发现新版本 ${r.latest}（当前 ${r.current}）`)
      else if (r.reason) toast.warn(r.reason)
      else toast.ok(`已是最新版本（当前 ${r.current}）`)
    } catch (err) {
      toast.error(`检查更新失败：${errorText(err)}`)
    } finally {
      setChecking(false)
    }
  }, [])

  const download = useCallback(async (): Promise<void> => {
    setDownloading(true)
    try {
      const r = await invoke<'update', 'download', { channel?: string }, DownloadResult>('update', 'download', {})
      setDownloadResult(r)
      if (r?.path) toast.ok(r.verified ? '安装包已下载并通过 SHA256 校验' : '安装包已下载')
      else toast.warn(r?.reason ?? '没有可下载的安装包')
    } catch (err) {
      toast.error(`下载失败：${errorText(err)}`)
    } finally {
      setDownloading(false)
    }
  }, [])

  const exportDiagnostics = useCallback(async (): Promise<void> => {
    setDiagnosing(true)
    try {
      const r = await invoke<'app', 'exportDiagnostics', Record<string, never>, { path: string; bytes: number }>(
        'app',
        'exportDiagnostics',
        {},
      )
      setDiagnostic(r)
      toast.ok('诊断包已导出（已脱敏）')
    } catch (err) {
      toast.error(`导出诊断包失败：${errorText(err)}`)
    } finally {
      setDiagnosing(false)
    }
  }, [])

  return (
    <>
      <Section>维护</Section>
      <div className="settings-maintenance">
        <div className="settings-maintenance__row">
          <div>
            <div className="settings-maintenance__title">软件更新</div>
            <div className="t-field__hint">
              当前版本 {info?.current ?? '…'} · 通道 {info?.channel ?? 'stable'}。来源：GitHub Releases
              （可用环境变量 T1000_UPDATE_URL 覆盖为自建源）。
            </div>
          </div>
          <div className="settings-maintenance__actions">
            <Button size="sm" variant="outline" onClick={() => void check()} disabled={checking}>
              {checking ? '检查中…' : '检查更新'}
            </Button>
            {result?.hasUpdate ? (
              <>
                <Button size="sm" variant="primary" onClick={() => void download()} disabled={downloading}>
                  {downloading ? '下载中…' : '下载安装包'}
                </Button>
                {result.downloadUrl ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => void invoke('update', 'openDownload', { url: result.downloadUrl }).catch(() => undefined)}
                  >
                    打开发布页
                  </Button>
                ) : null}
              </>
            ) : null}
          </div>
        </div>
        {result ? (
          <Banner tone={result.reason && !result.hasUpdate ? 'warn' : 'info'}>
            {result.hasUpdate
              ? `发现新版本 ${result.latest}（当前 ${result.current}）`
              : (result.reason ?? `已是最新版本（当前 ${result.current}）`)}
          </Banner>
        ) : null}
        {downloadResult?.path ? (
          <Banner tone={downloadResult.verified ? 'info' : 'warn'}>
            已下载到 {downloadResult.path}
            {downloadResult.verified ? '（SHA256 校验通过）' : '（未提供 SHA256 校验）'}
          </Banner>
        ) : null}

        <div className="settings-maintenance__row">
          <div>
            <div className="settings-maintenance__title">诊断包</div>
            <div className="t-field__hint">
              导出环境信息、脱敏后的设置与最近日志尾部（密码 / token / API Key 等字段自动替换为 ***），便于反馈问题。
            </div>
          </div>
          <div className="settings-maintenance__actions">
            <Button size="sm" variant="outline" onClick={() => void exportDiagnostics()} disabled={diagnosing}>
              {diagnosing ? '导出中…' : '导出诊断包'}
            </Button>
            {diagnostic ? (
              <Button size="sm" variant="ghost" onClick={() => void invoke('app', 'showItemInFolder', { path: diagnostic.path })}>
                在文件夹中显示
              </Button>
            ) : null}
          </div>
        </div>
        {diagnostic ? (
          <Banner tone="info">已导出：{diagnostic.path}（{(diagnostic.bytes / 1024).toFixed(1)} KB）</Banner>
        ) : null}

        <div className="settings-maintenance__row">
          <div>
            <div className="settings-maintenance__title">多窗口</div>
            <div className="t-field__hint">
              新窗口可独立打开会话 / 分屏（也可用托盘菜单「新建窗口」或快捷键 Ctrl+Shift+N）。
            </div>
          </div>
          <div className="settings-maintenance__actions">
            <Button size="sm" variant="outline" onClick={() => void invoke('app', 'newWindow', {}).catch(() => undefined)}>
              新建窗口
            </Button>
          </div>
        </div>
      </div>
    </>
  )
}

export default SettingsMaintenancePanel
