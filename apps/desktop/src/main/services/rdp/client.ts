// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

/**
 * RDP 客户端：连接建立 → 能力协商 → 更新分发。
 *
 * ## 为什么自己实现
 * 外部 `xfreerdp` 的画面在它自己的窗口里，安卓端更是根本没有这个二进制。
 * 要做到"画面嵌进标签页、桌面与安卓共用一份实现"，协议栈必须在我们自己手里。
 *
 * ## 数据面的设计取舍
 * 本层**只解析协议结构，不解码像素**：位图矩形以"压缩数据 + 位置"的形式交给渲染层，
 * 由渲染层解 RLE 并写 ImageData。这样跨进程传的是远端真实带宽（几十 KB 一帧），
 * 而不是放大 30 倍的 RGBA（1080p 一帧 8MB）。
 *
 * ## 状态机
 * ```
 * tcp → negotiating → tls → (auth) → mcs → activation → active
 * ```
 * 传输层只有两种读法，混用会死锁，所以用一个 `mode` 明确切换：
 * - `pull`：上层主动要"下一条消息"（X.224 应答、MCS 应答、CredSSP 的 TSRequest）
 * - `stream`：进来什么就解析什么（激活之后）
 *
 * ## 三个"字节级坑"（都已踩过）
 * 1. TPKT 长度是**大端**，协议其余部分几乎全是小端。
 * 2. Share Control Header 的 pduType 字段写 `type | 0x10`（低 4 位是 version）。
 * 3. Client Info PDU **没有** Share Control/Data Header，只有 4 字节 security header；
 *    而普通 Share Data PDU 的安全头（如果有）在 Share Control Header **之前**。
 */

import { connect as netConnect, type Socket } from 'node:net'
import { connect as tlsConnect, type TLSSocket } from 'node:tls'
import {
  CHANNEL_FLAGS_CLIPRDR,
  CHANNEL_FLAGS_DRDYNVC,
  CHANNEL_OPTION,
  PROTOCOL,
  encodeAttachUserRequest,
  encodeChannelJoinRequest,
  encodeErectDomainRequest,
  encodeMcsConnectInitial,
  encodeSendData,
  encodeX224ConnectionRequest,
  parseMcsConnectResponse,
  parseMcsPdu,
  parseX224ConnectionConfirm,
  readTpkt,
  type ChannelDef,
} from './protocol/mcs'
import { parseServerCapabilities, type ServerCaps } from './protocol/caps'
import { encodeInfoPacket, performanceFlagsFor, type Quality } from './protocol/info'
import {
  PDUTYPE2,
  encodeClientConfirmActive,
  encodeClientSyncPdus,
  encodeRefreshRects,
  encodeSuppressOutput,
  encodeShutdownRequest,
  wrapShareControl,
  wrapShareData,
} from './protocol/activation'
import { parseFastpath } from './protocol/fastpath'
import { parseSlowpath } from './protocol/slowpath'
import { CredSspClient, derMessageLength } from './protocol/security/credssp'
import { FastpathInputEncoder, encodeFastpathInput } from './protocol/input'
import { createOrderState } from './protocol/orders'
import { CliprdrChannel } from './protocol/channels/cliprdr'
import {
  DVC_CMD,
  encodeCapsResponse,
  encodeCreateResponse,
  encodeData as encodeDvcData,
  parseDrdynvc,
} from './protocol/channels/drdynvc'
import {
  DEFAULT_DISPLAY_CAPS,
  encodeCaps as encodeDisplayCaps,
  encodeMonitorLayout,
  parseDisplayControl,
  type DisplayControlCaps,
} from './protocol/channels/displaycontrol'
import type { RdpFrameCommand } from '@t1000/shared'

export interface RdpClientOptions {
  host: string
  port: number
  username: string
  password: string
  domain?: string
  width: number
  height: number
  /** 会话色深。32bpp 压缩位图走 RDP 6.0 平面编码（见 shared/src/rdp.ts） */
  colorDepth?: 16 | 24 | 32
  quality?: Quality
  clipboard?: boolean
  /** 校验证书链（默认 false：RDP 自签是常态，但仍记录指纹供核对） */
  verifyCertificate?: boolean
  connectTimeoutMs?: number
  /** 是否声明并使用 order（服务端会用 DSTBLT/MEMBLT 等，省带宽）。默认 true */
  orders?: boolean
  /** 是否声明 fastpath 输出。默认 true */
  fastpathOutput?: boolean
  /**
   * 线路字节转储（调试用）。把每一段发出的 TPKT 以十六进制打到 stderr。
   * 只在排协议字节级问题时打开 —— 1080p 会话每秒几十帧，开了会把日志淹掉。
   */
  wireDump?: boolean
}

export type RdpClientState =
  | 'idle'
  | 'tcp'
  | 'negotiating'
  | 'tls'
  | 'auth'
  | 'mcs'
  | 'activation'
  | 'active'
  | 'closed'
  | 'failed'

export interface PointerUpdate {
  cacheIndex: number
  data?: Buffer
  width?: number
  height?: number
  hotX?: number
  hotY?: number
  bpp?: number
  mask?: Buffer
}

export interface RdpClientEvents {
  state: (state: RdpClientState, detail?: string) => void
  ready: (info: { width: number; height: number; colorDepth: number; caps: ServerCaps }) => void
  frame: (commands: RdpFrameCommand[]) => void
  pointer: (p: PointerUpdate) => void
  clipboard: (text: string) => void
  reactivated: () => void
  sessionInfo: (message: string) => void
  error: (err: Error) => void
  close: (reason: string) => void
}

/** MCS 全局通道（会话主数据通道） */
const GLOBAL_CHANNEL = 1003

/** 动态通道里我们真正会用的那一个（[MS-RDPEDISP] 规定的通道名） */
const DISPLAY_CONTROL_CHANNEL = 'Microsoft::Windows::RDS::DisplayControl'

/** DVC 创建失败的状态码（`STATUS_OBJECT_NAME_NOT_FOUND`），服务端见到就不再等 */
const DVC_STATUS_NO_LISTENER = 0xc0000225

/**
 * 静态虚拟通道数据块头（[MS-RDPBCGR] 2.2.6.1）：`length(u32) | flags(u32)`。
 *
 * 这两个字段是**必须**的 —— 少写时服务端把 `length` 当成真长度、把通道报文
 * 的前几个字节当 flags，然后一直等一个不会来的数据块，整条通道静默失效。
 */
const CHANNEL_PDU_HEADER_SIZE = 8
/** 分片标志：首片 */
const CHANNEL_FLAG_FIRST = 0x00000001
/** 分片标志：末片 */
const CHANNEL_FLAG_LAST = 0x00000002
/**
 * 数据块里带着 `CHANNEL_PDU_HEADER` —— 只有通道协商时声明了
 * `CHANNEL_OPTION_SHOW_PROTOCOL` 才需要置位，置位要**跟着协商走**
 * （FreeRDP `freerdp_channel_send` 里就是这么判的）。
 */
const CHANNEL_FLAG_SHOW_PROTOCOL = 0x00000010

