// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

/**
 * 本地系统剪贴板轮询 + 远端剪贴板回写。
 *
 * 主进程 clipboard 域没有 change 通知；这里用一个全局轮询器（500ms）
 * 统一给所有 RDP/VNC 会话广播本地剪贴板变化。这样多个会话不会各自轮询，
 * 也避免 remote->local 写回本地后被下一次轮询当成新的本地变化再发回去（回声环）。
 */

import { invoke } from './ipc'

type Listener = (text: string) => void

const POLL_MS = 500
const listeners = new Set<Listener>()
let timer: ReturnType<typeof setInterval> | null = null
let lastText: string | null = null
let polling = false
/** remote->local 写入/轮询竞态保护 */
let revision = 0

async function poll(): Promise<void> {
  if (polling) return
  polling = true
  const rev = revision
  try {
    const res = await invoke<'clipboard', 'read', Record<string, never>, { text: string }>(
      'clipboard',
      'read',
      {},
    )
    if (rev !== revision) return
    const text = typeof res?.text === 'string' ? res.text : ''
    if (text === lastText) return
    lastText = text
    for (const listener of [...listeners]) listener(text)
  } catch {
    // clipboard 域不可用时静默：不能让剪贴板同步影响远程会话
  } finally {
    polling = false
  }
}

/** 订阅本地剪贴板变化；返回取消订阅函数 */
export function subscribeLocalClipboard(listener: Listener): () => void {
  listeners.add(listener)
  if (timer === null) {
    void poll()
    timer = setInterval(() => {
      void poll()
    }, POLL_MS)
  }
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0 && timer !== null) {
      clearInterval(timer)
      timer = null
      lastText = null
    }
  }
}

/** 远端剪贴板 -> 本地系统剪贴板（先更新缓存，避免回声发送回远端） */
export async function applyRemoteClipboard(text: string): Promise<void> {
  if (text === lastText) return
  revision += 1
  lastText = text
  try {
    await invoke<'clipboard', 'write', { text: string }, { ok: boolean }>('clipboard', 'write', { text })
  } catch {
    // 写系统剪贴板失败（例如权限/桌面环境异常）时不打断远程会话
  }
}

/** 单测用：清掉定时器和缓存 */
export function resetClipboardSyncForTests(): void {
  if (timer !== null) clearInterval(timer)
  timer = null
  lastText = null
  polling = false
  revision = 0
  listeners.clear()
}