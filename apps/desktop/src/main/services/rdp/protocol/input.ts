// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

/**
 * Fastpath 输入事件编码（[MS-RDPBCGR] 2.2.8.1.2）。
 *
 * 一个事件 = `eventHeader(1B)` + 负载。`eventHeader` 的高 3 位是事件类型
 * （0=扫描码、1=鼠标、4=Unicode），低 5 位是标志（松开/扩展键）。
 *
 * 为什么键盘要分"扫描码"和"Unicode"两条路：
 * - 扫描码是物理键位，远端按**它自己的**键盘布局解释 —— Ctrl+C、Alt+Tab、
 *   方向键这些必须走扫描码，否则远端收不到组合键与功能键
 * - Unicode 是"我要输入这个字符"，适合输入法/中文/符号
 * 两者混用会造成"中文能打但 Ctrl+C 没反应"这类怪现象，所以分开 API。
 */

import { ByteWriter } from './buffer'

export const KBDFLAGS = {
  RELEASE: 0x01,
  EXTENDED: 0x02,
  EXTENDED1: 0x04,
} as const

/** 鼠标指针标志（2.2.8.1.2.1.4） */
export const PTRFLAGS = {
  MOVE: 0x0800,
  DOWN: 0x8000,
  BUTTON1: 0x1000,
  BUTTON2: 0x2000,
  BUTTON3: 0x4000,
  WHEEL: 0x0200,
  HWHEEL: 0x0400,
  WHEEL_NEGATIVE: 0x0100,
  HWHEEL_NEGATIVE: 0x0400,
} as const

const EVENT = {
  SCANCODE: 0,
  MOUSE: 1,
  UNICODE: 4,
} as const

/**
 * 一个完整的 fastpath 输入 PDU：`fpInputHeader` + PER 长度 + 事件负载。
 *
 * 踩过的坑：`fpInputHeader` 里虽然有 `numberEvents` 字段，但**单事件的 PDU 也必须带
 * 长度字段**。早期版本把 `numberEvents` 直接写成 1 而不写长度，服务端会拿事件的
 * 第一个字节当长度去解析，然后判定"剩下的字节不是合法 PDU"并立刻断开连接 ——
 * 现象是"一连上能出画面，一动鼠标会话就没了"。
 *
 * `fpInputHeader` 布局：action(2b)=0 | numberEvents(4b) | pad(2b)。
 * 单事件时 numberEvents 可以是 0，真正的边界靠长度字段（与输出方向的 fastpath 一致，
 * 长度**包含**头部自身和长度字段）。
 */
export function encodeFastpathInput(events: Buffer): Buffer {
  const w = new ByteWriter()
  // fpInputHeader：action(2b)=0（fastpath）| numEvents(4b)=1 | flags(2b)=0
  w.u8(0x04)
  // length1：**整个 PDU** 的长度（含头部与长度字段本身）。
  // 0x80 以上换成 2 字节：低 7 位在高字节，最高位置 1。
  let lenField = 1
  let total = 1 + lenField + events.length
  if (total >= 0x80) {
    lenField = 2
    total = 1 + lenField + events.length
  }
  if (lenField === 1) w.u8(total)
  else w.u16be(0x8000 | (total & 0x3fff))
  w.raw(events)
  return w.build()
}

export class FastpathInputEncoder {
  private width = 1024
  private height = 768

  constructor(width: number, height: number) {
    this.width = width
    this.height = height
  }

  setSize(width: number, height: number): void {
    this.width = width
    this.height = height
  }

  keyScancode(code: number, extended = false, released = false): Buffer {
    const flags = (released ? KBDFLAGS.RELEASE : 0) | (extended ? KBDFLAGS.EXTENDED : 0)
    const b = Buffer.alloc(2)
    b[0] = (flags | (EVENT.SCANCODE << 5)) & 0xff
    b[1] = code & 0xff
    return b
  }

  keyUnicode(char: number, released = false): Buffer {
    const flags = released ? KBDFLAGS.RELEASE : 0
    const b = Buffer.alloc(3)
    b[0] = (flags | (EVENT.UNICODE << 5)) & 0xff
    b.writeUInt16LE(char & 0xffff, 1)
    return b
  }

  mouseMove(x: number, y: number): Buffer {
    return this.mouse(PTRFLAGS.MOVE, x, y)
  }

  mouseButton(button: 'left' | 'right' | 'middle', down: boolean, x: number, y: number): Buffer {
    const flag =
      button === 'left' ? PTRFLAGS.BUTTON1 : button === 'right' ? PTRFLAGS.BUTTON2 : PTRFLAGS.BUTTON3
    return this.mouse(flag | (down ? PTRFLAGS.DOWN : 0), x, y)
  }

  mouseWheel(delta: number, x: number, y: number): Buffer {
    // delta > 0 = 向上滚（远端 yPos 收负数表示向上）
    const negative = delta > 0
    const steps = Math.min(0xff, Math.abs(Math.trunc(delta)))
    const b = Buffer.alloc(7)
    b[0] = (EVENT.MOUSE << 5) & 0xff
    b.writeUInt16LE(PTRFLAGS.WHEEL | (negative ? PTRFLAGS.WHEEL_NEGATIVE : 0), 1)
    b.writeUInt16LE(this.clampX(x), 3)
    b.writeUInt16LE(negative ? -steps & 0xffff : steps, 5)
    return b
  }

  private mouse(flags: number, x: number, y: number): Buffer {
    const b = Buffer.alloc(7)
    b[0] = (EVENT.MOUSE << 5) & 0xff
    b.writeUInt16LE(flags, 1)
    b.writeUInt16LE(this.clampX(x), 3)
    b.writeUInt16LE(this.clampY(y), 5)
    return b
  }

  private clampX(x: number): number {
    return Math.max(0, Math.min(this.width - 1, Math.trunc(x)))
  }

  private clampY(y: number): number {
    return Math.max(0, Math.min(this.height - 1, Math.trunc(y)))
  }
}

/**
 * 浏览器/RN 的 `KeyboardEvent` → RDP 扫描码。
 *
 * 这里维护的是**PC/AT Set 1** 的扫描码（RDP 用的就是这套），并且只覆盖
 * 常用键：字母数字、功能键、编辑键、方向键、修饰键、小键盘。没覆盖的键
 * 调用方应回退到 Unicode 路径（还能打出字符）。
 */
export const SCANCODE: Record<string, number> = {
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
  F11: 0x57,
  F12: 0x58,
  NumpadEnter: 0x1c, // 扩展键（见 EXTENDED_KEYS）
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
}

/** 需要 E0 前缀的键（右 Ctrl/Alt、小键盘回车、方向键、Home/End 等） */
export const EXTENDED_KEYS = new Set([
  'ControlRight',
  'AltRight',
  'NumpadEnter',
  'NumpadDivide',
  'PrintScreen',
  'Home',
  'End',
  'PageUp',
  'PageDown',
  'Insert',
  'Delete',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'MetaLeft',
  'MetaRight',
  'ContextMenu',
])
