// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

/**
 * 串口底层驱动（Linux / macOS）。
 *
 * 设计取舍：
 * - 用系统自带 `stty` 配置 termios（波特率/数据位/停止位/校验/流控/raw 模式），
 *   再用 Node `fs` 以 O_RDWR | O_NOCTTY | O_NONBLOCK 打开设备并轮询读取。
 *   这样**不引入原生模块**（serialport 需要 electron-rebuild，会拖累全平台打包）。
 * - 阻塞读（createReadStream）在关闭时可能卡住 fd，O_NONBLOCK 轮询可以干净收尾。
 * - Windows 没有 POSIX termios，如实返回 UNSUPPORTED（提示用 WSL/Linux）。
 */

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import {
  closeSync,
  constants,
  existsSync,
  openSync,
  readdirSync,
  readSync,
  writeSync,
} from 'node:fs'
import { AppError } from '../../errors'

const execFileAsync = promisify(execFile)

/** 轮询读间隔：串口常见上限 921600bps ≈ 92KB/s，5ms 一次足够及时 */
export const SERIAL_POLL_MS = 5

export type SerialParity = 'none' | 'odd' | 'even' | 'mark' | 'space'
export type SerialFlowControl = 'none' | 'rtscts' | 'xonxoff'

export interface SerialPortInfo {
  path: string
  label?: string
}

export interface SerialOpenOptions {
  path: string
  baudRate: number
  dataBits: 5 | 6 | 7 | 8
  stopBits: 1 | 2
  parity: SerialParity
  flowControl: SerialFlowControl
}

export interface SerialPortEvents {
  onData: (chunk: Buffer) => void
  onClose: (reason?: string) => void
}

export interface SerialPortHandle {
  write(data: Buffer): void
  close(): void
}

export interface SerialDriver {
  open(options: SerialOpenOptions, events: SerialPortEvents): Promise<SerialPortHandle>
  listPorts(): Promise<SerialPortInfo[]>
}

/** 生成 `stty -F <path> ...` 的参数（导出供单测精确断言） */
export function buildSttyArgs(options: SerialOpenOptions): string[] {
  if (options.parity === 'mark' || options.parity === 'space') {
    throw AppError.badRequest(
      '串口校验位 mark/space 在 Linux/macOS 的 termios 中不受支持，请使用 none / odd / even',
    )
  }
  // 注意顺序：raw 会复位 -ixon/-ixoff 等，因此流控开关必须放在 raw 之后
  const args = ['-F', options.path, 'raw', '-echo', String(options.baudRate), `cs${options.dataBits}`]
  args.push(options.stopBits === 2 ? 'cstopb' : '-cstopb')
  if (options.parity === 'odd') args.push('parenb', 'parodd')
  else if (options.parity === 'even') args.push('parenb', '-parodd')
  else args.push('-parenb')
  if (options.flowControl === 'rtscts') args.push('crtscts', '-ixon', '-ixoff')
  else if (options.flowControl === 'xonxoff') args.push('-crtscts', 'ixon', 'ixoff')
  else args.push('-crtscts', '-ixon', '-ixoff')
  args.push('min', '1', 'time', '0')
  return args
}

function errorText(err: unknown): string {
  const e = err as { stderr?: string | Buffer; message?: string }
  const stderr = typeof e?.stderr === 'string' ? e.stderr : e?.stderr?.toString?.() ?? ''
  return (stderr || e?.message || '').trim()
}

