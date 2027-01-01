// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

import { describe, expect, it, vi } from 'vitest'
import type { VncConnection } from '@t1000/shared'
import type { IpcContext } from '../../ipc/router'
import { StoreService, setStoreService } from '../store/index'
import { setVncManagerForTests, vncHandlers, type VncManager } from './index'

describe('VNC 凭据保鲜（解锁后首次连接）', () => {
  it('解锁前的 __LOCKED__ 缓存连接经 connect handler 会换成库内明文密码', () => {
    const store = new StoreService(':memory:')
    store.setMasterPassword('master-pass-123')
    const conn: VncConnection = {
      kind: 'vnc',
      id: 'vnc-1',
      name: 'test',
      host: '192.0.2.1',
      port: 5900,
      authType: 'vnc-password',
      password: '114514',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }
    store.saveConnection(conn)
    store.lock()
    const locked = store.listConnections().find((c) => c.id === 'vnc-1') as VncConnection
    expect(locked.password).toBe('__LOCKED__')
    expect(store.unlock('master-pass-123')).toBe(true)

    let captured: VncConnection | undefined
    const fakeManager = {
      connect: vi.fn((c: VncConnection) => {
        captured = c
        return { sessionId: 's1', viewOnly: false }
      }),
    } as unknown as VncManager
    setStoreService(store)
    setVncManagerForTests(fakeManager)
    try {
      const res = vncHandlers.connect!({ connection: locked }, {} as IpcContext)
      expect(res).toMatchObject({ sessionId: 's1' })
      expect(captured?.password).toBe('114514')
      expect(captured?.password).not.toBe('__LOCKED__')
    } finally {
      setVncManagerForTests(null)
      setStoreService(null)
      store.close()
    }
  })
})