/** 给通道报文套上 `CHANNEL_PDU_HEADER` */
function wrapChannelPdu(payload: Buffer, first: boolean, last: boolean, showProtocol: boolean): Buffer {
  const head = Buffer.alloc(CHANNEL_PDU_HEADER_SIZE)
  head.writeUInt32LE(payload.length, 0)
  let flags = 0
  if (first) flags |= CHANNEL_FLAG_FIRST
  if (last) flags |= CHANNEL_FLAG_LAST
  if (showProtocol) flags |= CHANNEL_FLAG_SHOW_PROTOCOL
  head.writeUInt32LE(flags >>> 0, 4)
  return Buffer.concat([head, payload])
}

/** 十六进制转储（每个字节两位、空格分隔；默认最多 512 字节，可指定上限） */
function hexDump(b: Buffer, max = 512): string {
  return b.subarray(0, max).toString('hex').replace(/(..)/g, '$1 ').trim()
}

/** 慢速路径的 security header 标志（[MS-RDPBCGR] 2.2.8.1.1.2.1） */
const SEC = {
  EXCHANGE_PKT: 0x0001,
  TRANSPORT_REQ: 0x0002,
  TRANSPORT_RSP: 0x0004,
  ENCRYPT: 0x0008,
  RESET_ESCROW: 0x0010,
  INFO_PKT: 0x0040,
  LICENSE_PKT: 0x0080,
  LICENSE_ENCRYPT_CS: 0x0100,
  LICENSE_ENCRYPT_SC: 0x0200,
  REDIRECTION_PKT: 0x0400,
  SECURE_CHECKSUM: 0x0800,
  AUTODETECT_REQ: 0x1000,
  AUTODETECT_RSP: 0x2000,
} as const

const SEC_KNOWN = new Set<number>(Object.values(SEC))

/** 许可证 PDU 的 bMsgType（FreeRDP `libfreerdp/core/license.c` 的枚举） */
const LICENSE = {
  REQUEST: 0x01,
  PLATFORM_CHALLENGE: 0x02,
  NEW_LICENSE: 0x03,
  UPGRADE_LICENSE: 0x04,
  /** 客户端→服务端：带 licence blob */
  INFO: 0x12,
  NEW_LICENSE_REQUEST: 0x13,
  PLATFORM_CHALLENGE_RESPONSE: 0x15,
  /** 双向：错误/状态告警（我们只读不发，除了 LICENSE_REQUEST 的应答） */
  ERROR_ALERT: 0xff,
  STATUS_VALID_CLIENT: 0x00000007,
  ST_NO_TRANSITION: 0x00000002,
} as const

export class RdpClient {
  private readonly opts: RdpClientOptions
  private events: Partial<RdpClientEvents>

  private socket: Socket | null = null
  private tlsSocket: TLSSocket | null = null
  private state: RdpClientState = 'idle'
  private mode: 'pull' | 'stream' = 'pull'

  private inbox: Buffer = Buffer.alloc(0)
  /** 最近一次 fastpath 解析失败的原因（诊断用，测试可断言） */
  private lastParseError: string | null = null
  private waiters: Array<() => void> = []

  private userId = 0
  private channelIds = new Map<string, number>()
  private serverCaps: ServerCaps | null = null

  private desktopWidth: number
  private desktopHeight: number
  private colorDepth: number
  /**
   * X.224 协商出来的安全协议（SSL / HYBRID / HYBRID_EX）。
   *
   * 这个值必须原样写进 CS_CORE 的 `serverSelectedProtocol` —— Windows 会拿它跟
   * 自己选的结果比对，不一致就把 MCS Connect Initial 整包丢掉（现象是"发完就断"，
   * 连 MCS 应答都不给）。早期这里写死成 `PROTOCOL.SSL`，接 shadow 没事（它不校验），
   * 接真 Windows 必挂。
   */
  private selectedProtocol: number = PROTOCOL.SSL
  private shareId = 0x10000
  private input: FastpathInputEncoder

  private closed = false
  private failed = false
  private frames = 0
  private bytesIn = 0
  private bytesOut = 0
  private lastFrameAt = 0
  private firstFrameAt = 0
  private peerCertificate: Buffer | null = null
  private activationResolve: (() => void) | null = null
  private activationReject: ((e: Error) => void) | null = null
  private refreshTimer: ReturnType<typeof setTimeout> | null = null
  /**
   * 激活后的"静默窗口"截止时间戳。
   *
   * 服务端（尤其是 shadow、或改了分辨率的主机）在激活后可能立刻发起反应激活；
   * 在这段时间内我们本地状态还是 active，但服务端已经退回握手阶段 ——
   * 此时发输入/刷新请求会被判为非法消息并断开连接。宁可在开头 300ms 不响应输入，
   * 也不要一条错误 PDU 把会话打死。
   */
  private activationSettlingUntil = 0
  private unknownLogged = new Set<string>()
  /**
   * order 解析状态。
   *
   * order 的字段是**增量传送**的：`fieldFlags` 里没置位的字段表示"沿用上次的值"。
   * 所以这份状态必须在整个连接期间保持，不能每帧重建 —— 重建会让所有增量字段
   * 归零，画面表现为"所有矩形都画到 (0,0) 且尺寸为 0"。
   */
  private orderState = createOrderState()

  /** 剪贴板通道（`clipboard === false` 时不创建） */
  private cliprdr: CliprdrChannel | null = null
  /** DRDYNVC 协商到的协议版本（0 = 还没协商） */
  private dvcVersion = 0
  /** 动态通道里 DisplayControl 的通道号（null = 未创建） */
  private displayChannelId: number | null = null
  private displayCaps: DisplayControlCaps = DEFAULT_DISPLAY_CAPS
  /** 分片累积：channelId → 已收到的片段 */
  private dvcFragments = new Map<number, { chunks: Buffer[]; total: number }>()
  /** 虚拟通道层的分片累积（channelId → 已收到的块），与 DVC 自身的分片是两层 */
  private chanParts = new Map<number, Buffer[]>()
  /** 是否已经完成过一次激活（反应激活的判据） */
  private everActive = false
  /** 协商时声明了 `CHANNEL_OPTION_SHOW_PROTOCOL` 的通道号（发送时要带对应标志） */
  private showProtocolChannels = new Set<number>()

  constructor(opts: RdpClientOptions, events: Partial<RdpClientEvents> = {}) {
    this.opts = opts
    this.events = events
    this.desktopWidth = opts.width
    this.desktopHeight = opts.height
    this.colorDepth = opts.colorDepth ?? 32
    this.input = new FastpathInputEncoder(opts.width, opts.height)
    if (opts.clipboard !== false) {
      this.cliprdr = new CliprdrChannel({
        remoteText: (text) => this.events.clipboard?.(text),
        send: (pdu) => {
          const id = this.channelIds.get('cliprdr')
          if (id !== undefined) this.sendChannelData(id, pdu)
        },
      })
    }
  }

  get currentState(): RdpClientState {
    return this.state
  }

