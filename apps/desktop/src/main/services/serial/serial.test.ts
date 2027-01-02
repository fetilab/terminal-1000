// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

import { afterEach, describe, expect, it, vi } from 'vitest'
import type { IpcContext } from '../../ipc/router'
import { buildSttyArgs, type SerialDriver, type SerialPortHandle } from './driver'
import { serialHandlers, setSerialDriverForTests, toOpenOptions, SERIAL_BATCH_MS } from './index'

const conn = {
  kind: 'serial' as const,
  id: 's1',
  name: 'console',
  path: '/dev/ttyUSB0',
  baudRate: 115200,
  dataBits: 8 as const,
  stopBits: 1 as const,
  parity: 'none' as const,
  flowControl: 'none' as const,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
}

function fakeDriver() {
  const written: Buffer[] = []
  let events: { onData: (b: Buffer) => void; onClose: (r?: string) => void } | null = null
  let options: unknown = null
  const handle: SerialPortHandle = {
    write: (d) => { written.push(Buffer.from(d)) },
    close: () => { events?.onClose('user') },
  }
  const driver: SerialDriver = {
    async open(opts, ev) {
      options = opts
      events = ev
      return handle
    },
    async listPorts() {
      return [{ path: '/dev/ttyUSB0', label: 'ttyUSB0' }]
    },
  }
  return { driver, written, get events() { return events }, get options() { return options } }
}

afterEach(() => {
  setSerialDriverForTests(null)
  vi.useRealTimers()
})

describe('serial buildSttyArgs', () => {
  it('8N1 无流控', () => {
    expect(buildSttyArgs({ path: '/dev/ttyUSB0', baudRate: 115200, dataBits: 8, stopBits: 1, parity: 'none', flowControl: 'none' })).toEqual([
      '-F', '/dev/ttyUSB0', 'raw', '-echo', '115200', 'cs8', '-cstopb', '-parenb', '-crtscts', '-ixon', '-ixoff', 'min', '1', 'time', '0',
    ])
  })
  it('7E2 RTS/CTS', () => {
    const a = buildSttyArgs({ path: '/dev/ttyS0', baudRate: 9600, dataBits: 7, stopBits: 2, parity: 'even', flowControl: 'rtscts' })
    expect(a).toContain('cs7')
    expect(a).toContain('cstopb')
    expect(a).toContain('parenb')
    expect(a).toContain('-parodd')
    expect(a).toContain('crtscts')
  })
  it('mark/space 校验明确报错', () => {
    expect(() => buildSttyArgs({ path: '/dev/ttyUSB0', baudRate: 9600, dataBits: 8, stopBits: 1, parity: 'mark', flowControl: 'none' })).toThrow(/mark/)
  })
})

describe('serial service（假驱动）', () => {
  it('open 后 ready，输出经 batch 发出，write 编码并按 localEcho 回显，close 清理', async () => {
    const f = fakeDriver()
    setSerialDriverForTests(f.driver)
    const events: Array<{ type: string; payload: any }> = []
    const ctx = { emit: (type: string, payload: any) => events.push({ type, payload }) } as unknown as IpcContext

    const res = (await serialHandlers.open!({ connection: conn }, ctx)) as { sessionId: string }
    expect(res).toEqual({ sessionId: expect.any(String) })
    const sessionId = res.sessionId
    expect(events.map((e) => e.payload.state)).toEqual(['connecting', 'ready'])
    expect(f.options).toEqual({ path: '/dev/ttyUSB0', baudRate: 115200, dataBits: 8, stopBits: 1, parity: 'none', flowControl: 'none' })

    f.events!.onData(Buffer.from('hello\r\n'))
    await new Promise((r) => setTimeout(r, SERIAL_BATCH_MS + 20))
    expect(events.some((e) => e.type === 'SERIAL_DATA' && e.payload.data === 'hello\r\n')).toBe(true)

    const w = serialHandlers.write!({ sessionId, data: 'abc\n' }, ctx)
    expect(w).toEqual({ written: 4 })
    expect(f.written.at(-1)?.toString()).toBe('abc\n')

    const c = serialHandlers.close!({ sessionId }, ctx)
    expect(c).toEqual({ closed: true })
    expect(events.some((e) => e.type === 'SERIAL_CLOSED' && e.payload.sessionId === sessionId)).toBe(true)
  })

  it('listPorts 委托给驱动', async () => {
    const f = fakeDriver()
    setSerialDriverForTests(f.driver)
    expect(await serialHandlers.listPorts!({}, {} as IpcContext)).toEqual({ ports: [{ path: '/dev/ttyUSB0', label: 'ttyUSB0' }] })
  })
})

describe('toOpenOptions', () => {
  it('缺省 8N1 无流控', () => {
    const o = toOpenOptions({ ...conn, dataBits: undefined, stopBits: undefined, parity: undefined, flowControl: undefined } as any)
    expect(o).toMatchObject({ dataBits: 8, stopBits: 1, parity: 'none', flowControl: 'none' })
  })
})
