// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

import { useCallback, useEffect, useRef, useState } from 'react'

/** 元素级全屏（DOM Fullscreen API，Electron 下会同时把窗口切全屏）；失败时回退为应用内铺满。 */
export function useFullscreen<T extends HTMLElement>(): {
  ref: React.RefObject<T>
  active: boolean
  toggle: () => Promise<void>
  exit: () => Promise<void>
} {
  const ref = useRef<T>(null)
  const [native, setNative] = useState(false)
  const [pseudo, setPseudo] = useState(false)

  useEffect(() => {
    const onChange = (): void => {
      const full = document.fullscreenElement === ref.current
      setNative(full)
      if (full) setPseudo(false)
    }
    document.addEventListener('fullscreenchange', onChange)
    return () => document.removeEventListener('fullscreenchange', onChange)
  }, [])

  useEffect(() => {
    if (!pseudo) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      e.stopPropagation()
      setPseudo(false)
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [pseudo])

  const exit = useCallback(async (): Promise<void> => {
    if (document.fullscreenElement === ref.current) {
      try {
        await document.exitFullscreen()
      } catch {
        /* ignore */
      }
    }
    setPseudo(false)
  }, [])

  const toggle = useCallback(async (): Promise<void> => {
    const el = ref.current
    if (!el) return
    if (document.fullscreenElement === el || pseudo) {
      await exit()
      return
    }
    try {
      await el.requestFullscreen()
    } catch {
      // 某些环境禁止元素全屏：退回应用内铺满，仍提供顶部悬浮工具栏
      setPseudo(true)
    }
  }, [pseudo, exit])

  return { ref, active: native || pseudo, toggle, exit }
}
