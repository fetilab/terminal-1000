// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

import { describe, expect, it } from 'vitest'
import { aggregateConnectionState, findReusableTab } from './connectionState'

describe('aggregateConnectionState', () => {
  it('无标签时返回 undefined', () => {
    expect(aggregateConnectionState([], 'c1')).toBeUndefined()
  })

  it('忽略其它连接与 idle 标签', () => {
    const tabs = [
      { connectionId: 'c2', state: 'ready' as const },
      { connectionId: 'c1', state: 'idle' as const },
    ]
    expect(aggregateConnectionState(tabs, 'c1')).toBeUndefined()
  })

  it('同一连接多个会话：任一会话已连接即显示已连接', () => {
    const tabs = [
      { connectionId: 'c1', state: 'connecting' as const },
      { connectionId: 'c1', state: 'ready' as const },
      { connectionId: 'c1', state: 'failed' as const },
    ]
    expect(aggregateConnectionState(tabs, 'c1')).toBe('ready')
  })

  it('都未就绪时优先中间态，其次失败/断开', () => {
    expect(
      aggregateConnectionState(
        [
          { connectionId: 'c1', state: 'connecting' as const },
          { connectionId: 'c1', state: 'authenticating' as const },
        ],
        'c1',
      ),
    ).toBe('authenticating')
    expect(
      aggregateConnectionState(
        [
          { connectionId: 'c1', state: 'failed' as const },
          { connectionId: 'c1', state: 'disconnected' as const },
        ],
        'c1',
      ),
    ).toBe('failed')
  })
})

describe('findReusableTab', () => {
  it('优先找到该连接仍存活的会话', () => {
    const tabs = [
      { tabId: 't1', connectionId: 'c1', state: 'failed' as const },
      { tabId: 't2', connectionId: 'c1', state: 'ready' as const },
      { tabId: 't3', connectionId: 'c2', state: 'ready' as const },
    ]
    expect(findReusableTab(tabs, 'c1')?.tabId).toBe('t2')
  })

  it('连接中/认证中/校验指纹也算存活可复用', () => {
    expect(
      findReusableTab([{ tabId: 't', connectionId: 'c1', state: 'verifying-host-key' as const }], 'c1')?.tabId,
    ).toBe('t')
    expect(
      findReusableTab([{ tabId: 't', connectionId: 'c1', state: 'connecting' as const }], 'c1')?.tabId,
    ).toBe('t')
  })

  it('失败/已断开/空闲的旧标签不吞掉新的连接', () => {
    const tabs = [
      { tabId: 't1', connectionId: 'c1', state: 'failed' as const },
      { tabId: 't2', connectionId: 'c1', state: 'disconnected' as const },
      { tabId: 't3', connectionId: 'c1', state: 'idle' as const },
    ]
    expect(findReusableTab(tabs, 'c1')).toBeUndefined()
  })
})