/** 真实驱动：stty 配置 + 非阻塞 fd 轮询读 */
export function createPosixSerialDriver(): SerialDriver {
  return {
    async open(options, events) {
      if (process.platform === 'win32') {
        throw AppError.unsupported('Windows 暂不支持串口连接（当前串口支持 Linux / macOS）')
      }
      const path = options.path.trim()
      if (path === '') throw AppError.badRequest('串口设备路径不能为空')
      if (!existsSync(path)) {
        throw AppError.badRequest(
          `找不到串口设备：${path}（请确认设备已插入，或用「刷新端口」重新枚举）`,
        )
      }
      const sttyArgs = buildSttyArgs({ ...options, path })
      try {
        await execFileAsync('stty', sttyArgs, { timeout: 5000 })
      } catch (err) {
        const e = err as { code?: string }
        if (e?.code === 'ENOENT') {
          throw AppError.unsupported('系统缺少 stty 命令，无法配置串口参数')
        }
        const detail = errorText(err)
        if (/permission denied|不允许的操作/i.test(detail)) {
          throw AppError.badRequest(
            `无法配置串口 ${path}：权限不足（请将当前用户加入 dialout 组：sudo usermod -aG dialout $USER，重新登录后生效）`,
          )
        }
        throw AppError.badRequest(`配置串口 ${path} 失败：${detail || 'stty 返回错误'}`)
      }
      const C = constants as unknown as Record<string, number | undefined>
      const flags = constants.O_RDWR | (C['O_NOCTTY'] ?? 0) | (C['O_NONBLOCK'] ?? 0)
      let fd: number
      try {
        fd = openSync(path, flags)
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code
        const detail = (err as Error).message
        if (code === 'EACCES' || code === 'EPERM') {
          throw AppError.badRequest(
            `无法打开串口 ${path}：权限不足（请将当前用户加入 dialout 组：sudo usermod -aG dialout $USER，重新登录后生效）`,
          )
        }
        if (code === 'EBUSY') {
          throw AppError.badRequest(`串口 ${path} 被其它程序占用（请先关闭占用它的程序）`)
        }
        throw AppError.badRequest(`无法打开串口 ${path}：${detail}`)
      }

      let closed = false
      let timer: ReturnType<typeof setInterval> | null = null
      const buffer = Buffer.alloc(64 * 1024)
      const finish = (reason?: string): void => {
        if (closed) return
        closed = true
        if (timer !== null) {
          clearInterval(timer)
          timer = null
        }
        try {
          closeSync(fd)
        } catch {
          /* fd 可能已被内核关闭（设备拔出） */
        }
        events.onClose(reason)
      }

      timer = setInterval(() => {
        if (closed) return
        try {
          const n = readSync(fd, buffer, 0, buffer.length, null)
          if (n > 0) events.onData(Buffer.from(buffer.subarray(0, n)))
          else if (n === 0) finish('串口设备已关闭')
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code
          if (code === 'EAGAIN' || code === 'EWOULDBLOCK') return
          finish(`串口读取失败：${(err as Error).message}`)
        }
      }, SERIAL_POLL_MS)
      // 定时器不阻止进程退出（应用退出时会由 shutdown 统一关闭）
      timer.unref?.()

      const handle: SerialPortHandle = {
        write(data: Buffer): void {
          if (closed) throw AppError.notConnected('串口会话已关闭')
          try {
            let offset = 0
            while (offset < data.length) {
              const written = writeSync(fd, data, offset, data.length - offset)
              if (written <= 0) break
              offset += written
            }
          } catch (err) {
            const code = (err as NodeJS.ErrnoException).code
            if (code === 'EAGAIN' || code === 'EWOULDBLOCK') return
            const message = (err as Error).message
            finish(`串口写入失败：${message}`)
            throw AppError.notConnected(`串口写入失败：${message}`)
          }
        },
        close(): void {
          finish('用户关闭')
        },
      }
      return handle
    },

    async listPorts(): Promise<SerialPortInfo[]> {
      if (process.platform === 'win32') return []
      const out: SerialPortInfo[] = []
      const seen = new Set<string>()
      const add = (p: string, label?: string): void => {
        if (seen.has(p)) return
        seen.add(p)
        out.push(label === undefined ? { path: p } : { path: p, label })
      }
      try {
        for (const name of readdirSync('/dev')) {
          if (/^(ttyUSB|ttyACM|ttyAMA|ttyS|rfcomm|cu\.|tty\.usb|tty\.Bluetooth)/.test(name)) {
            add(`/dev/${name}`, name)
          }
        }
      } catch {
        /* /dev 不可读 */
      }
      try {
        for (const name of readdirSync('/dev/serial/by-id')) {
          add(`/dev/serial/by-id/${name}`, name)
        }
      } catch {
        /* 没有 by-id 目录 */
      }
      out.sort((a, b) => a.path.localeCompare(b.path))
      return out
    },
  }
}