  get metrics(): {
    frames: number
    bytesIn: number
    bytesOut: number
    lastFrameAt: number
    firstFrameAt: number
    /** 从首帧到最后一帧的平均帧率 */
    fps: number
  } {
    const span = this.firstFrameAt > 0 ? this.lastFrameAt - this.firstFrameAt : 0
    const fps = span > 0 ? ((this.frames - 1) * 1000) / span : 0
    return {
      frames: this.frames,
      bytesIn: this.bytesIn,
      bytesOut: this.bytesOut,
      lastFrameAt: this.lastFrameAt,
      firstFrameAt: this.firstFrameAt,
      fps,
    }
  }

  get certificate(): Buffer | null {
    return this.peerCertificate
  }

  get size(): { width: number; height: number } {
    return { width: this.desktopWidth, height: this.desktopHeight }
  }

  get capabilities(): ServerCaps | null {
    return this.serverCaps
  }

  setEvents(events: Partial<RdpClientEvents>): void {
    this.events = events
  }

  // ------------------------------------------------------------------ 连接

  async connect(): Promise<void> {
    const timeout = this.opts.connectTimeoutMs ?? 20_000
    this.setState('tcp')
    const raw = await this.withTimeout(
      new Promise<Socket>((resolve, reject) => {
        const s = netConnect({ host: this.opts.host, port: this.opts.port })
        const onError = (err: Error): void => reject(err)
        s.once('error', onError)
        s.once('connect', () => {
          s.off('error', onError)
          resolve(s)
        })
      }),
      timeout,
      `连接 ${this.opts.host}:${String(this.opts.port)} 超时`,
    )
    this.socket = raw
    raw.setNoDelay(true)
    raw.on('data', (c: Buffer) => this.onData(c))
    raw.on('error', (e) => this.fail(e))
    raw.on('close', () => this.onSocketClose())

    this.setState('negotiating')
    this.write(
      encodeX224ConnectionRequest(
        // 请求 SSL|HYBRID|HYBRID_EX —— 真客户端（mstsc/xfreerdp）都是这个组合。
        // HYBRID_EX 只比 HYBRID 多一条"早认证结果"消息：登录失败（密码错/账号锁）
        // 会在 MCS 之前就明确告知，而不是等到激活超时。两条路径都已实现，
        // 服务端选哪个都能走。
        PROTOCOL.SSL | PROTOCOL.HYBRID | PROTOCOL.HYBRID_EX,
        this.opts.username,
      ),
    )

    const ccPayload = await this.takeTpkt(timeout)
    const cc = parseX224ConnectionConfirm(ccPayload)
    if (cc.failureCode !== null) {
      throw new Error(
        `服务端拒绝连接（RDP_NEG_FAILURE code=0x${cc.failureCode.toString(16)}）：` +
          '常见原因是服务端只允许标准 RDP 安全层（本客户端不支持），或 TLS 配置不匹配',
      )
    }
    const selected = cc.selectedProtocol
    if (selected === null) {
      throw new Error('服务端未返回协议协商结果（不是 RDP 服务，或端口被占用）')
    }
    if (selected === PROTOCOL.RDP) {
      throw new Error(
        '服务端只接受传统 RDP 安全层（无 TLS）。本客户端不支持该模式（安全性差且现代服务端不用），' +
          '请在服务端启用 TLS 或 NLA',
      )
    }

    this.selectedProtocol = selected
    await this.startTls()
    if (selected === PROTOCOL.HYBRID || selected === PROTOCOL.HYBRID_EX) {
      this.setState('auth')
      await this.runCredSsp(selected === PROTOCOL.HYBRID_EX)
    }
    await this.startMcs()
  }

  private async startTls(): Promise<void> {
    this.setState('tls')
    const raw = this.socket
    if (!raw) throw new Error('TCP 连接已断开')

    const secure = await this.withTimeout(
      new Promise<TLSSocket>((resolve, reject) => {
        const s = tlsConnect(
          {
            socket: raw,
            servername: /^\d+\.\d+\.\d+\.\d+$/.test(this.opts.host) ? undefined : this.opts.host,
            rejectUnauthorized: this.opts.verifyCertificate === true,
            minVersion: 'TLSv1.2',
          },
          () => resolve(s),
        )
        s.once('error', reject)
      }),
      this.opts.connectTimeoutMs ?? 20_000,
      'TLS 握手超时',
    )
    this.tlsSocket = secure
    // TLS 层的 data 才是"RDP 明文"；原 socket 的 'data' 在建好 TLSSocket 后不再触发
    secure.on('data', (c: Buffer) => this.onData(c))
    secure.on('error', (e) => this.fail(e))
    secure.on('close', () => this.onSocketClose())
    const cert = secure.getPeerCertificate()
    if (cert && cert.raw) this.peerCertificate = Buffer.from(cert.raw)
  }

  private async runCredSsp(hybridEx: boolean): Promise<void> {
    const credssp = new CredSspClient({
      username: this.opts.username,
      password: this.opts.password,
      domain: this.opts.domain ?? '',
      certificate: this.peerCertificate,
    })
    await credssp.authenticate({
      read: () => this.takeDer(),
      write: (b) => this.write(b),
    })
    if (hybridEx) {
      // HYBRID_EX 会在 TSCredentials 之后、MCS 之前插入一条 4 字节的
      // AUTHZ_RESULT。普通 HYBRID 没有这条，死等会把连接挂住。
      await credssp.readEarlyUserAuth({
        read: () => this.takeBytes(4, 10_000),
        write: (b) => this.write(b),
      })
    }
  }

