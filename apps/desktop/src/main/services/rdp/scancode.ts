// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

/**
 * DOM `KeyboardEvent.code` → PS/2 Set 1 扫描码。
 *
 * ## 为什么不能用 keyCode
 * `keyCode` 是"字符相关"的（受键盘布局与 Shift 影响），RDP 要的是**物理键位**。
 * 用 keyCode 会在换布局（法语 AZERTY、中文输入法激活）时打出发散的字符。
 * `code` 是物理键位（`KeyA` 永远是 A 键的位置），正是扫描码要的东西。
 *
 * ## 扩展键
 * 方向键、Home/End、右 Ctrl/Alt、小键盘回车等用的是 `E0` 前缀（extended 标志）。
 * 不带这个标志，远端会把"上箭头"识别成数字键盘的 8。
 */

export interface ScanCode {
  code: number
  extended: boolean
}

const PLAIN: Record<string, number> = {
  Escape: 0x01,
  Digit1: 0x02,
  Digit2: 0x03,
  Digit3: 0x04,
  Digit4: 0x05,
  Digit5: 0x06,
  Digit6: 0x07,
  Digit7: 0x08,
  Digit8: 0x09,
  Digit9: 0x0a,
  Digit0: 0x0b,
  Minus: 0x0c,
  Equal: 0x0d,
  Backspace: 0x0e,
  Tab: 0x0f,
  KeyQ: 0x10,
  KeyW: 0x11,
  KeyE: 0x12,
  KeyR: 0x13,
  KeyT: 0x14,
  KeyY: 0x15,
  KeyU: 0x16,
  KeyI: 0x17,
  KeyO: 0x18,
  KeyP: 0x19,
  BracketLeft: 0x1a,
  BracketRight: 0x1b,
  Enter: 0x1c,
  ControlLeft: 0x1d,
  KeyA: 0x1e,
  KeyS: 0x1f,
  KeyD: 0x20,
  KeyF: 0x21,
  KeyG: 0x22,
  KeyH: 0x23,
  KeyJ: 0x24,
  KeyK: 0x25,
  KeyL: 0x26,
  Semicolon: 0x27,
  Quote: 0x28,
  Backquote: 0x29,
  ShiftLeft: 0x2a,
  Backslash: 0x2b,
  KeyZ: 0x2c,
  KeyX: 0x2d,
  KeyC: 0x2e,
  KeyV: 0x2f,
  KeyB: 0x30,
  KeyN: 0x31,
  KeyM: 0x32,
  Comma: 0x33,
  Period: 0x34,
  Slash: 0x35,
  ShiftRight: 0x36,
  NumpadMultiply: 0x37,
  AltLeft: 0x38,
  Space: 0x39,
  CapsLock: 0x3a,
  F1: 0x3b,
  F2: 0x3c,
  F3: 0x3d,
  F4: 0x3e,
  F5: 0x3f,
  F6: 0x40,
  F7: 0x41,
  F8: 0x42,
  F9: 0x43,
  F10: 0x44,
  NumLock: 0x45,
  ScrollLock: 0x46,
  Numpad7: 0x47,
  Numpad8: 0x48,
  Numpad9: 0x49,
  NumpadSubtract: 0x4a,
  Numpad4: 0x4b,
  Numpad5: 0x4c,
  Numpad6: 0x4d,
  NumpadAdd: 0x4e,
  Numpad1: 0x4f,
  Numpad2: 0x50,
  Numpad3: 0x51,
  Numpad0: 0x52,
  NumpadDecimal: 0x53,
  IntlBackslash: 0x56,
  F11: 0x57,
  F12: 0x58,
  NumpadEqual: 0x59,
  F13: 0x64,
}

const EXTENDED: Record<string, number> = {
  NumpadEnter: 0x1c,
  ControlRight: 0x1d,
  NumpadDivide: 0x35,
  PrintScreen: 0x37,
  AltRight: 0x38,
  Home: 0x47,
  ArrowUp: 0x48,
  PageUp: 0x49,
  ArrowLeft: 0x4b,
  ArrowRight: 0x4d,
  End: 0x4f,
  ArrowDown: 0x50,
  PageDown: 0x51,
  Insert: 0x52,
  Delete: 0x53,
  MetaLeft: 0x5b,
  MetaRight: 0x5c,
  ContextMenu: 0x5d,
  AudioVolumeMute: 0x20,
  AudioVolumeDown: 0x2e,
  AudioVolumeUp: 0x30,
  MediaTrackNext: 0x19,
  MediaTrackPrevious: 0x10,
  MediaStop: 0x24,
  MediaPlayPause: 0x22,
}

/** 返回 null 表示这个键没有扫描码（交给 Unicode 路径或直接忽略） */
export function scanCodeFor(code: string): ScanCode | null {
  const ext = EXTENDED[code]
  if (ext !== undefined) return { code: ext, extended: true }
  const plain = PLAIN[code]
  if (plain !== undefined) return { code: plain, extended: false }
  return null
}

/**
 * 输入事件的统一表示（渲染层 → 主进程）。
 *
 * 同时带 `code` 与 `key`：`code` 能映射成扫描码就走扫描码（物理键位，
 * 修饰键/组合键才正确）；映射不到（输入法上屏的中文、emoji、死键）就走
 * Unicode 事件，否则中文根本打不出来。
 */
export interface KeyInput {
  code: string
  key: string
  down: boolean
  /** 修饰键状态（组合键走 Unicode 时要带，否则 Ctrl+C 会变成打一个 'c'） */
  ctrl?: boolean
  alt?: boolean
  shift?: boolean
}

/** 是否该走 Unicode 事件：单个字符且不是纯 ASCII 控制字符 */
export function needsUnicode(input: KeyInput): number | null {
  if (!input.down) return null
  // 有 Ctrl/Alt 时不走 Unicode：那是组合键，必须用扫描码
  if (input.ctrl === true || input.alt === true) return null
  const k = input.key
  if (k.length === 0) return null
  if (k.length === 1) {
    const cp = k.codePointAt(0) ?? 0
    // ASCII 可见字符交给扫描码（远端按自己的键盘布局处理更准）
    if (cp >= 0x20 && cp < 0x7f) return null
    return cp
  }
  // 多码元的（emoji）只取第一个码点
  const cp = k.codePointAt(0) ?? 0
  return cp === 0 ? null : cp
}
