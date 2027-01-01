// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

import { describe, expect, it } from 'vitest'
import { breadcrumbSegments, joinRemote, parentRemote, showBreadcrumbSeparator } from './sftpTypes'

describe('SFTP 路径辅助函数', () => {
  it('joinRemote 保留根目录语义', () => {
    expect(joinRemote('/', 'home')).toBe('/home')
    expect(joinRemote('', 'home')).toBe('/home')
    expect(joinRemote('/var/log/', 'syslog')).toBe('/var/log/syslog')
  })

  it('parentRemote 在根处不再向上', () => {
    expect(parentRemote('/home/user')).toBe('/home')
    expect(parentRemote('/home')).toBe('/')
    expect(parentRemote('/')).toBe('/')
  })

  it('breadcrumbSegments 根段标签是 /，后续每段带绝对路径', () => {
    expect(breadcrumbSegments('/')).toEqual([{ label: '/', path: '/' }])
    expect(breadcrumbSegments('/home/user')).toEqual([
      { label: '/', path: '/' },
      { label: 'home', path: '/home' },
      { label: 'user', path: '/home/user' },
    ])
  })

  it('根段后不再画分隔符，避免显示成 //home/user', () => {
    // /home/user → [/] home / user
    expect(showBreadcrumbSeparator(0, 3)).toBe(false)
    expect(showBreadcrumbSeparator(1, 3)).toBe(true)
    expect(showBreadcrumbSeparator(2, 3)).toBe(false)
    // / → [/]
    expect(showBreadcrumbSeparator(0, 1)).toBe(false)
    // /root → [/] root
    expect(showBreadcrumbSeparator(0, 2)).toBe(false)
    expect(showBreadcrumbSeparator(1, 2)).toBe(false)
  })
})
