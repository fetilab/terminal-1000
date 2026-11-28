// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

import { describe, expect, it } from 'vitest'
import { ByteWriter } from '../buffer'
import {
  DVC_CMD,
  DVC_MAX_DATA,
  encodeCapsResponse,
  encodeClose,
  encodeCreateResponse,
  encodeData,
  parseDrdynvc,
} from './drdynvc'
import {
  DEFAULT_DISPLAY_CAPS,
  DISPLAYCONTROL_TYPE,
  encodeCaps,
  encodeMonitorLayout,
  parseDisplayControl,
} from './displaycontrol'

describe('DRDYNVC 头部拆位', () => {
  it('cmd 在高 4 位、sp 在中间 2 位、cbId 在低 2 位', () => {
    // CAPS：cmd=5, sp=0, cbId=0 → 0x50
    const caps = new ByteWriter().u8(0x50).u8(0).u16(3).build()
    const p = parseDrdynvc(caps)
    expect(p?.cmd).toBe(DVC_CMD.CAPS)
    expect(p?.sp).toBe(0)
    expect(p?.cbId).toBe(0)
    expect(p?.version).toBe(3)
  })

  it('CREATE 解析出 1 字节通道号与 NUL 结尾的通道名', () => {
    const w = new ByteWriter()
    w.u8((DVC_CMD.CREATE << 4) | 0) // cbId=0 → 1 字节
    w.u8(7)
    w.raw(Buffer.from('Microsoft::Windows::RDS::DisplayControl\0', 'utf8'))
    const p = parseDrdynvc(w.build())
    expect(p?.channelId).toBe(7)
    expect(p?.channelName).toBe('Microsoft::Windows::RDS::DisplayControl')
  })

  it('2 字节通道号（cbId=1）按小端读', () => {
    const w = new ByteWriter()
    w.u8((DVC_CMD.DATA << 4) | 1)
    w.u16(0x1234)
    w.raw(Buffer.from([0xaa, 0xbb]))
    const p = parseDrdynvc(w.build())
    expect(p?.channelId).toBe(0x1234)
    expect(p?.data).toEqual(Buffer.from([0xaa, 0xbb]))
  })

  it('DATA_FIRST 带总长，DATA 不带', () => {
    const w = new ByteWriter()
    w.u8((DVC_CMD.DATA_FIRST << 4) | 0)
    w.u8(3)
    w.u8(200) // 总长
    w.raw(Buffer.alloc(100, 0x11))
    const first = parseDrdynvc(w.build())
    expect(first?.totalLength).toBe(200)
    expect(first?.data?.length).toBe(100)

    const w2 = new ByteWriter()
    w2.u8((DVC_CMD.DATA << 4) | 0)
    w2.u8(3)
    w2.raw(Buffer.alloc(100, 0x11))
    expect(parseDrdynvc(w2.build())?.totalLength).toBeUndefined()
  })

  it('CLOSE 只带通道号', () => {
    const p = parseDrdynvc(encodeClose(9))
    expect(p?.cmd).toBe(DVC_CMD.CLOSE)
    expect(p?.channelId).toBe(9)
    expect(p?.data?.length ?? 0).toBe(0)
  })
})

describe('DRDYNVC 客户端报文', () => {
  it('能力应答：0x50 + pad + version（v1 不带配额）', () => {
    const v1 = encodeCapsResponse(1)
    expect([...v1]).toEqual([0x50, 0x00, 0x01, 0x00])
    // 响应恒为 4 字节：**没有** PriorityCharge 配额（那是 CAPS_REQ 才有的字段）。
    // 多写 8 字节会让服务端读完 4 字节后把剩下的当下一帧，drdynvc 流整体错位。
    const v3 = encodeCapsResponse(3)
    expect(v3.length).toBe(4)
    expect(v3.readUInt16LE(2)).toBe(3)
  })

  it('创建应答：通道号 + CreationStatus', () => {
    const ok = encodeCreateResponse(7, 0)
    expect(ok[0]).toBe((DVC_CMD.CREATE << 4) | 0)
    expect(ok[1]).toBe(7)
    expect(ok.readUInt32LE(2)).toBe(0)

    const fail = encodeCreateResponse(0x1234, 0xc0000225)
    expect(fail[0]).toBe((DVC_CMD.CREATE << 4) | 1)
    expect(fail.readUInt16LE(1)).toBe(0x1234)
    expect(fail.readUInt32LE(3)).toBe(0xc0000225)
  })

  it('数据 PDU 不写长度字段（长度只有 DATA_FIRST 才有）', () => {
    const pdu = encodeData(7, Buffer.from([1, 2, 3]))
    expect(pdu[0]).toBe(DVC_CMD.DATA << 4)
    expect(pdu[1]).toBe(7)
    // 紧跟着就是数据本体，没有长度前缀
    expect([...pdu.subarray(2)]).toEqual([1, 2, 3])
  })

  it('大通道号自动升级成 2 字节', () => {
    const pdu = encodeData(0x1234, Buffer.from([9]))
    expect(pdu[0]).toBe((DVC_CMD.DATA << 4) | 1)
    expect(pdu.readUInt16LE(1)).toBe(0x1234)
    expect(pdu[3]).toBe(9)
  })

  it('单包上限常量留出最坏头部 5 字节', () => {
    expect(DVC_MAX_DATA + 5).toBeLessThanOrEqual(1600)
  })
})