  private async startMcs(): Promise<void> {
    this.setState('mcs')
    const channels: ChannelDef[] = []
    if (this.opts.clipboard !== false) {
      channels.push({ name: 'cliprdr', options: CHANNEL_FLAGS_CLIPRDR })
    }
    channels.push({ name: 'drdynvc', options: CHANNEL_FLAGS_DRDYNVC })

    this.write(
      encodeMcsConnectInitial({
        core: {
          desktopWidth: this.desktopWidth,
          desktopHeight: this.desktopHeight,
          colorDepth: this.colorDepth,
          clientName: 't1000',
          selectedProtocol: this.selectedProtocol,
          desktopScaleFactor: 100,
          deviceScaleFactor: 100,
        },
        channels,
      }),
    )

    const respPayload = await this.takeTpkt()
    const resp = parseMcsConnectResponse(respPayload)
    if (resp.mcsResult !== 0) throw new Error(`MCS 连接被拒绝（result=${String(resp.mcsResult)}）`)
    // SC_NET 只回 ID 数组、不带名字，按**请求顺序**对应（[MS-RDPBCGR] 2.2.1.4.4）。
    const ioChannel = resp.ioChannelId || GLOBAL_CHANNEL
    const serverChannelIds = resp.channelIds

    this.write(encodeErectDomainRequest())
    this.write(encodeAttachUserRequest())
    // 从这里开始进来的都是 MCS PDU（AttachUserConfirm / ChannelJoinConfirm / SendData），
    // 必须切到流模式让它们能被动分发，否则 waitMcs 永远等不到应答。
    this.mode = 'stream'
    this.drainStream()
    const attach = await this.waitMcs(11)
    this.userId = attach.userId
    if (this.userId === 0) throw new Error('Attach User 失败：服务端没有分配用户 ID')

    // 加入顺序是被服务端状态机强制的（`rdp_server_accept_mcs_channel_join_request`）：
    //   1. **user 通道**（channelId === userId）—— 漏了这条服务端会一直停在
    //      MCS_CHANNEL_JOIN_REQUEST，然后把后面的 Client Info 当成 ChannelJoinRequest 报
    //      `Expected DomainMCSPDU_ChannelJoinRequest, got DomainMCSPDU_SendDataRequest` 并断开
    //   2. 全局通道 MCS_GLOBAL_CHANNEL_ID（SC_NET 里的 mcsChannelId）
    //   3. 每个虚拟通道（按请求顺序）
    await this.joinChannel(this.userId)
    await this.joinChannel(ioChannel)
    this.channelIds.set('global', ioChannel)
    for (let i = 0; i < channels.length; i += 1) {
      const id = serverChannelIds[i]
      const def = channels[i]
      if (id === undefined || def === undefined) break
      try {
        await this.joinChannel(id)
        this.channelIds.set(def.name, id)
        if (((def.options ?? 0) & CHANNEL_OPTION.SHOW_PROTOCOL) !== 0) {
          this.showProtocolChannels.add(id)
        }
      } catch (e) {
        // 增强通道失败不影响主流程，但**必须留痕**：静默吞掉的话，
        // 后面就只剩"剪贴板/分辨率一直不就绪"这种没有因果的怪现象。
        this.logUnknown(`join-${def.name}-failed`, id)
        void e
      }
    }

    // Client Info（自动登录）。注意它是 `[sec header] + TS_INFO_PACKET`，
    // 没有 Share Control / Share Data Header。
    const info = encodeInfoPacket({
      username: this.opts.username,
      password: this.opts.password,
      domain: this.opts.domain ?? '',
      performanceFlags: performanceFlagsFor(this.opts.quality ?? 'balanced'),
      autoLogon: this.opts.password !== '',
      noAudioPlayback: true,
    })
    this.sendInfoPacket(info)

    // 进入流模式，等 Demand Active
    this.setState('activation')
    this.drainStream()
    await new Promise<void>((resolve, reject) => {
      this.activationResolve = resolve
      this.activationReject = reject
      const timer = setTimeout(
        () => reject(new Error('等待服务端 Demand Active 超时（激活未完成）')),
        30_000,
      )
      timer.unref?.()
    })
    this.setState('active')
    // 不能立刻请服务端重画：shadow / 改了分辨率的主机往往在激活后**同一毫秒**就发
    // Deactivate-All 开始反应激活，此时我们的 Refresh Rect 会被它当成"缺 Synchronize"
    // 的非法消息（`Unexpected client message in state ACTIVE`）并直接断开。
    this.armRefresh()
  }

  /**
   * 安排一次"整屏重画"请求。
   *
   * 延迟的意义：给反应激活留出窗口。真的开始反应激活时 onDeactivate 会取消它，
   * 等新的 Demand Active 处理完再重新安排一次。
   */
  private armRefresh(delayMs = 400): void {
    if (this.refreshTimer) clearTimeout(this.refreshTimer)
    const t = setTimeout(() => {
      this.refreshTimer = null
      if (this.state === 'active') this.refreshAll()
    }, delayMs)
    t.unref?.()
    this.refreshTimer = t
  }

  private async joinChannel(channelId: number): Promise<void> {
    this.write(encodeChannelJoinRequest(this.userId, channelId))
    await this.waitMcs(15)
  }

  // -------------------------------------------------------------- 激活

  private onDemandActive(capsBuf: Buffer, shareId: number): void {
    // 反应激活（服务端改了分辨率、或我们从最小化恢复）会再来一次完整流程：
    // Deactivate-All → Demand Active → 客户端 Confirm Active + 四个 finalization PDU。
    // 判据用"是否已经激活过"，不能用当前 state —— Deactivate-All 会先把它改回 'activation'。
    const reactivation = this.everActive
    this.shareId = shareId
    const caps = parseServerCapabilities(capsBuf)
    this.serverCaps = caps
    if (caps.desktopWidth > 0) this.desktopWidth = caps.desktopWidth
    if (caps.desktopHeight > 0) this.desktopHeight = caps.desktopHeight
    if (caps.colorDepth > 0) this.colorDepth = caps.colorDepth
    this.input.setSize(this.desktopWidth, this.desktopHeight)

    const confirm = encodeClientConfirmActive(shareId, {
      width: this.desktopWidth,
      height: this.desktopHeight,
      colorDepth: this.colorDepth,
      keyboardLayout: 0x0409,
      fastpathOutput: this.opts.fastpathOutput,
      orderSupport: this.opts.orders === false ? Buffer.alloc(32) : undefined,
    })
    this.write(
      encodeSendData(
        this.userId,
        this.channelIds.get('global') ?? GLOBAL_CHANNEL,
        wrapShareControl(0x03 /* CONFIRM_ACTIVE */, confirm, this.userId),
      ),
    )
    for (const pdu of encodeClientSyncPdus()) {
      this.sendSlowPath(pdu.pduType2, pdu.body)
    }

    this.events.ready?.({
      width: this.desktopWidth,
      height: this.desktopHeight,
      colorDepth: this.colorDepth,
      caps,
    })
    this.activationSettlingUntil = Date.now() + 300
    // 反应激活（改分辨率、切回标签页）必须**重新进入运行态**：
    // Deactivate-All 已经先把状态退回 'activation'，如果这里只在
    // `state === 'active'` 时才恢复，就会永久卡在 activation —— 输入和刷新全被拦。
    this.everActive = true
    this.setState('active')
    if (reactivation) this.armRefresh()
    const resolve = this.activationResolve
    this.activationResolve = null
    this.activationReject = null
    resolve?.()
  }

  // -------------------------------------------------------------- 输入

  keyScancode(code: number, extended = false, released = false): void {
    this.sendFastpathInput(this.input.keyScancode(code, extended, released))
  }

  keyUnicode(char: number, released = false): void {
    this.sendFastpathInput(this.input.keyUnicode(char, released))
  }

  mouseMove(x: number, y: number): void {
    this.sendFastpathInput(this.input.mouseMove(x, y))
  }

  mouseButton(button: 'left' | 'right' | 'middle', down: boolean, x: number, y: number): void {
    this.sendFastpathInput(this.input.mouseButton(button, down, x, y))
  }

  mouseWheel(delta: number, x: number, y: number): void {
    this.sendFastpathInput(this.input.mouseWheel(delta, x, y))
  }

  /** 请服务端重画整屏（窗口从最小化恢复/切回标签页时用） */
  refreshAll(): void {
    this.refreshRect({ x: 0, y: 0, width: this.desktopWidth, height: this.desktopHeight })
  }

  refreshRect(r: { x: number; y: number; width: number; height: number }): void {
    if (this.state !== 'active' || Date.now() < this.activationSettlingUntil) return
    this.sendSlowPath(PDUTYPE2.REFRESH_RECT, encodeRefreshRects([r]))
  }

