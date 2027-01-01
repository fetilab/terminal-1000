// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

/**
 * RDP 会话视图（自研协议栈，画面内嵌在标签页里）。
 *
 * ## 帧路由（最重要的一条）
 * `RDP_FRAME` 是**每帧一条**的高频事件，**绝不进全局 store** —— 否则每帧都会让
 * 整棵树参与一次状态比对，画面必卡死。这里组件自己订阅，并且**用 rAF 合帧**：
 * 事件到达只入队，下一帧一次性画完。
 *
 * ## 为什么传的是"压缩数据 + 指令"
 * 主进程不做像素解码，只把协议结构翻译成命令。RDP 的 RLE 通常把一屏压到几十 KB，
 * 解成 RGBA 再跨进程传会放大 30 倍。解码在 `render.ts` 里，与主进程共用
 * `@t1000/shared` 的同一份实现（桌面/安卓都走这条）。
 *
 * ## 键盘
 * - 物理键位走扫描码；映射不到的字符（中文、emoji、非美式布局）走 Unicode 事件。
 * - `Ctrl+Alt+Del` 在远端是"安全注意序列"，浏览器里抢不到真组合键，所以工具栏
 *   单独给一个按钮，按下时按顺序发 Ctrl↓ Alt↓ Del↓ Del↑ Alt↑ Ctrl↑。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Events, type ConnectionState, type RdpFrameMessage } from '@t1000/shared'
import { Badge, Banner, EmptyState } from '../../components/Feedback'
import { Button, IconButton } from '../../components/Button'
import { Icon } from '../../components/Icon'
import { toast } from '../../components/Toast'
import { invoke, subscribe } from '../../lib/ipc'
import { errorText } from '../../lib/format'
import { copyText } from '../../lib/clipboard'
import { applyRemoteClipboard } from '../../lib/clipboardSync'
import { useSessionClipboardSync } from '../../lib/sessionClipboard'
import { pointerToCursor, RdpRenderer } from './render'
import { containSize, useElementSize } from '../../lib/fit'
import { useFullscreen } from '../../lib/fullscreen'
import './rdp.css'

const STATE_LABEL: Record<string, string> = {
  idle: '空闲',
  connecting: '连接中',
  ready: '已连接',
  disconnected: '已断开',
  failed: '失败',
}

export interface RdpViewProps {
  sessionId: string | undefined
  title: string
  host: string
  width: number
  height: number
  /** 显示模式：follow-window 支持协议动态改分辨率；fixed-resolution 固定 */
  displayMode?: 'follow-window' | 'fixed-resolution'
  /** 是否启用与本地系统剪贴板的自动双向同步（关闭后仍可手动粘贴/取回） */
  clipboardShare: boolean
  /** store 里 tab 的权威连接状态（初始 ready 事件可能早于本组件订阅） */
  storeState?: ConnectionState
  /** 连接阶段的错误，原样展示 */
  errorMessage?: string
}

/** DOM 的 button → RDP 按钮名 */
const BUTTONS: Record<number, 'left' | 'right' | 'middle'> = {
  0: 'left',
  2: 'right',
  1: 'middle',
}

