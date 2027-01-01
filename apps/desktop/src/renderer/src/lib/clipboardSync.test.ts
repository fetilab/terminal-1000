// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('./ipc', () => ({ invoke: vi.fn() }))

import { invoke } from './ipc'
import {
  applyRemoteClipboard,
  resetClipboardSyncForTests,
  subscribeLocalClipboard,
} from './clipboardSync'

const invokeMock = invoke as unknown as ReturnType<typeof vi.fn>

function mockClipboard(initial: string) {
  let current = initial
  invokeMock.mockImplementation(async (domain: string, action: string) => {
    if (domain === 'clipboard' && action === 'read') return { text: current }
    if (domain === 'clipboard' && action === 'write') return { ok: true }
    throw new Error(`unexpected ${domain}.${action}`)
  })
  return {
    set(next: string) { current = next },
  }
}

beforeEach(() => {
  vi.useFakeTimers()
  resetClipboardSyncForTests()
  invokeMock.mockReset()
})

afterEach(() => {
  resetClipboardSyncForTests()
  vi.useRealTimers()
})

describe('renderer clipboardSync', () => {
  it('多个订阅者共享一个轮询器；只在内容变化时通知', async () => {
    const clip = mockClipboard('A')
    const a = vi.fn()
    const b = vi.fn()
    const offA = subscribeLocalClipboard(a)
    const offB = subscribeLocalClipboard(b)
    await vi.advanceTimersByTimeAsync(0)
    expect(a).toHaveBeenLastCalledWith('A')
    expect(b).toHaveBeenLastCalledWith('A')
    const reads = invokeMock.mock.calls.filter((c) => c[1] === 'read').length
    expect(reads).toBe(1)

    await vi.advanceTimersByTimeAsync(500)
    expect(a).toHaveBeenCalledTimes(1)
    clip.set('B')
    await vi.advanceTimersByTimeAsync(500)
    expect(a).toHaveBeenLastCalledWith('B')
    expect(b).toHaveBeenLastCalledWith('B')

    offA()
    offB()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('远端回写本地后，下一次轮询不会把同一文本再广播出去（防回声）', async () => {
    const clip = mockClipboard('A')
    const listener = vi.fn()
    const off = subscribeLocalClipboard(listener)
    await vi.advanceTimersByTimeAsync(0)
    expect(listener).toHaveBeenLastCalledWith('A')

    await applyRemoteClipboard('REMOTE')
    expect(invokeMock).toHaveBeenCalledWith('clipboard', 'write', { text: 'REMOTE' })
    clip.set('REMOTE')
    await vi.advanceTimersByTimeAsync(500)
    expect(listener).toHaveBeenCalledTimes(1)
    off()
  })

  it('远端写入期间的旧轮询结果不会覆盖/回传', async () => {
    const holder: { resolve?: (value: { text: string }) => void } = {}
    invokeMock.mockImplementation((domain: string, action: string) => {
      if (domain === 'clipboard' && action === 'read') {
        return new Promise((resolve) => { holder.resolve = resolve })
      }
      return Promise.resolve({ ok: true })
    })
    const listener = vi.fn()
    const off = subscribeLocalClipboard(listener)
    await applyRemoteClipboard('NEW-REMOTE')
    holder.resolve?.({ text: 'OLD-LOCAL' })
    await vi.advanceTimersByTimeAsync(0)
    expect(listener).not.toHaveBeenCalledWith('OLD-LOCAL')
    off()
  })
})
