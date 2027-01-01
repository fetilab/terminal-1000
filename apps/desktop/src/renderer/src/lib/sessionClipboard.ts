// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

/** RDP / VNC 会话与本地剪贴板的自动同步 hook */

import { useEffect } from 'react'
import { invoke } from './ipc'
import { subscribeLocalClipboard } from './clipboardSync'

export type ClipboardSessionKind = 'rdp' | 'vnc'

export function useSessionClipboardSync(opts: {
  kind: ClipboardSessionKind
  sessionId: string | undefined
  enabled: boolean
  ready: boolean
}): void {
  const { kind, sessionId, enabled, ready } = opts
  useEffect(() => {
    if (!sessionId || !enabled || !ready) return
    let cancelled = false
    const send = (text: string): void => {
      if (cancelled || text.length === 0) return
      if (kind === 'rdp') {
        void invoke<'rdp', 'sendClipboard', Record<string, unknown>, unknown>('rdp', 'sendClipboard', {
          sessionId,
          text,
        }).catch(() => undefined)
      } else {
        void invoke<'vnc', 'sendClipboard', Record<string, unknown>, unknown>('vnc', 'sendClipboard', {
          sessionId,
          text,
        }).catch(() => undefined)
      }
    }
    const off = subscribeLocalClipboard(send)
    // 通道刚就绪时把当前剪贴板也声明一次（新会话需要知道本机当前内容）
    void invoke<'clipboard', 'read', Record<string, never>, { text: string }>('clipboard', 'read', {})
      .then((res) => {
        if (!cancelled && typeof res?.text === 'string' && res.text.length > 0) send(res.text)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
      off()
    }
  }, [kind, sessionId, enabled, ready])
}