export function RdpView({
  sessionId,
  title,
  host,
  width,
  height,
  displayMode = 'follow-window',
  clipboardShare,
  storeState,
  errorMessage,
}: RdpViewProps): React.JSX.Element {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const stage = useElementSize<HTMLDivElement>()
  const fullscreen = useFullscreen<HTMLDivElement>()
  const rendererRef = useRef<RdpRenderer | null>(null)
  /** 待执行命令队列：事件只入队，rAF 里一次性执行 */
  const queueRef = useRef<RdpFrameMessage['commands']>([])
  const rafRef = useRef(0)

  const [state, setState] = useState<ConnectionState>('connecting')
  const [message, setMessage] = useState<string | null>(null)
  const [size, setSize] = useState<{ w: number; h: number }>({ w: width, h: height })
  const [stats, setStats] = useState({ frames: 0, fps: 0, kbps: 0 })
  const [clipboard, setClipboard] = useState<string | null>(null)
  const [cursor, setCursor] = useState('default')
  const [captureKeys, setCaptureKeys] = useState(true)
  const [scale, setScale] = useState<'fit' | 'actual'>('fit')
  const [focused, setFocused] = useState(false)
  const lastResizeTargetRef = useRef<{ w: number; h: number } | null>(null)
  const resizeUnsupportedRef = useRef(false)

  const ready = state === 'ready'
  useSessionClipboardSync({ kind: 'rdp', sessionId, enabled: clipboardShare, ready })

  /** 首帧/统计/READY 兜底：握手很快时 RDP_STATE(ready) 可能在组件订阅前就发完了 */
  const markReady = useCallback(() => {
    setState((prev) => (prev === 'ready' ? prev : 'ready'))
  }, [])
  useEffect(() => {
    if (storeState === 'ready') markReady()
  }, [storeState, markReady])

  /** 帧命令每 rAF 都执行；统计数字按 ~4Hz 上屏，别每帧触发 React 重渲染 */
  const statsRef = useRef({ frames: 0, lastAt: 0 })

  /* ── 绘制 ─────────────────────────────────────── */

  const flush = useCallback(() => {
    rafRef.current = 0
    const r = rendererRef.current
    const cmds = queueRef.current
    if (!r || cmds.length === 0) return
    queueRef.current = []
    for (const cmd of cmds) r.apply(cmd)
    const now = performance.now()
    if (now - statsRef.current.lastAt >= 250) {
      statsRef.current.lastAt = now
      setStats((s) => ({ ...s, frames: r.frames }))
    }
  }, [])

  /* ── 订阅帧（高频路径，不进 store） ───────────── */

  useEffect(() => {
    if (!sessionId) return
    const r = new RdpRenderer()
    rendererRef.current = r
    const canvas = canvasRef.current
    if (canvas) {
      r.attach(canvas)
      r.resize(width, height)
    }
    return () => {
      r.detach()
      rendererRef.current = null
      if (rafRef.current) cancelAnimationFrame(rafRef.current)
      rafRef.current = 0
      queueRef.current = []
    }
  }, [sessionId, width, height])

  useEffect(() => {
    if (!sessionId) return
    const offs = [
      subscribe(Events.RDP_FRAME, (p) => {
        if (p.sessionId !== sessionId) return
        const r = rendererRef.current
        if (!r) return
        // 尺寸变化要在同一批里处理，否则 putImageData 会画到旧画布上
        if (p.desktopWidth > 0 && p.desktopHeight > 0) {
          const cur = r.size
          if (cur.w !== p.desktopWidth || cur.h !== p.desktopHeight) {
            r.resize(p.desktopWidth, p.desktopHeight)
            setSize({ w: p.desktopWidth, h: p.desktopHeight })
          }
        }
        queueRef.current.push(...p.commands)
        if (rafRef.current === 0) rafRef.current = requestAnimationFrame(flush)
        markReady()
      }),
      subscribe(Events.RDP_READY, (p) => {
        if (p.sessionId !== sessionId) return
        setSize({ w: p.width, h: p.height })
        rendererRef.current?.resize(p.width, p.height)
        markReady()
      }),
      subscribe(Events.RDP_STATE, (p) => {
        if (p.sessionId !== sessionId) return
        setState(p.state)
        if (p.message !== undefined) setMessage(p.message)
      }),
      subscribe(Events.RDP_CLIPBOARD, (p) => {
        if (p.sessionId !== sessionId) return
        setClipboard(p.text)
        if (clipboardShare) void applyRemoteClipboard(p.text)
      }),
      subscribe(Events.RDP_POINTER, (p) => {
        if (p.sessionId !== sessionId) return
        const c = pointerToCursor(p.shape)
        setCursor(c.css)
      }),
      subscribe(Events.RDP_STATS, (p) => {
        if (p.sessionId !== sessionId) return
        setStats({ frames: p.frames, fps: p.fps, kbps: p.kbps })
        markReady()
      }),
      subscribe(Events.RDP_EXIT, (p) => {
        if (p.sessionId !== sessionId) return
        setState(p.crashed ? 'failed' : 'disconnected')
        if (p.crashed) setMessage('远端会话异常中断')
      }),
    ]
    return () => {
      for (const off of offs) off()
    }
  }, [sessionId, flush, clipboardShare, markReady])

  /* ── 输入 ─────────────────────────────────────── */

  /** 把 DOM 坐标换算回**远端桌面坐标**（画布可能被 CSS 缩放） */
  const toRemote = useCallback((e: { clientX: number; clientY: number }): { x: number; y: number } | null => {
    const canvas = canvasRef.current
    if (!canvas) return null
    const rect = canvas.getBoundingClientRect()
    if (rect.width === 0 || rect.height === 0) return null
    const x = Math.floor(((e.clientX - rect.left) / rect.width) * canvas.width)
    const y = Math.floor(((e.clientY - rect.top) / rect.height) * canvas.height)
    return {
      x: Math.max(0, Math.min(canvas.width - 1, x)),
      y: Math.max(0, Math.min(canvas.height - 1, y)),
    }
  }, [])

  const call = useCallback(
    (action: 'sendPointer' | 'sendMouse' | 'sendWheel' | 'sendKey', payload: Record<string, unknown>) => {
      if (!sessionId) return
      void invoke<'rdp', typeof action, Record<string, unknown>, unknown>('rdp', action, {
        sessionId,
        ...payload,
      }).catch(() => undefined)
    },
    [sessionId],
  )

  const onMouse = useCallback(
    (e: React.MouseEvent<HTMLCanvasElement>, kind: 'move' | 'down' | 'up') => {
      if (!sessionId || !ready) return
      const pos = toRemote(e)
      if (!pos) return
      if (kind === 'move') {
        call('sendPointer', { x: pos.x, y: pos.y })
        return
      }
      const button = BUTTONS[e.button]
      if (!button) return
      call('sendMouse', { x: pos.x, y: pos.y, button, down: kind === 'down' })
    },
    [call, ready, sessionId, toRemote],
  )

  const onWheel = useCallback(
    (e: React.WheelEvent<HTMLCanvasElement>) => {
      if (!sessionId || !ready) return
      const pos = toRemote(e)
      if (!pos) return
      // 一格 = 120；向上为正
      const delta = e.deltaY === 0 ? 0 : e.deltaY < 0 ? 1 : -1
      if (delta === 0) return
      call('sendWheel', { x: pos.x, y: pos.y, delta })
    },
    [call, ready, sessionId, toRemote],
  )

  const onKey = useCallback(
    (e: React.KeyboardEvent<HTMLCanvasElement>, down: boolean) => {
      if (!sessionId || !ready || !captureKeys) return
      // 远端是"完整桌面"，几乎所有按键都该发过去；不 preventDefault 的话
      // 空格会滚动页面、Tab 会跳焦点、Alt 会激活菜单
      e.preventDefault()
      call('sendKey', {
        code: e.code,
        key: e.key,
        down,
        ctrl: e.ctrlKey,
        alt: e.altKey,
        shift: e.shiftKey,
      })
    },
    [call, captureKeys, ready, sessionId],
  )

  /** Ctrl+Alt+Del：浏览器抢不到这个组合，只能自己按顺序发 */
  const sendCad = useCallback(async () => {
    if (!sessionId) return
    const send = (code: string, key: string, down: boolean): Promise<unknown> =>
      invoke<'rdp', 'sendKey', Record<string, unknown>, unknown>('rdp', 'sendKey', {
        sessionId,
        code,
        key,
        down,
      })
    try {
      await send('ControlLeft', 'Control', true)
      await send('AltLeft', 'Alt', true)
      await send('Delete', 'Delete', true)
      await send('Delete', 'Delete', false)
      await send('AltLeft', 'Alt', false)
      await send('ControlLeft', 'Control', false)
      toast.ok('已发送 Ctrl+Alt+Del')
    } catch (err) {
      toast.error(`发送失败：${errorText(err)}`)
    }
  }, [sessionId])

  /* ── 剪贴板 ───────────────────────────────────── */

  const onPaste = useCallback(
    (e: React.ClipboardEvent<HTMLCanvasElement>) => {
      if (!sessionId) return
      const text = e.clipboardData.getData('text/plain')
      if (!text) return
      e.preventDefault()
      void invoke<'rdp', 'sendClipboard', Record<string, unknown>, { sent: boolean }>(
        'rdp',
        'sendClipboard',
        { sessionId, text },
      )
        .then((res) => {
          if (!res?.sent) toast.warn('远端剪贴板通道尚未就绪（剪贴板同步暂不可用）')
        })
        .catch(() => undefined)
    },
    [sessionId],
  )

  /* ── 可见性：隐藏时抑制服务端输出 ─────────────── */

  useEffect(() => {
    if (!sessionId) return
    const onVisible = (): void => {
      const hidden = document.visibilityState === 'hidden'
      void invoke('rdp', 'suppressOutput', { sessionId, suppress: hidden }).catch(() => undefined)
      if (!hidden) void invoke('rdp', 'refresh', { sessionId }).catch(() => undefined)
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [sessionId])

  /* ── 样式 ─────────────────────────────────────── */

  const canvasStyle = useMemo<React.CSSProperties>(() => {
    if (scale === 'actual') return { width: size.w, height: size.h }
    // 宽高两条边同时约束：取更紧的那条边，完整显示不裁剪
    const fitted = containSize(stage.width, stage.height, size.w, size.h)
    if (fitted) return { width: fitted.width, height: fitted.height }
    return { maxWidth: '100%', maxHeight: '100%' }
  }, [scale, size, stage.width, stage.height])

  /* 跟随窗口动态改远端分辨率（仅 RDP DisplayControl 支持时） */
  useEffect(() => {
    resizeUnsupportedRef.current = false
    lastResizeTargetRef.current = null
  }, [sessionId])

  useEffect(() => {
    if (!sessionId || !ready || displayMode !== 'follow-window') return
    if (stage.width <= 0 || stage.height <= 0) return
    if (resizeUnsupportedRef.current) return
    const dpr = window.devicePixelRatio || 1
    const targetW = Math.max(320, Math.round((stage.width * dpr) / 2) * 2)
    const targetH = Math.max(240, Math.round((stage.height * dpr) / 2) * 2)
    if (targetW > 8192 || targetH > 8192) return
    const last = lastResizeTargetRef.current
    if (last && Math.abs(last.w - targetW) <= 8 && Math.abs(last.h - targetH) <= 8) return
    if (Math.abs(size.w - targetW) <= 8 && Math.abs(size.h - targetH) <= 8) {
      lastResizeTargetRef.current = { w: targetW, h: targetH }
      return
    }
    let cancelled = false
    let timer = 0
    const request = (left: number): void => {
      if (cancelled) return
      void invoke<'rdp', 'sendResize', { sessionId: string; width: number; height: number }, { supported: boolean; width: number; height: number }>(
        'rdp',
        'sendResize',
        { sessionId, width: targetW, height: targetH },
      )
        .then((res) => {
          if (cancelled) return
          if (res?.supported) {
            lastResizeTargetRef.current = { w: targetW, h: targetH }
            return
          }
          if (left > 0) timer = window.setTimeout(() => request(left - 1), 500)
          else {
            resizeUnsupportedRef.current = true
          }
        })
        .catch(() => {
          if (!cancelled && left > 0) timer = window.setTimeout(() => request(left - 1), 500)
        })
    }
    timer = window.setTimeout(() => request(12), 250)
    return () => {
      cancelled = true
      if (timer) window.clearTimeout(timer)
    }
  }, [sessionId, ready, displayMode, stage.width, stage.height, size.w, size.h])

  return (
    <div className={`rdp${fullscreen.active ? ' rdp--fullscreen' : ''}`} ref={fullscreen.ref}>
      {fullscreen.active ? (
        <div className="rdp-fs-toolbar" role="toolbar" aria-label="全屏工具栏">
          <Button size="sm" variant="outline" onClick={() => void fullscreen.toggle()}>
            退出全屏
          </Button>
          <span className="rdp-fs-toolbar__title">{title}</span>
          <Badge tone={ready ? 'ok' : state === 'failed' ? 'danger' : 'accent'}>
            {STATE_LABEL[state] ?? state}
          </Badge>
          <Button size="sm" variant="ghost" onClick={() => void sendCad()}>
            Ctrl+Alt+Del
          </Button>
          <Button size="sm" variant={scale === 'fit' ? 'outline' : 'ghost'} onClick={() => setScale((s) => (s === 'fit' ? 'actual' : 'fit'))}>
            {scale === 'fit' ? '适应窗口' : '原始尺寸'}
          </Button>
          <Button size="sm" variant={captureKeys ? 'outline' : 'ghost'} onClick={() => setCaptureKeys((v) => !v)}>
            键盘捕获
          </Button>
          {clipboard !== null ? (
            <Button size="sm" variant="outline" onClick={() => { void copyText(clipboard).then(() => toast.ok('已复制远端剪贴板内容')) }}>
              取回剪贴板
            </Button>
          ) : null}
          <IconButton icon="refresh" label="请求远端重画整屏" onClick={() => void (sessionId ? invoke('rdp', 'refresh', { sessionId }).catch(() => undefined) : Promise.resolve())} />
        </div>
      ) : null}
      <div className="t-toolbar rdp-toolbar">
        <Icon name="server" size={15} />
        <span className="panel-title">{title}</span>
        <Badge tone={ready ? 'ok' : state === 'failed' ? 'danger' : 'accent'}>
          {STATE_LABEL[state] ?? state}
        </Badge>
        <span className="term-toolbar__meta">
          {size.w}×{size.h}
          {ready ? ` · ${String(stats.frames)} 帧 · ${stats.fps.toFixed(1)} fps · ${String(stats.kbps)} KB/s` : ''}
        </span>
        <div className="t-toolbar__spacer" />
        <Button size="sm" variant="ghost" icon="refresh" onClick={() => void sendCad()}>
          Ctrl+Alt+Del
        </Button>
        <Button
          size="sm"
          variant={scale === 'fit' ? 'outline' : 'ghost'}
          onClick={() => setScale((s) => (s === 'fit' ? 'actual' : 'fit'))}
          title="在「适应窗口」和「原始尺寸」之间切换"
        >
          {scale === 'fit' ? '适应窗口' : '原始尺寸'}
        </Button>
        <Button
          size="sm"
          variant={captureKeys ? 'outline' : 'ghost'}
          onClick={() => setCaptureKeys((v) => !v)}
          title="关闭后按键不再发给远端，可以用本应用的快捷键"
        >
          键盘捕获
        </Button>
        {clipboard !== null ? (
          <Button
            size="sm"
            variant="outline"
            icon="copy"
            title={clipboard.slice(0, 120)}
            onClick={() => {
              void copyText(clipboard).then(() => toast.ok('已复制远端剪贴板内容'))
            }}
          >
            取回剪贴板
          </Button>
        ) : null}
        <IconButton
          icon="refresh"
          label="请求远端重画整屏"
          onClick={() =>
            void (sessionId
              ? invoke('rdp', 'refresh', { sessionId }).catch(() => undefined)
              : Promise.resolve())
          }
        />
        <IconButton
          icon={fullscreen.active ? 'exit-fullscreen' : 'fullscreen'}
          label={fullscreen.active ? '退出全屏' : '全屏'}
          onClick={() => void fullscreen.toggle()}
        />
      </div>

      {errorMessage ?? (state === 'failed' ? (message ?? '连接失败') : null) ? (
        <div style={{ padding: '10px 12px 0' }}>
          <Banner tone="error">{errorMessage ?? message}</Banner>
        </div>
      ) : null}

      <div className="rdp-stage" ref={stage.ref} onMouseDown={() => setFocused(true)}>
        <canvas
          ref={canvasRef}
          className={`rdp-canvas${ready ? '' : ' rdp-canvas--hidden'}`}
          style={{ ...canvasStyle, cursor }}
          width={size.w}
          height={size.h}
          tabIndex={0}
          onMouseDown={(e) => {
            e.currentTarget.focus()
            onMouse(e, 'down')
          }}
          onMouseUp={(e) => onMouse(e, 'up')}
          onMouseMove={(e) => onMouse(e, 'move')}
          onWheel={onWheel}
          onContextMenu={(e) => e.preventDefault()}
          onKeyDown={(e) => onKey(e, true)}
          onKeyUp={(e) => onKey(e, false)}
          onPaste={onPaste}
          onBlur={() => setFocused(false)}
          aria-label={`远程桌面 ${host}`}
        />

        {!ready ? (
          <div className="rdp-overlay">
            {state === 'failed' ? (
              <EmptyState
                icon="alert-triangle"
                title="画面不可用"
                text={message ?? errorMessage ?? '连接失败或已被远端断开。'}
              />
            ) : (
              <div className="t-loading">
                <span className="t-spinner" aria-hidden />
                <span>{STATE_LABEL[state] ?? state}…</span>
              </div>
            )}
          </div>
        ) : null}
      </div>

      <div className="term-pane__status">
        <span>
          {focused ? '键盘已聚焦（按键直接发给远端）' : '点击画面后键盘生效'}
          {captureKeys ? '' : ' · 键盘捕获已关闭'}
        </span>
        <div style={{ flex: 1 }} />
        <span>自研 RDP 协议栈 · 鼠标/键盘/剪贴板已转发</span>
      </div>
    </div>
  )
}

export default RdpView