  /** 窗口隐藏时抑制输出，省带宽 */
  suppressOutput(suppress: boolean): void {
    if (this.state !== 'active') return
    this.sendSlowPath(PDUTYPE2.SUPPRESS_OUTPUT, encodeSuppressOutput(suppress))
  }

  /** 剪贴板通道是否已经可用（服务端发过 MONITOR_READY） */
  get clipboardReady(): boolean {
    return this.cliprdr?.isReady === true
  }

  /**
   * 虚拟通道的协商状态（排障与 e2e 断言用）。
   *
   * `version > 0` 说明服务端发过 `DYNVC_CAPS`、我们回了应答 —— 也就是
   * "动态通道这条路是通的"。`display` 才是"能不能改分辨率"的判据。
   */
  get dynamicChannels(): { version: number; display: boolean; clipboard: boolean } {
    return {
      version: this.dvcVersion,
      display: this.displayChannelId !== null,
      clipboard: this.cliprdr?.isReady === true,
    }
  }

  /** 本地复制了东西：声明给远端。返回 false 表示通道还没就绪（调用方可提示） */
  setClipboardText(text: string): boolean {
    if (!this.cliprdr || !this.cliprdr.isReady) return false
    this.cliprdr.setLocalText(text)
    return true
  }

  /** DisplayControl 通道是否已建立（没建立就不该假装能改分辨率） */
  get canResize(): boolean {
    return this.displayChannelId !== null
  }

  /**
   * 下发显示器布局，让服务端重排桌面。
   *
   * 真正的尺寸变化是**异步**的：服务端收到布局后会先 Deactivate-All，再用新的
   * 尺寸发 Demand Active，我们的 `onDemandActive` 在那里更新 `desktopWidth/Height`。
   * 所以这里只保证"请求已发出"，不要在这里改本地尺寸 —— 改了会在新画面到达前
   * 用错尺寸渲染，画面被拉伸。
   */
  requestResize(width: number, height: number): boolean {
    if (this.state !== 'active' || this.displayChannelId === null) return false
    const pdu = encodeMonitorLayout({ width, height, desktopScaleFactor: 100 })
    this.sendDvc(encodeDvcData(this.displayChannelId, pdu))
    return true
  }

  close(): void {
    if (this.closed) return
    if (this.state === 'active') {
      try {
        this.sendSlowPath(PDUTYPE2.SHUTDOWN_REQUEST, encodeShutdownRequest())
      } catch {
        /* ignore */
      }
    }
    this.closed = true
    this.wakeAll()
    try {
      this.tlsSocket?.end()
    } catch {
      /* ignore */
    }
    try {
      this.socket?.end()
    } catch {
      /* ignore */
    }
    this.setState('closed')
  }

  // -------------------------------------------------------------- 发送

  private write(buf: Buffer): void {
    this.bytesOut += buf.length
    if (this.opts.wireDump === true) {
      process.stderr.write(`>> ${String(buf.length)}B ${hexDump(buf)}\n`)
    }
    if (this.tlsSocket) this.tlsSocket.write(buf)
    else this.socket?.write(buf)
  }

  private globalChannel(): number {
    return this.channelIds.get('global') ?? GLOBAL_CHANNEL
  }

  /** 慢速路径（Share Control + Share Data），无 security header */
  private sendSlowPath(pduType2: number, body: Buffer): void {
    const wrapped = wrapShareData(pduType2, body, {
      shareId: this.shareId,
      pduSource: this.userId,
    })
    this.write(encodeSendData(this.userId, this.globalChannel(), wrapped))
  }

  /** Client Info：`MCS | security header(SEC_INFO_PKT) | TS_INFO_PACKET`，没有 share 头 */
  private sendInfoPacket(body: Buffer): void {
    const sec = Buffer.alloc(4)
    sec.writeUInt16LE(SEC.INFO_PKT, 0) // flags
    sec.writeUInt16LE(0, 2) // flagsHi
    this.write(
      encodeSendData(this.userId, this.globalChannel(), Buffer.concat([sec, body])),
    )
  }

  private sendFastpathInput(event: Buffer): void {
    // 反应激活窗口内服务端会先把状态退回握手阶段，此时发输入会被它当成
    // Share Control PDU 解析（fastpath 头 `04 20` → totalLength=0x2004=8196）
    // 直接判非法并断开。见 `activationSettlingUntil`。
    if (this.state !== 'active' || Date.now() < this.activationSettlingUntil) return
    // **裸发**：fastpath 的立身之本就是"取代 TPKT/X.224/MCS SendData 三层头"。
    // 早期版本把它塞进 MCS SendData，服务端看到首字节是 0x03 就按慢速路径解析
    // （`rdp_read_share_control_header`），随即判非法并断开 ——
    // 现象是"能出画面，一动鼠标会话就断"。
    this.write(encodeFastpathInput(event))
  }

  // -------------------------------------------------------------- 虚拟通道

  /**
   * 往虚拟通道里写数据。
   *
   * 静态虚拟通道的 userData **一定**以 8 字节 `CHANNEL_PDU_HEADER` 开头
   * （[MS-RDPBCGR] 2.2.6.1）：
   * ```
   * length (u32)  —— 后面数据块的字节数
   * flags  (u32)  —— FIRST(0x1) | LAST(0x2) | SHOW_PROTOCOL(0x10) …
   * ```
   * 没有 Share Control/Data Header，也没有 security header（TLS 已整条加密）。
   *
   * 早期这里直接把通道报文当 userData 发：长度字段被服务端当成 `length=0x12`、
   * flags 当成 `0x03000000`，于是它一直等一个永远不会来的 18 字节数据块 ——
   * 我们的 DVC CAPS 应答和 CLIPRDR 报文**全部被静默丢弃**。
   */
  private sendChannelData(channelId: number, payload: Buffer): void {
    const showProtocol = this.showProtocolChannels.has(channelId)
    const MAX_CHUNK = 1600 - CHANNEL_PDU_HEADER_SIZE
    if (payload.length <= MAX_CHUNK) {
      this.write(
        encodeSendData(
          this.userId,
          channelId,
          wrapChannelPdu(payload, true, true, showProtocol),
        ),
      )
      return
    }
    // 超过一个通道块就分片：首片带 FIRST，末片带 LAST，中间两片都不带。
    for (let off = 0; off < payload.length; off += MAX_CHUNK) {
      const end = Math.min(off + MAX_CHUNK, payload.length)
      this.write(
        encodeSendData(
          this.userId,
          channelId,
          wrapChannelPdu(payload.subarray(off, end), off === 0, end === payload.length, showProtocol),
        ),
      )
    }
  }

