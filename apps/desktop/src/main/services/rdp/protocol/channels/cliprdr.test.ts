// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

import { describe, expect, it } from 'vitest'
import {
  CF,
  CLIPRDR_FLAG,
  CLIPRDR_MSG,
  CliprdrChannel,
  decodeAnsiText,
  decodeUnicodeText,
  encodeClientCaps,
  encodeCliprdr,
  encodeFormatDataRequest,
  encodeFormatDataResponse,
  encodeFormatList,
  encodeMonitorReady,
  encodeUnicodeText,
  parseCliprdr,
  parseFormatList,
  type CliprdrFormat,
} from './cliprdr'

describe('CLIPRDR 报文编解码', () => {
  it('头部 8 字节，dataLen 只算数据部分', () => {
    const pdu = encodeCliprdr(CLIPRDR_MSG.FORMAT_DATA_REQUEST, 0, Buffer.from([13, 0, 0, 0]))
    expect(pdu.length).toBe(12)
    expect(pdu.readUInt16LE(0)).toBe(0x0004)
    expect(pdu.readUInt16LE(2)).toBe(0)
    expect(pdu.readUInt32LE(4)).toBe(4)
    const msg = parseCliprdr(pdu)
    expect(msg).not.toBeNull()
    expect(msg?.msgType).toBe(CLIPRDR_MSG.FORMAT_DATA_REQUEST)
    expect(msg?.data).toEqual(Buffer.from([13, 0, 0, 0]))
  })

  it('dataLen 超过实际长度时按剩余取，不抛异常', () => {
    const pdu = Buffer.alloc(10)
    pdu.writeUInt16LE(CLIPRDR_MSG.FORMAT_LIST, 0)
    pdu.writeUInt32LE(9999, 4)
    const msg = parseCliprdr(pdu)
    expect(msg?.data.length).toBe(2)
  })

  it('头部不足 8 字节返回 null', () => {
    expect(parseCliprdr(Buffer.alloc(7))).toBeNull()
  })

  it('能力集：一个通用能力集，长度 12，声明长格式名', () => {
    const pdu = encodeClientCaps(true)
    // 8 字节通道头 + cCapabilitiesSets/pad(4) + 12
    expect(pdu.length).toBe(8 + 4 + 12)
    expect(pdu.readUInt16LE(8)).toBe(1) // cCapabilitiesSets
    expect(pdu.readUInt16LE(10)).toBe(0) // pad
    expect(pdu.readUInt16LE(12)).toBe(1) // CB_CAPSTYPE_GENERAL
    expect(pdu.readUInt16LE(14)).toBe(12) // lengthCapability
    // 默认跟 Windows 的 rdpclip 对齐：v2（长格式名从 v2 才有，声明 v1 却带
    // USE_LONG_FORMAT_NAMES 是自相矛盾的）
    expect(pdu.readUInt32LE(16)).toBe(2) // versionCode = CB_CAPS_VERSION_2
    expect(pdu.readUInt32LE(20)).toBe(0x0002) // USE_LONG_FORMAT_NAMES
  })

  it('能力集：服务端只支持 v1 时降到 v1 且不带长格式名', () => {
    const pdu = encodeClientCaps(false, 1)
    expect(pdu.readUInt32LE(16)).toBe(1)
    expect(pdu.readUInt32LE(20)).toBe(0)
  })

  it('格式列表带长名字可以原样读回', () => {
    const formats: CliprdrFormat[] = [{ id: CF.UNICODETEXT }, { id: 0xc0a5, name: 'HTML Format' }]
    const pdu = encodeFormatList(formats, true)
    const msg = parseCliprdr(pdu)
    expect(msg).not.toBeNull()
    const back = parseFormatList(msg!, true)
    expect(back).toEqual([{ id: 13 }, { id: 0xc0a5, name: 'HTML Format' }])
  })

  it('不开长名字时只写 4 字节 id', () => {
    const pdu = encodeFormatList([{ id: CF.UNICODETEXT }, { id: CF.TEXT }], false)
    expect(pdu.length).toBe(8 + 8)
    const back = parseFormatList(parseCliprdr(pdu)!, false)
    expect(back.map((f) => f.id)).toEqual([13, 1])
  })

  it('开长名字时名字是 UTF-16LE + 双字节 NUL（空名字 = 0x0000，不是单字节）', () => {
    const pdu = encodeFormatList([{ id: CF.UNICODETEXT }, { id: CF.TEXT }], true)
    // 8 头 + (4+2) + (4+2)：空名字占两个 0x00
    expect(pdu.length).toBe(8 + 12)
    const back = parseFormatList(parseCliprdr(pdu)!, true)
    expect(back).toEqual([{ id: 13 }, { id: 1 }])
  })

  it('非空格式名按 UTF-16LE 往返（真实格式名场景）', () => {
    const pdu = encodeFormatList([{ id: 0xc000, name: 'text/plain' }, { id: CF.UNICODETEXT }], true)
    const back = parseFormatList(parseCliprdr(pdu)!, true)
    expect(back).toEqual([{ id: 0xc000, name: 'text/plain' }, { id: 13 }])
  })
})

