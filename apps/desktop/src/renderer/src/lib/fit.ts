// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

import { useEffect, useRef, useState } from 'react'

/** 按容器宽高**同时约束**求 contain 尺寸：宽高都不得溢出，取更紧的一条边。 */
export function containSize(
  availW: number,
  availH: number,
  contentW: number,
  contentH: number,
): { width: number; height: number } | null {
  if (availW <= 0 || availH <= 0 || contentW <= 0 || contentH <= 0) return null
  const scale = Math.min(availW / contentW, availH / contentH)
  return {
    width: Math.max(1, Math.floor(contentW * scale)),
    height: Math.max(1, Math.floor(contentH * scale)),
  }
}

/** 观察元素内容区尺寸（ResizeObserver），返回 ref 和 CSS 像素尺寸。 */
export function useElementSize<T extends HTMLElement>(): {
  ref: React.RefObject<T>
  width: number
  height: number
} {
  const ref = useRef<T>(null)
  const [size, setSize] = useState({ width: 0, height: 0 })
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const update = (): void => {
      const w = Math.round(el.clientWidth)
      const h = Math.round(el.clientHeight)
      setSize((prev) => (prev.width === w && prev.height === h ? prev : { width: w, height: h }))
    }
    update()
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  return { ref, width: size.width, height: size.height }
}