  /**
   * 虚拟通道入站：先剥掉 `CHANNEL_PDU_HEADER`，多片时按 FIRST/LAST 拼回来。
   *
   * 返回 null 表示"还没收全"，调用方直接返回即可。
   */
  private takeChannelPayload(channelId: number, raw: Buffer): Buffer | null {
    if (raw.length < CHANNEL_PDU_HEADER_SIZE) return null
    const length = raw.readUInt32LE(0)
    const flags = raw.readUInt32LE(4)
    const avail = raw.length - CHANNEL_PDU_HEADER_SIZE
    // length 理论上等于 avail；服务端偶尔给整 1600 的块时可能对不上，取小的那个
    const chunk = raw.subarray(CHANNEL_PDU_HEADER_SIZE, CHANNEL_PDU_HEADER_SIZE + Math.min(length, avail))
    const first = (flags & CHANNEL_FLAG_FIRST) !== 0
    const last = (flags & CHANNEL_FLAG_LAST) !== 0
    if (first) this.chanParts.delete(channelId)
    if (first && last) return chunk
    const parts = this.chanParts.get(channelId) ?? []
    parts.push(chunk)
    this.chanParts.set(channelId, parts)
    if (!last) return null
    this.chanParts.delete(channelId)
    return Buffer.concat(parts)
  }

  private sendDvc(payload: Buffer): void {
    const id = this.channelIds.get('drdynvc')
    if (id === undefined) return
    this.sendChannelData(id, payload)
  }

  /**
   * 虚拟通道入站分发。
   *
   * 判别依据只有 `channelId`：全局通道走 Share 解析，其余按通道名分派。
   * 未知通道直接丢弃 —— 服务端偶尔会在我们拒绝过的通道上继续发数据。
   */
  private dispatchChannel(channelId: number, raw: Buffer): void {
    if (this.opts.wireDump === true) {
      process.stderr.write(
        `[vchan] id=${String(channelId)} clip=${String(this.channelIds.get('cliprdr'))} dvc=${String(this.channelIds.get('drdynvc'))} len=${String(raw.length)} head=${raw.subarray(0, 24).toString('hex')}\n`,
      )
    }
    const payload = this.takeChannelPayload(channelId, raw)
    if (payload === null) return
    if (this.opts.wireDump === true) {
      process.stderr.write(
        `[vchan]   payload=${String(payload.length)} ${payload.subarray(0, 16).toString('hex')}\n`,
      )
    }
    const clip = this.channelIds.get('cliprdr')
    if (clip !== undefined && channelId === clip) {
      if (this.opts.wireDump === true) {
        process.stderr.write(
          `[clip] msg=0x${payload.readUInt16LE(0).toString(16)} flags=0x${payload.readUInt16LE(2).toString(16)} dataLen=${String(payload.readUInt32LE(4))} ready=${String(this.cliprdr?.isReady)}\n`,
        )
      }
      try {
        this.cliprdr?.handle(payload)
      } catch (e) {
        this.logUnknown('cliprdr-error', payload.length)
        void e
      }
      return
    }
    const dvc = this.channelIds.get('drdynvc')
    if (dvc !== undefined && channelId === dvc) {
      try {
        this.handleDrdynvc(payload)
      } catch (e) {
        this.logUnknown('drdynvc-error', payload.length)
        void e
      }
    }
  }

  /** DRDYNVC 状态机：协商版本 → 应答创建请求 → 收数据 */
  private handleDrdynvc(payload: Buffer): void {
    const pdu = parseDrdynvc(payload)
    if (!pdu) return
    switch (pdu.cmd) {
      case DVC_CMD.CAPS: {
        // 只接受我们认识的最高版本（3）。回高版本会让服务端用我们不实现的
        // 压缩/软同步扩展发数据。
        const server = pdu.version ?? 1
        this.dvcVersion = Math.min(server, 3)
        this.sendDvc(encodeCapsResponse(this.dvcVersion))
        return
      }
      case DVC_CMD.CREATE: {
        const id = pdu.channelId ?? 0
        const name = pdu.channelName ?? ''
        if (name === DISPLAY_CONTROL_CHANNEL) {
          this.displayChannelId = id
          this.sendDvc(encodeCreateResponse(id, 0))
          // 创建成功后的第一件事是交能力集，否则服务端不会接受后续布局。
          this.sendDvc(encodeDvcData(id, encodeDisplayCaps(this.displayCaps)))
          return
        }
        // 不认识的通道必须明确拒绝：回 OK 却永远不发数据，服务端会挂在
        // "等待通道就绪"上，连带把 DynamicVirtualChannel 初始化卡住。
        this.sendDvc(encodeCreateResponse(id, DVC_STATUS_NO_LISTENER))
        return
      }
      case DVC_CMD.DATA:
      case DVC_CMD.DATA_FIRST: {
        const id = pdu.channelId ?? 0
        const complete = this.collectFragment(id, pdu.cmd === DVC_CMD.DATA_FIRST ? pdu.totalLength : undefined, pdu.data ?? Buffer.alloc(0))
        if (complete === null) return
        this.onDvcMessage(id, complete)
        return
      }
      case DVC_CMD.CLOSE: {
        const id = pdu.channelId ?? 0
        this.dvcFragments.delete(id)
        if (this.displayChannelId === id) this.displayChannelId = null
        return
      }
      default:
        return
    }
  }

  /** 分片累积。返回 null 表示还没收全 */
  private collectFragment(id: number, total: number | undefined, chunk: Buffer): Buffer | null {
    if (total === undefined) {
      // DATA：单片到达。若之前有残留（服务端没发 DATA_FIRST）就以本片为准。
      this.dvcFragments.delete(id)
      return chunk
    }
    const cur = this.dvcFragments.get(id) ?? { chunks: [], total }
    cur.chunks.push(chunk)
    const got = cur.chunks.reduce((n, c) => n + c.length, 0)
    if (got < total) {
      this.dvcFragments.set(id, cur)
      return null
    }
    this.dvcFragments.delete(id)
    return Buffer.concat(cur.chunks).subarray(0, total)
  }

  private onDvcMessage(channelId: number, data: Buffer): void {
    if (channelId !== this.displayChannelId) return
    const pdu = parseDisplayControl(data)
    if (!pdu) return
    if (pdu.caps) {
      // 服务端回的能力集决定我们最多能开多少显示器、面积上限
      this.displayCaps = {
        maxNumMonitors: pdu.caps.maxNumMonitors || 1,
        maxMonitorAreaFactorA: pdu.caps.maxMonitorAreaFactorA || 8192,
        maxMonitorAreaFactorB: pdu.caps.maxMonitorAreaFactorB || 8192,
      }
      return
    }
    if (this.opts.wireDump === true) {
      process.stderr.write(`[dvc] DisplayControl type=${String(pdu.type)} len=${String(pdu.length)}\n`)
    }
  }

  // -------------------------------------------------------------- 接收

  private onData(chunk: Buffer): void {
    this.bytesIn += chunk.length
    if (this.opts.wireDump === true) {
      process.stderr.write(`<< ${String(chunk.length)}B ${hexDump(chunk, 4096)}\n`)
    }
    this.inbox = this.inbox.length === 0 ? chunk : Buffer.concat([this.inbox, chunk])
    if (this.mode === 'stream') this.drainStream()
    this.wakeAll()
  }

  private wakeAll(): void {
    if (this.waiters.length === 0) return
    const list = this.waiters
    this.waiters = []
    for (const w of list) w()
  }

  private waitData(): Promise<void> {
    return new Promise((resolve) => this.waiters.push(resolve))
  }