describe('CF_UNICODETEXT 载荷', () => {
  it('编码补 NUL 终止符，解码忽略它', () => {
    const buf = encodeUnicodeText('hello')
    expect(buf.length).toBe(12) // 5 字符 + NUL
    expect(buf.readUInt16LE(10)).toBe(0)
    expect(decodeUnicodeText(buf)).toBe('hello')
  })

  it('中文与 emoji（代理对）往返无损', () => {
    const text = '终端 1000 🚀 剪贴板'
    expect(decodeUnicodeText(encodeUnicodeText(text))).toBe(text)
  })

  it('没有 NUL 结尾也能解（部分服务端不补）', () => {
    const raw = Buffer.from('abc', 'utf16le')
    expect(decodeUnicodeText(raw)).toBe('abc')
  })

  it('奇数长度截掉尾巴而不是产出半个字符', () => {
    const raw = Buffer.concat([Buffer.from('a', 'utf16le'), Buffer.from([0x41])])
    expect(decodeUnicodeText(raw)).toBe('a')
  })

  it('CF_TEXT 按单字节读到 NUL 为止', () => {
    expect(decodeAnsiText(Buffer.from('hi\0tail', 'latin1'))).toBe('hi')
  })
})

/** 收集通道发出的 PDU，方便断言顺序 */
function harness(): { ch: CliprdrChannel; sent: Buffer[]; remote: string[] } {
  const sent: Buffer[] = []
  const remote: string[] = []
  const ch = new CliprdrChannel({
    send: (pdu) => sent.push(pdu),
    remoteText: (t) => remote.push(t),
  })
  return { ch, sent, remote }
}

const types = (pdus: Buffer[]): number[] => pdus.map((p) => p.readUInt16LE(0))