describe('DisplayControl 报文', () => {
  it('能力集：type=5，length=20，三个 u32', () => {
    const caps = encodeCaps()
    expect(caps.length).toBe(20)
    expect(caps.readUInt32LE(0)).toBe(DISPLAYCONTROL_TYPE.CAPS)
    expect(caps.readUInt32LE(4)).toBe(20)
    expect(caps.readUInt32LE(8)).toBe(DEFAULT_DISPLAY_CAPS.maxNumMonitors)
  })

  it('显示器布局：length=56，单屏、主屏、原点，entry 40 字节', () => {
    const pdu = encodeMonitorLayout({ width: 1920, height: 1080 })
    expect(pdu.length).toBe(56)
    expect(pdu.readUInt32LE(0)).toBe(DISPLAYCONTROL_TYPE.MONITOR_LAYOUT)
    expect(pdu.readUInt32LE(4)).toBe(56) // length 含头部自身
    expect(pdu.readUInt32LE(8)).toBe(40) // MonitorLayoutSize
    expect(pdu.readUInt32LE(12)).toBe(1) // NumMonitors

    const base = 16
    expect(pdu.readUInt32LE(base + 0)).toBe(1) // PRIMARY
    expect(pdu.readInt32LE(base + 4)).toBe(0) // left
    expect(pdu.readInt32LE(base + 8)).toBe(0) // top
    expect(pdu.readUInt32LE(base + 12)).toBe(1920)
    expect(pdu.readUInt32LE(base + 16)).toBe(1080)
    expect(pdu.readUInt32LE(base + 20)).toBe(0) // PhysicalWidth
    expect(pdu.readUInt32LE(base + 24)).toBe(0) // PhysicalHeight
    expect(pdu.readUInt32LE(base + 28)).toBe(0) // Orientation
    expect(pdu.readUInt32LE(base + 32)).toBe(100) // DesktopScaleFactor
    expect(pdu.readUInt32LE(base + 36)).toBe(100) // DeviceScaleFactor
  })

  it('宽高夹到 200..8192 且强制偶数', () => {
    expect(encodeMonitorLayout({ width: 101, height: 99 }).readUInt32LE(28)).toBe(200)
    // 101 → 夹到 200；99999 → 8192；奇数 +1
    const big = encodeMonitorLayout({ width: 1921, height: 99999 })
    expect(big.readUInt32LE(28)).toBe(1922)
    expect(big.readUInt32LE(32)).toBe(8192)
  })

  it('缩放只保留合法档位', () => {
    expect(encodeMonitorLayout({ width: 800, height: 600, desktopScaleFactor: 148 }).readUInt32LE(48)).toBe(
      150,
    )
    expect(encodeMonitorLayout({ width: 800, height: 600 }).readUInt32LE(48)).toBe(100)
  })

  it('解析器能吃回自己写的布局', () => {
    const pdu = encodeMonitorLayout({ width: 1280, height: 800 })
    const back = parseDisplayControl(pdu)
    expect(back?.type).toBe(DISPLAYCONTROL_TYPE.MONITOR_LAYOUT)
    expect(back?.layout).toEqual({ width: 1280, height: 800, count: 1 })
  })

  it('解析器认能力集', () => {
    const back = parseDisplayControl(encodeCaps({ maxNumMonitors: 2, maxMonitorAreaFactorA: 3840, maxMonitorAreaFactorB: 2400 }))
    expect(back?.caps).toEqual({ maxNumMonitors: 2, maxMonitorAreaFactorA: 3840, maxMonitorAreaFactorB: 2400 })
  })

  it('不足 8 字节返回 null', () => {
    expect(parseDisplayControl(Buffer.alloc(7))).toBeNull()
  })
})