  /** pull 模式：取一条完整 TPKT 的负载（含 X.224 头） */
  private async takeTpkt(timeoutMs?: number): Promise<Buffer> {
    const deadline = timeoutMs === undefined ? Infinity : Date.now() + timeoutMs
    for (;;) {
      let frame: ReturnType<typeof readTpkt> = null
      try {
        frame = readTpkt(this.inbox)
      } catch (e) {
        throw e instanceof Error ? e : new Error(String(e))
      }
      if (frame) {
        this.inbox = this.inbox.subarray(frame.consumed)
        return frame.frame.payload
      }
      if (Date.now() > deadline) throw new Error('等待 TPKT 数据超时')
      await this.waitData()
      if (this.closed) throw new Error('连接已关闭')
    }
  }

  /** pull 模式：取一条完整 DER 消息（CredSSP） */
  private async takeDer(): Promise<Buffer> {
    for (;;) {
      const need = derMessageLength(this.inbox)
      if (need > 0 && this.inbox.length >= need) {
        const out = this.inbox.subarray(0, need)
        this.inbox = this.inbox.subarray(need)
        return Buffer.from(out)
      }
      await this.waitData()
      if (this.closed) throw new Error('连接已关闭')
    }
  }

  private async takeBytes(n: number, timeoutMs?: number): Promise<Buffer> {
    const deadline = timeoutMs === undefined ? Infinity : Date.now() + timeoutMs
    while (this.inbox.length < n) {
      if (Date.now() > deadline) {
        throw new Error(`等待 ${String(n)} 字节超时（只收到 ${String(this.inbox.length)} 字节）`)
      }
      await this.waitData()
      if (this.closed) throw new Error('连接已关闭')
    }
    const out = Buffer.from(this.inbox.subarray(0, n))
    this.inbox = this.inbox.subarray(n)
    return out
  }