describe('CLIPRDR 状态机', () => {
  it('MONITOR_READY 之后先发能力集、再发空格式表（本地无文本）', () => {
    const { ch, sent } = harness()
    expect(ch.isReady).toBe(false)
    ch.handle(encodeMonitorReady())
    expect(ch.isReady).toBe(true)
    // 顺序不能反：先能力集后格式列表，否则服务端按无长名字解析
    expect(types(sent)).toEqual([CLIPRDR_MSG.CLIP_CAPS, CLIPRDR_MSG.FORMAT_LIST])
    // 本地没有文本时必须是**空表**（只有 8 字节头，dataLen=0），对齐真客户端；
    // 发非空表时 rdpclip 会回 RESPONSE_OK 然后不再转发任何东西。
    expect(sent[1]!.length).toBe(8)
    expect(sent[1]!.readUInt32LE(4)).toBe(0)
    expect(parseFormatList(parseCliprdr(sent[1]!)!, false)).toEqual([])
  })

  it('连接前本地已有文本：MONITOR_READY 声明的就是非空表', () => {
    const { ch, sent } = harness()
    // 通道未就绪时 setLocalText 只记住内容，不发送
    ch.setLocalText('hello')
    expect(sent).toEqual([])
    ch.handle(encodeMonitorReady())
    expect(types(sent)).toEqual([CLIPRDR_MSG.CLIP_CAPS, CLIPRDR_MSG.FORMAT_LIST])
    const list = parseFormatList(parseCliprdr(sent[1]!)!, false)
    expect(list.map((f) => f.id)).toEqual([CF.UNICODETEXT, CF.TEXT])
  })

  it('远端声明格式后：先 LOCK、再回 FORMAT_LIST_RESPONSE、再请求 Unicode 数据', () => {
    const { ch, sent } = harness()
    ch.handle(encodeMonitorReady())
    sent.length = 0
    const list = encodeFormatList([{ id: CF.DIB }, { id: CF.UNICODETEXT }], false)
    ch.handle(list)
    // 真客户端顺序：LOCK_CLIPDATA → FORMAT_LIST_RESPONSE → FORMAT_DATA_REQUEST
    expect(types(sent)).toEqual([
      CLIPRDR_MSG.LOCK_CLIPDATA,
      CLIPRDR_MSG.FORMAT_LIST_RESPONSE,
      CLIPRDR_MSG.FORMAT_DATA_REQUEST,
    ])
    expect(sent[1]!.readUInt16LE(2)).toBe(CLIPRDR_FLAG.RESPONSE_OK)
    expect(sent[2]!.readUInt32LE(8)).toBe(CF.UNICODETEXT)
  })

  it('远端只有 CF_TEXT 时退一步请求 1 号格式', () => {
    const { ch, sent } = harness()
    ch.handle(encodeMonitorReady())
    sent.length = 0
    ch.handle(encodeFormatList([{ id: CF.TEXT }], false))
    const req = sent.find((p) => p.readUInt16LE(0) === CLIPRDR_MSG.FORMAT_DATA_REQUEST)
    expect(req!.readUInt32LE(8)).toBe(CF.TEXT)
  })

  it('远端没有我们认识的格式时只 LOCK + 回执、不发请求', () => {
    const { ch, sent } = harness()
    ch.handle(encodeMonitorReady())
    sent.length = 0
    ch.handle(encodeFormatList([{ id: CF.DIB }], false))
    expect(types(sent)).toEqual([CLIPRDR_MSG.LOCK_CLIPDATA, CLIPRDR_MSG.FORMAT_LIST_RESPONSE])
  })

  it('连续两次 FORMAT_LIST：先解锁上一个 id 再锁定新 id', () => {
    const { ch, sent } = harness()
    ch.handle(encodeMonitorReady())
    sent.length = 0
    ch.handle(encodeFormatList([{ id: CF.UNICODETEXT }], false))
    // LOCK(1) + RESPONSE + DATA_REQUEST
    expect(sent[0]!.readUInt32LE(8)).toBe(1)
    sent.length = 0
    ch.handle(encodeFormatList([{ id: CF.UNICODETEXT }], false))
    // UNLOCK(1) → LOCK(2) → RESPONSE
    expect(types(sent).slice(0, 3)).toEqual([
      CLIPRDR_MSG.UNLOCK_CLIPDATA,
      CLIPRDR_MSG.LOCK_CLIPDATA,
      CLIPRDR_MSG.FORMAT_LIST_RESPONSE,
    ])
    expect(sent[0]!.readUInt32LE(8)).toBe(1)
    expect(sent[1]!.readUInt32LE(8)).toBe(2)
  })

  it('取到数据后自动解锁', () => {
    const { ch, sent } = harness()
    ch.handle(encodeMonitorReady())
    ch.handle(encodeFormatList([{ id: CF.UNICODETEXT }], false))
    sent.length = 0
    ch.handle(encodeFormatDataResponse(encodeUnicodeText('远端文本')))
    expect(types(sent)).toEqual([CLIPRDR_MSG.UNLOCK_CLIPDATA])
  })

  it('收到 FORMAT_DATA_RESPONSE 后回调解码文本', () => {
    const { ch, sent, remote } = harness()
    ch.handle(encodeMonitorReady())
    ch.handle(encodeFormatList([{ id: CF.UNICODETEXT }], false))
    sent.length = 0
    ch.handle(encodeFormatDataResponse(encodeUnicodeText('远端复制的内容')))
    expect(remote).toEqual(['远端复制的内容'])
  })

  it('失败应答不产生回调', () => {
    const { ch, remote } = harness()
    ch.handle(encodeMonitorReady())
    ch.handle(
      encodeCliprdr(CLIPRDR_MSG.FORMAT_DATA_RESPONSE, CLIPRDR_FLAG.RESPONSE_FAIL, Buffer.alloc(0)),
    )
    expect(remote).toEqual([])
  })

  it('远端请求文本时回我们本地的内容（含 NUL）', () => {
    const { ch, sent } = harness()
    ch.handle(encodeMonitorReady())
    ch.setLocalText('本机复制')
    sent.length = 0
    ch.handle(encodeFormatDataRequest(CF.UNICODETEXT))
    expect(types(sent)).toEqual([CLIPRDR_MSG.FORMAT_DATA_RESPONSE])
    expect(sent[0]!.readUInt16LE(2)).toBe(CLIPRDR_FLAG.RESPONSE_OK)
    expect(decodeUnicodeText(sent[0]!.subarray(8))).toBe('本机复制')
  })

  it('远端请求我们不支持的格式时回失败而不是空数据', () => {
    const { ch, sent } = harness()
    ch.handle(encodeMonitorReady())
    sent.length = 0
    ch.handle(encodeFormatDataRequest(CF.DIB))
    expect(sent[0]!.readUInt16LE(2)).toBe(CLIPRDR_FLAG.RESPONSE_FAIL)
  })

  it('本地文本没变不重复声明（避免剪贴板风暴）', () => {
    const { ch, sent } = harness()
    ch.handle(encodeMonitorReady())
    sent.length = 0
    ch.setLocalText('同一份')
    ch.setLocalText('同一份')
    expect(types(sent)).toEqual([CLIPRDR_MSG.FORMAT_LIST])
  })

  it('通道没就绪时本地复制不发出任何东西', () => {
    const { ch, sent } = harness()
    ch.setLocalText('太早')
    expect(sent).toEqual([])
  })

  it('文件剪贴板类消息认识但忽略，不打断文本通道', () => {
    const { ch, sent, remote } = harness()
    ch.handle(encodeMonitorReady())
    sent.length = 0
    ch.handle(encodeCliprdr(CLIPRDR_MSG.TEMP_DIRECTORY, 0, Buffer.from('C:\\temp\0')))
    ch.handle(encodeCliprdr(CLIPRDR_MSG.LOCK_CLIPDATA, 0, Buffer.from([1, 0, 0, 0])))
    expect(sent).toEqual([])
    expect(remote).toEqual([])
  })

  it('截断的报文不会抛异常', () => {
    const { ch } = harness()
    const pdu = encodeFormatList([{ id: CF.UNICODETEXT }], true)
    for (const cut of [1, 4, 7, 9, 11]) {
      expect(() => ch.handle(pdu.subarray(0, cut))).not.toThrow()
    }
  })
})
