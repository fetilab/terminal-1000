// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

/**
 * 连接（connectionId）→ 聚合会话状态的纯函数。
 *
 * 同一连接允许打开多个标签（多开）。状态栏/列表必须汇总所有标签而不是
 * 只取第一个：只要还有一个会话活着就显示已连接；都在连接中才显示连接中；
 * 全部失败才显示失败。
 */

import type { ConnectionState } from '@t1000/shared'

export interface ConnectionScopedTab {
  connectionId?: string
  state: ConnectionState | 'idle'
}

const STATE_RANK: Record<ConnectionState, number> = {
  ready: 60,
  'verifying-host-key': 50,
  authenticating: 45,
  connecting: 40,
  failed: 30,
  disconnected: 20,
  idle: 0,
}

export function aggregateConnectionState(
  tabs: readonly ConnectionScopedTab[],
  connectionId: string,
): ConnectionState | undefined {
  let best: ConnectionState | undefined
  let bestRank = -1
  for (const tab of tabs) {
    if (tab.connectionId !== connectionId || tab.state === 'idle') continue
    const rank = STATE_RANK[tab.state] ?? 0
    if (rank > bestRank) {
      best = tab.state
      bestRank = rank
    }
  }
  return best
}