  /**
   * 尽量取 n 字节，但**最多等 timeoutMs**；超时返回 null 且**不消耗**任何字节。
   *
   * 与 `takeBytes` 的区别是"可放弃"：用在那些"服务端有就发、没有也合法"的
   * 可选数据上（例如 HYBRID_EX 的早认证结果）。用 `takeBytes` 会把连接挂死。
   */
  private async tryTakeBytes(n: number, timeoutMs: number): Promise<Buffer | null> {
    const deadline = Date.now() + timeoutMs
    while (this.inbox.length < n) {
      const remain = deadline - Date.now()
      if (remain <= 0) return null
      if (this.closed) return null
      let timer: ReturnType<typeof setTimeout> | null = null
      await Promise.race([
        this.waitData(),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, remain)
          timer.unref?.()
        }),
      ])
      if (timer) clearTimeout(timer)
    }
    const out = Buffer.from(this.inbox.subarray(0, n))
    this.inbox = this.inbox.subarray(n)
    return out
  }

  private pendingMcs: ReturnType<typeof parseMcsPdu>[] = []
  private mcsWaiters: Array<{ type: number; resolve: (p: ReturnType<typeof parseMcsPdu>) => void }> =
    []

  private waitMcs(type: number): Promise<ReturnType<typeof parseMcsPdu>> {
    const idx = this.pendingMcs.findIndex((p) => p.type === type)
    if (idx >= 0) {
      const [found] = this.pendingMcs.splice(idx, 1)
      if (found) return Promise.resolve(found)
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`等待 MCS PDU(类型 ${String(type)}) 超时`)),
        10_000,
      )
      timer.unref?.()
      this.mcsWaiters.push({
        type,
        resolve: (p) => {
          clearTimeout(timer)
          resolve(p)
        },
      })
    })
  }

  /** stream 模式：把 inbox 里能解析的都解析掉 */
  private drainStream(): void {
    for (;;) {
      if (this.inbox.length === 0) return
      const first = this.inbox[0] as number
      // TPKT 版本号 3 = 慢速路径；其余按 fastpath 处理
      if (first === 0x03) {
        const frame = readTpkt(this.inbox)
        if (!frame) return
        this.inbox = this.inbox.subarray(frame.consumed)
        this.handleTpkt(frame.frame.payload)
        continue
      }
      let res: ReturnType<typeof parseFastpath>
      try {
        res = parseFastpath(this.inbox, {
          orderState: this.orderState,
          onFrame: (cmds) => this.emitFrame(cmds),
          onPointer: (p) => this.events.pointer?.(p),
          onUnknown: (code, size) => this.logUnknown(`fastpath-update-${code.toString(16)}`, size),
        })
      } catch (err) {
        /**
         * fastpath 解析失败**必须**把坏帧切掉再继续。
         *
         * 这里抛出的异常（典型是某个位图/绘图指令的字段我们还没实现对）如果
         * 逃出读循环，`inbox` 不会前进：之后每个数据块都会拿同一段字节重试、
         * 再抛一次，而排在它后面的**所有**消息（慢速路径的剪贴板/动态通道数据）
         * 永远轮不到处理 —— 现象就是"服务端明明在发，客户端一声不吭"。
         *
         * fastpath 帧是自包含的（帧头里的总长已在 parseFastpath 里校验过），
         * 丢弃这一批不会破坏后续帧边界；画面下一帧会重绘这块区域。
         */
        this.logUnknown('fastpath-parse-failed', this.inbox.length)
        this.lastParseError = err instanceof Error ? err.message : String(err)
        this.inbox = Buffer.alloc(0)
        return
      }
      if (res.consumed <= 0) return
      this.inbox = this.inbox.subarray(res.consumed)
    }
  }

  /**
   * 慢速路径入口：先解 MCS PDU，再在 userData 里判有没有 security header。
   *
   * 判别顺序（缺一不可）：
   * 1. `u16(0) === data.length` → 这就是 Share Control Header 的 totalLength，
   *    **没有**安全头（totalLength 覆盖自己到包尾）。
   * 2. 否则 u16(0) 是已知 SEC 标志、且去掉 4 字节后能对上 share control 长度 → 有安全头。
   * 3. 否则 u16(0) 是"无 share 头"的安全标志（licensing / autodetect / 多传输）→ 有安全头。
   * 只按第 2/3 条判会把 totalLength 恰好等于 0x1000/0x2000 的位图更新误判成安全头。
   */
  private handleTpkt(payload: Buffer): void {
    let pdu: ReturnType<typeof parseMcsPdu>
    try {
      pdu = parseMcsPdu(payload)
    } catch {
      return
    }

    if (pdu.type !== 26 && pdu.type !== 25) {
      this.pendingMcs.push(pdu)
      const waiter = this.mcsWaiters.find((w) => w.type === pdu.type)
      if (waiter) {
        this.mcsWaiters = this.mcsWaiters.filter((w) => w !== waiter)
        waiter.resolve(pdu)
      }
      return
    }

    // 虚拟通道：**没有** security header、也没有 Share 头，payload 就是通道报文。
    // 必须在慢速路径解析之前分流，否则会拿 cliprdr 的 `01 00 01 00` 当 totalLength。
    if (pdu.channelId !== this.globalChannel()) {
      this.dispatchChannel(pdu.channelId, pdu.payload)
      return
    }

    const data = pdu.payload
    let secFlags = 0
    let body = data
    if (data.length >= 4) {
      const head = data.readUInt16LE(0)
      if (head === data.length) {
        // 无安全头
      } else if (
        SEC_KNOWN.has(head) &&
        data.length >= 10 &&
        data.readUInt16LE(4) + 8 === data.length
      ) {
        secFlags = head
        body = data.subarray(4)
      } else if (SEC_KNOWN.has(head) && (head & (SEC.LICENSE_PKT | SEC.AUTODETECT_REQ | SEC.AUTODETECT_RSP | SEC.TRANSPORT_REQ | SEC.TRANSPORT_RSP | SEC.REDIRECTION_PKT | SEC.INFO_PKT)) !== 0) {
        secFlags = head
        body = data.subarray(4)
      }
    }

    if (secFlags & SEC.LICENSE_PKT) {
      this.handleLicense(body)
      return
    }
    if (secFlags !== 0) {
      // 带宽探测 / 多传输引导（AUTODETECT / TRANSPORT 系列）：不回应也不影响画面，
      // 回应只优化首屏延迟。这类 PDU 出现在**每个**会话开头，不是异常，
      // 所以只进调试日志（走 state 事件会把界面搞成"一堆红字"）。
      if (this.opts.wireDump === true) {
        process.stderr.write(
          `[sec] 跳过带宽探测类 PDU flags=0x${secFlags.toString(16)} ${hexDump(data, 32)}\n`,
        )
      }
      return
    }

    this.handleShare(body)
  }

  private handleShare(data: Buffer): void {
    try {
      parseSlowpath(data, {
        orderState: this.orderState,
        onDemandActive: (caps, shareId) => this.onDemandActive(caps, shareId),
        onDeactivate: () => {
          // 反应激活窗口内不能再发输入/刷新请求，否则服务端会报
          // `Unexpected client message in state ACTIVE` 并中断握手
          if (this.refreshTimer) {
            clearTimeout(this.refreshTimer)
            this.refreshTimer = null
          }
          this.setState('activation')
          this.events.reactivated?.()
        },
        onFrame: (cmds) => this.emitFrame(cmds),
        onPointer: (p) => this.events.pointer?.(p),
        onSessionInfo: (reason, text) => this.events.sessionInfo?.(text || `reason=${reason}`),
        onUnknown: (type, len) => this.logUnknown(`slow-${type.toString(16)}`, len),
      })
    } catch (e) {
      this.logUnknown('slowpath-error', data.length)
      void e
    }
  }

  /**
   * 许可（Licensing）PDU。
   *
   * 布局（FreeRDP `license_read_preamble` / [MS-RDPBCGR] 2.2.1.12）：
   *   bMsgType(1) + flags(1) + wMsgSize(2) + 负载
   * 注意**没有**单独的 0xFF 前导字节 —— `0xFF` 就是 bMsgType 本身（ERROR_ALERT）。
   * 早期把它当前导、把 data[1] 当 msgType，正好整体错位 2 字节。
   *
   * 应答策略（这里错一次就会毁掉整个连接）：
   * - 服务端发 **ERROR_ALERT**（例如 STATUS_VALID_CLIENT）说明流转已经结束，
   *   客户端**必须什么都不发**。Shadow/Windows 在发完这条后就立刻推进到
   *   DEMAND_ACTIVE；我们再补一个 alert 会被它当成下一条 Share Control PDU
   *   （20 字节、首 u16 恰为 0x0080）→ `invalid length, got 14, require 122` 直接断开。
   * - 只有收到 **LICENSE_REQUEST** 才回 ERROR_ALERT(STATUS_VALID_CLIENT) 声明"无需新许可"。
   */
  private handleLicense(data: Buffer): void {
    if (data.length < 4) return
    const msgType = data[0] as number
    // const flags = data[1]
    // const msgSize = data.readUInt16LE(2)
    if (msgType === LICENSE.ERROR_ALERT) {
      // 服务端自己报的错/状态，不需要我们回应
      return
    }
    if (msgType === LICENSE.REQUEST) {
      this.sendLicenseAlert()
      return
    }
    this.logUnknown(`license-0x${msgType.toString(16)}`, data.length)
  }

  /**
   * Licence Error Alert：`bMsgType(FF) + flags(03=version3) + wMsgSize(16)
   * + dwErrorCode(STATUS_VALID_CLIENT) + dwStateTransition(ST_NO_TRANSITION)
   * + bbErrorBlob{wBlobType=0, wBlobLen=0}`
   */
  private sendLicenseAlert(): void {
    const b = Buffer.alloc(16)
    b[0] = LICENSE.ERROR_ALERT
    b[1] = 0x03 // PREAMBLE_VERSION_3_0
    b.writeUInt16LE(16, 2) // wMsgSize（含自身 4 字节头）
    b.writeUInt32LE(LICENSE.STATUS_VALID_CLIENT, 4) // dwErrorCode
    b.writeUInt32LE(LICENSE.ST_NO_TRANSITION, 8) // dwStateTransition
    b.writeUInt16LE(0, 12) // bbErrorBlob.wBlobType
    b.writeUInt16LE(0, 14) // bbErrorBlob.wBlobLen
    this.sendSlowPathWithSec(b, SEC.LICENSE_PKT)
  }

  /** 带 security header 的慢速路径发送（licensing / autodetect 用） */
  private sendSlowPathWithSec(body: Buffer, flags: number): void {
    const sec = Buffer.alloc(4)
    sec.writeUInt16LE(flags, 0)
    sec.writeUInt16LE(0, 2)
    this.write(encodeSendData(this.userId, this.globalChannel(), Buffer.concat([sec, body])))
  }

  private emitFrame(commands: RdpFrameCommand[]): void {
    if (commands.length === 0) return
    this.frames += 1
    const now = Date.now()
    if (this.firstFrameAt === 0) this.firstFrameAt = now
    this.lastFrameAt = now
    this.events.frame?.(commands)
  }

  private logUnknown(key: string, size: number): void {
    if (this.unknownLogged.has(key)) return
    this.unknownLogged.add(key)
    this.events.state?.(this.state, `收到未处理的更新 ${key}（${String(size)} 字节），已跳过`)
  }

  // -------------------------------------------------------------- 状态

  private setState(state: RdpClientState, detail?: string): void {
    this.state = state
    this.events.state?.(state, detail)
  }

  private fail(err: Error): void {
    if (this.closed || this.failed) return
    this.failed = true
    this.closed = true
    this.setState('failed', err.message)
    const reject = this.activationReject
    this.activationReject = null
    reject?.(err)
    this.events.error?.(err)
    this.wakeAll()
  }

  private onSocketClose(): void {
    if (this.closed) return
    this.closed = true
    this.setState('closed')
    this.activationReject?.(new Error('连接已关闭'))
    this.wakeAll()
    this.events.close?.('连接已关闭')
  }

  private async withTimeout<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | null = null
    try {
      return await Promise.race([
        p,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(message)), ms)
        }),
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }
}
