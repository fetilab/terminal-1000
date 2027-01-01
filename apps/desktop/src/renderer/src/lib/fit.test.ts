// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

import { describe, expect, it } from 'vitest'
import { containSize } from './fit'

describe('containSize（双边界自适应）', () => {
  it('宽度先碰到边界：按宽度缩放，高度不溢出', () => {
    expect(containSize(1000, 1000, 1280, 800)).toEqual({ width: 1000, height: 625 })
  })
  it('高度先碰到边界：按高度缩放，宽度不溢出（不会裁掉两侧）', () => {
    expect(containSize(1920, 600, 1280, 800)).toEqual({ width: 960, height: 600 })
  })
  it('窗口更大时等比放大', () => {
    expect(containSize(2000, 1000, 1280, 800)).toEqual({ width: 1600, height: 1000 })
  })
  it('尺寸无效时返回 null', () => {
    expect(containSize(0, 100, 1280, 800)).toBeNull()
    expect(containSize(100, 100, 0, 800)).toBeNull()
  })
})