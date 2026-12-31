// SPDX-License-Identifier: GPL-3.0-or-later
//
// 服务端 TLS 实现是仓库里的零依赖 JS（不进 TS 编译），这里只声明测试用到的部分。

declare module '*/tls/listener.js' {
  export interface TlsStartOptions {
    dispatch: (arg: {
      method: string
      path: string
      body?: unknown
      req?: { headers?: Record<string, string> }
      res?: unknown
    }) => Promise<unknown>
    log: (message: string) => void
    dataDir?: string
    host?: string
    port?: number
    identity?: unknown
    maxConnPerIp?: number
    handshakeTimeoutMs?: number
  }
  export function startTlsServer(opts: TlsStartOptions): Promise<{
    server: {
      close: (cb?: () => void) => void
      address: () => { port: number } | string | null
    }
    identity: { fingerprint: string; cert: string; key?: string; path?: string; created?: boolean }
  }>
}

declare module '*/tls/identity.js' {
  export function loadOrCreateIdentity(dir?: string): {
    fingerprint: string
    cert: string
    key?: string
    path?: string
    created?: boolean
    warning?: string
  }
}
