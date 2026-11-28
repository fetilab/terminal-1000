// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

/**
 * Client Info PDU（[MS-RDPBCGR] 2.2.1.11）。
 *
 * 这是"我是谁、我要什么桌面"的声明，也是**自动登录**的载体：
 * 用户名/口令/域都在这里（NLA 时 CredSSP 已经认证过一次，这里仍要带 ——
 * 服务端用它决定让哪个会话接管，缺了会停在登录界面）。
 *
 * 布局里几个必须记住的点：
 * - 每个字符串字段在 `cb…` 之外**还要额外写一个 NUL**（`cb` 不含它）
 * - ExtendedInfo 在 RDP 5+ 必须带，含 172 字节时区结构
 * - `flags` 缺 `INFO_UNICODE` 会被当成 ANSI 字符串解析 → 用户名变乱码 → 登录失败
 */

import { ByteWriter } from './buffer'

/** Info Packet flags（2.2.1.11.1.1） */
export const INFO = {
  MOUSE: 0x00000001,
  DISABLECTRLALTDEL: 0x00000002,
  AUTOLOGON: 0x00000008,
  UNICODE: 0x00000010,
  MAXIMIZESHELL: 0x00000020,
  LOGONNOTIFY: 0x00000040,
  COMPRESSION: 0x00000080,
  ENABLEWINDOWSKEY: 0x00000100,
  REMOTECONSOLEAUDIO: 0x00002000,
  FORCE_ENCRYPTED_CS_PDU: 0x00004000,
  LOGONERRORS: 0x00010000,
  MOUSE_HAS_WHEEL: 0x00020000,
  NOAUDIOPLAYBACK: 0x00080000,
  VIDEO_DISABLE: 0x00200000,
} as const

/** 性能标志（影响服务端是否发壁纸/动画/主题） */
export const PERF = {
  DISABLE_WALLPAPER: 0x00000001,
  DISABLE_FULLWINDOWDRAG: 0x00000002,
  DISABLE_MENUANIMATIONS: 0x00000004,
  DISABLE_THEMING: 0x00000008,
  DISABLE_CURSOR_SHADOW: 0x00000020,
  DISABLE_CURSORSETTINGS: 0x00000040,
  ENABLE_FONT_SMOOTHING: 0x00000080,
  ENABLE_DESKTOP_COMPOSITION: 0x00000100,
} as const

export type Quality = 'low' | 'balanced' | 'high'

/** 画质档 → 性能标志（与服务端"体验"选项同义） */
export function performanceFlagsFor(quality: Quality): number {
  if (quality === 'low') {
    // 低带宽：关壁纸/主题/动画/全窗拖动/光标阴影，字体平滑也关（省带宽）
    return (
      PERF.DISABLE_WALLPAPER |
      PERF.DISABLE_FULLWINDOWDRAG |
      PERF.DISABLE_MENUANIMATIONS |
      PERF.DISABLE_THEMING |
      PERF.DISABLE_CURSOR_SHADOW |
      PERF.DISABLE_CURSORSETTINGS
    )
  }
  if (quality === 'high') {
    // 高画质：保留壁纸与主题，开字体平滑与桌面合成（避免"经典配色"的违和感）
    return PERF.ENABLE_FONT_SMOOTHING | PERF.ENABLE_DESKTOP_COMPOSITION
  }
  // balanced：关动画与全窗拖动（这两个最吃帧），保留壁纸与主题
  return PERF.DISABLE_FULLWINDOWDRAG | PERF.DISABLE_MENUANIMATIONS | PERF.ENABLE_FONT_SMOOTHING
}

export interface ClientInfoParams {
  username: string
  password: string
  domain: string
  /** 要启动的程序（空 = 默认 shell） */
  alternateShell?: string
  /** 工作目录（空 = 默认） */
  workingDir?: string
  performanceFlags: number
  /** 客户端 IP（服务端日志/策略会看） */
  clientAddress?: string
  clientDir?: string
  /** 是否让服务端自动登录（口令已给定时为 true） */
  autoLogon?: boolean
  /** 是否抑制声音（我们不实现音频重定向） */
  noAudioPlayback?: boolean
}

/** UTF-16LE 字符串 + 结尾 NUL（返回含 NUL 的字节与"不含 NUL"的长度） */
function utf16z(s: string): { buf: Buffer; cb: number } {
  const body = Buffer.from(s, 'utf16le')
  return { buf: Buffer.concat([body, Buffer.alloc(2)]), cb: body.length }
}

/** 172 字节的 TS_TIME_ZONE_INFORMATION：这里写 UTC、无夏令时（服务端可接受） */
function writeTimeZone(w: ByteWriter): void {
  w.u32(0) // Bias
  w.raw(Buffer.alloc(64)) // StandardName（32 个 WCHAR，空）
  w.raw(Buffer.alloc(16)) // StandardDate（SYSTEMTIME，全 0 = 无）
  w.u32(0) // StandardBias
  w.raw(Buffer.alloc(64)) // DaylightName
  w.raw(Buffer.alloc(16)) // DaylightDate
  w.u32(0) // DaylightBias
}

/** 组装 Info Packet 主体（不含 security header / MCS） */
export function encodeInfoPacket(p: ClientInfoParams): Buffer {
  const domain = utf16z(p.domain)
  const user = utf16z(p.username)
  const pass = utf16z(p.password)
  const shell = utf16z(p.alternateShell ?? '')
  const dir = utf16z(p.workingDir ?? '')
  const addr = utf16z(p.clientAddress ?? '127.0.0.1')
  const clientDir = utf16z(p.clientDir ?? 'C:\\Windows\\System32\\mstscax.dll')

  let flags: number =
    INFO.MOUSE |
    INFO.UNICODE |
    INFO.LOGONERRORS |
    INFO.MAXIMIZESHELL |
    INFO.ENABLEWINDOWSKEY |
    INFO.DISABLECTRLALTDEL |
    INFO.MOUSE_HAS_WHEEL |
    INFO.FORCE_ENCRYPTED_CS_PDU
  if (p.autoLogon !== false) flags |= INFO.AUTOLOGON
  if (p.noAudioPlayback !== false) flags |= INFO.NOAUDIOPLAYBACK

  const w = new ByteWriter()
  w.u32(0) // CodePage（Unicode 下无意义）
  w.u32(flags)
  w.u16(domain.cb)
  w.u16(user.cb)
  w.u16(pass.cb)
  w.u16(shell.cb)
  w.u16(dir.cb)
  w.raw(domain.buf)
  w.raw(user.buf)
  w.raw(pass.buf)
  w.raw(shell.buf)
  w.raw(dir.buf)

  // ---- ExtendedInfo ----
  w.u16(2) // clientAddressFamily = AF_INET
  w.u16(addr.buf.length)
  w.raw(addr.buf)
  w.u16(clientDir.buf.length)
  w.raw(clientDir.buf)
  writeTimeZone(w)
  w.u32(0) // clientSessionId
  w.u32(p.performanceFlags >>> 0)
  w.u16(0) // cbAutoReconnectCookie（不请求自动重连 cookie）
  return w.build()
}
