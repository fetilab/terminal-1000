// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

/**
 * 连接建立层的三层封装：TPKT → X.224 → MCS/GCC。
 *
 * 每一层的长度字段都不是"自己的长度"而是"后续多少字节"，这是最容易写出 off-by-N
 * 的地方，所以这里**全部由函数算出**，不手写字面量。
 *
 * 协议出处与逐字节布局：
 * - [MS-RDPBCGR] 2.2.1.1（X.224 Connection Request/Confirm）
 * - [MS-RDPBCGR] 2.2.1.3（MCS Connect Initial with GCC Conference Create Request）
 * - [MS-RDPBCGR] 2.2.1.4（MCS Connect Response）
 * - [T.125] SendDataRequest
 *
 * 编码细节（PER/BER 的具体字节）与 FreeRDP 的 `libfreerdp/crypto/per.c`、
 * `ber.c`、`core/mcs.c` 保持一致 —— 这些是二进制协议，差一个字节服务端就直接断开。
 */

import { ByteReader, ByteWriter, readBerLength } from './buffer'

/** RDP 协商协议位（[MS-RDPBCGR] 2.2.1.1.1） */
export const PROTOCOL = {
  RDP: 0x00000000,
  SSL: 0x00000001,
  HYBRID: 0x00000002,
  RDSTLS: 0x00000004,
  HYBRID_EX: 0x00000008,
} as const

/** GCC 数据块类型（[MS-RDPBCGR] 2.2.1.3） */
export const CS = {
  CORE: 0xc001,
  SECURITY: 0xc002,
  NET: 0xc003,
  CLUSTER: 0xc004,
  MONITOR: 0xc005,
  MONITOR_EX: 0xc006,
} as const

export const SC = {
  CORE: 0x0c01,
  SECURITY: 0x0c02,
  NET: 0x0c03,
} as const

const BER_CLASS_APPL = 0x40
const BER_CONSTRUCT = 0x20
const BER_TAG_MASK = 0x1f
const MCS_TYPE_CONNECT_INITIAL = 101
const MCS_TYPE_CONNECT_RESPONSE = 102

/**
 * MCS 的 UserId / ChannelId 在 PER 里是"偏移编码"：`per_write_integer16(v, min)`
 * 实际写的是 `v - min`。UserId 的 min 是 1001（MCS_BASE_CHANNEL_ID），
 * 所以写 AttachUser/ChannelJoin/SendData 的 initiator 时必须先减 1001。
 * 写原始值会让服务端算出 `userId + 1001`，与已附加的用户对不上 —— 表现为
 * `rdp_server_accept_mcs_channel_join_request() fail` 并直接断开。
 */
export const MCS_BASE_CHANNEL_ID = 1001

// ---------------------------------------------------------------------------
// TPKT + X.224
// ---------------------------------------------------------------------------

/** TPKT 头（4 字节）：version 3 + reserved + **大端**总长 */
export function encodeTpkt(payload: Buffer): Buffer {
  const w = new ByteWriter()
  w.u8(3).u8(0).u16be(payload.length + 4).raw(payload)
  return w.build()
}

export interface TpktFrame {
  /** 去掉 TPKT 头之后的负载 */
  payload: Buffer
}

/** 从流里切出完整 TPKT 帧；数据不足返回 null（TCP 是流，必须等） */
export function readTpkt(buffer: Buffer): { frame: TpktFrame; consumed: number } | null {
  if (buffer.length < 4) return null
  if (buffer[0] !== 3) throw new Error(`TPKT 版本不是 3（实际 ${String(buffer[0])}）`)
  const total = buffer.readUInt16BE(2)
  if (total < 4) throw new Error(`TPKT 长度非法: ${total}`)
  if (buffer.length < total) return null
  return { frame: { payload: buffer.subarray(4, total) }, consumed: total }
}

/**
 * X.224 Connection Request（带 RDP 协商请求）。
 *
 * `cookie` 是负载均衡/网关用的 `Cookie: mstshash=用户`，绝大多数服务器忽略，
 * 但某些网关会按它分流，所以带上更保险（FreeRDP 也带）。
 */
export function encodeX224ConnectionRequest(
  requestedProtocols: number,
  cookie?: string,
  /** 期望的 8 字节随机数（Service Pack 级别用不上，测试可注入） */
): Buffer {
  const w = new ByteWriter()
  // RDP Negotiation Request（[MS-RDPBCGR] 2.2.1.1.1）
  const neg = new ByteWriter()
  neg.u8(0x01) // type = RDP_NEG_REQ
  neg.u8(0x00) // flags
  neg.u16(8) // length
  neg.u32(requestedProtocols)
  const negBuf = neg.build()

  const cookieBuf =
    cookie === undefined ? Buffer.alloc(0) : Buffer.from(`Cookie: mstshash=${cookie}\r\n`, 'latin1')

  const body = Buffer.concat([cookieBuf, negBuf])
  // LI 后面：code(1) + dst-ref(2) + src-ref(2) + class(1) + body
  const li = 6 + body.length
  w.u8(li)
  w.u8(0xe0) // X224_TPDU_CONNECTION_REQUEST
  w.u16(0) // dst-ref
  w.u16(0) // src-ref
  w.u8(0) // class 0
  w.raw(body)
  return encodeTpkt(w.build())
}

export interface X224ConnectionConfirm {
  /** 服务端选定的协议（PROTOCOL.*） */
  selectedProtocol: number | null
  /** 失败时服务端给的原因码 */
  failureCode: number | null
}

/** 解析 X.224 Connection Confirm（含 RDP Negotiation Response / Failure） */
export function parseX224ConnectionConfirm(payload: Buffer): X224ConnectionConfirm {
  const r = new ByteReader(payload)
  const li = r.u8()
  void li
  const code = r.u8()
  if (code !== 0xd0) {
    throw new Error(`期望 X.224 Connection Confirm(0xD0)，实际 0x${code.toString(16)}`)
  }
  r.u16() // dst-ref
  r.u16() // src-ref
  r.u8() // class
  if (r.remaining < 8) return { selectedProtocol: null, failureCode: null }

  const type = r.u8()
  r.u8() // flags
  const len = r.u16()
  const value = r.u32()
  if (type === 0x02 && len === 8) return { selectedProtocol: value, failureCode: null }
  if (type === 0x03) return { selectedProtocol: null, failureCode: value }
  return { selectedProtocol: null, failureCode: null }
}

/** X.224 Data TPDU 头（3 字节）：用于承载 MCS PDU */
export function encodeX224Data(payload: Buffer): Buffer {
  return Buffer.concat([Buffer.from([0x02, 0xf0, 0x80]), payload])
}

// ---------------------------------------------------------------------------
// BER / PER 小工具（RDP 混用两种编码，别用错）
// ---------------------------------------------------------------------------

function berLength(n: number): Buffer {
  if (n < 0x80) return Buffer.from([n])
  if (n <= 0xff) return Buffer.from([0x81, n])
  if (n <= 0xffff) {
    const b = Buffer.alloc(3)
    b[0] = 0x82
    b.writeUInt16BE(n, 1)
    return b
  }
  const b = Buffer.alloc(4)
  b[0] = 0x83
  b.writeUIntBE(n, 1, 3)
  return b
}

/** BER INTEGER：最少字节，最高位为 1 时补 0x00 */
function berInteger(v: number): Buffer {
  if (v === 0) return Buffer.from([0x02, 0x01, 0x00])
  const bytes: number[] = []
  let x = v
  while (x > 0) {
    bytes.unshift(x & 0xff)
    x = Math.floor(x / 256)
  }
  if (((bytes[0] as number) & 0x80) !== 0) bytes.unshift(0x00)
  return Buffer.concat([Buffer.from([0x02, bytes.length]), Buffer.from(bytes)])
}

/** BER SEQUENCE（0x30） */
function berSequence(body: Buffer): Buffer {
  return Buffer.concat([Buffer.from([0x30]), berLength(body.length), body])
}

function berOctetString(data: Buffer): Buffer {
  return Buffer.concat([Buffer.from([0x04]), berLength(data.length), data])
}

function berBool(v: boolean): Buffer {
  return Buffer.from([0x01, 0x01, v ? 0xff : 0x00])
}

/** PER 长度（注意与 BER 不同：>0x7F 时用 0x80|0x00 双字节大端） */
function perLength(n: number): Buffer {
  if (n <= 0x7f) return Buffer.from([n])
  const b = Buffer.alloc(2)
  b.writeUInt16BE(n | 0x8000, 0)
  return b
}

// ---------------------------------------------------------------------------
// MCS Connect Initial（GCC Conference Create Request）
// ---------------------------------------------------------------------------

export interface ClientCoreParams {
  desktopWidth: number
  desktopHeight: number
  /** 期望色深（服务端可能降级） */
  colorDepth: number
  clientName: string
  /** 键盘布局（0x0409 = 美式英语），影响远端输入法/键位映射 */
  keyboardLayout?: number
  /** 服务端在协商阶段选定的协议，要回填到 core data 里 */
  selectedProtocol: number
  /** 物理尺寸/缩放（高 DPI 客户端才需要） */
  desktopScaleFactor?: number
  deviceScaleFactor?: number
}

/** 虚拟通道定义（8 字节名字，不足补 0） */
export interface ChannelDef {
  name: string
  options?: number
}

/**
 * `CHANNEL_DEF.options`（[MS-RDPBCGR] 2.2.1.3.4）。
 *
 * `CHANNEL_OPTION_INITIALIZED` 是**必填**，而且是"沉默型"错误：不填它服务端
 * 照样回 `ChannelJoinConfirm` 成功，但之后永远不往这条通道发任何数据。
 * 现象是"通道明明加入成功，却一直等不到 MONITOR_READY / DVC CAPS"，
 * 从客户端看跟"服务端不支持该通道"一模一样。
 */
export const CHANNEL_OPTION = {
  INITIALIZED: 0x80000000,
  ENCRYPT_RDP: 0x40000000,
  ENCRYPT_SC: 0x20000000,
  ENCRYPT_CS: 0x10000000,
  COMPRESS_RDP: 0x00800000,
  COMPRESS: 0x00400000,
  SHOW_PROTOCOL: 0x00200000,
} as const

/**
 * 两个静态通道的 flags 取真客户端（xfreerdp）的实测值。
 *
 * cliprdr = INITIALIZED|ENCRYPT_RDP|COMPRESS_RDP|SHOW_PROTOCOL
 * drdynvc = INITIALIZED|ENCRYPT_RDP|COMPRESS_RDP
 *
 * 加密位在 TLS 会话里其实不起作用（整条链路已经加密），但服务端会拿它做
 * "这条通道是不是按老规矩声明的" 判断，跟真客户端保持一致最省事。
 */
export const CHANNEL_FLAGS_CLIPRDR =
  CHANNEL_OPTION.INITIALIZED |
  CHANNEL_OPTION.ENCRYPT_RDP |
  CHANNEL_OPTION.COMPRESS_RDP |
  CHANNEL_OPTION.SHOW_PROTOCOL
export const CHANNEL_FLAGS_DRDYNVC =
  CHANNEL_OPTION.INITIALIZED | CHANNEL_OPTION.ENCRYPT_RDP | CHANNEL_OPTION.COMPRESS_RDP

/**
 * CS_CORE（234 字节）。
 *
 * 字段顺序严格按 [MS-RDPBCGR] 2.2.1.3.2，少一个字段后面全部错位 ——
 * 而服务端的反应通常只是"连接被重置"，没有其它线索。
 */
export function encodeClientCoreData(p: ClientCoreParams): Buffer {
  const w = new ByteWriter()
  w.u16(CS.CORE)
  w.u16(234)
  w.u32(0x00080004) // version = RDP 5.0（0x00080004）
  w.u16(p.desktopWidth)
  w.u16(p.desktopHeight)
  w.u16(0xca01) // colorDepth: RNS_UD_COLOR_8BPP（被 postBeta2ColorDepth 覆盖）
  w.u16(0xaa03) // SASSequence: RNS_UD_SAS_DEL
  w.u32(p.keyboardLayout ?? 0x0409)
  w.u32(0x00000f00) // clientBuild（2600 之后无实际意义）

  // clientName：32 字节，UTF-16LE，最多 15 字符 + NUL
  const nameBuf = Buffer.from(p.clientName.slice(0, 15), 'utf16le')
  w.raw(nameBuf)
  w.raw(Buffer.alloc(32 - nameBuf.length))

  w.u32(4) // keyboardType: IBM 增强 101/102 键
  w.u32(0) // keyboardSubType
  w.u32(12) // keyboardFunctionKey（12 个功能键）
  w.raw(Buffer.alloc(64)) // imeFileName

  w.u16(0xca01) // postBeta2ColorDepth = RNS_UD_COLOR_8BPP（被 highColorDepth 覆盖）
  w.u16(1) // clientProductId
  w.u32(0) // serialNumber
  w.u16(highColorDepth(p.colorDepth))
  w.u16(supportedColorDepths(p.colorDepth))
  w.u16(earlyCapabilityFlags(p.colorDepth))
  w.raw(Buffer.alloc(64)) // clientDigProductId
  w.u8(0) // connectionType（0 = 普通 RDP）
  w.u8(0) // pad1octet
  w.u32(p.selectedProtocol) // serverSelectedProtocol
  w.u32(0) // desktopPhysicalWidth
  w.u32(0) // desktopPhysicalHeight
  w.u16(0) // desktopOrientation
  w.u32(p.desktopScaleFactor ?? 100)
  w.u32(p.deviceScaleFactor ?? 100)

  const out = w.build()
  // TS_UD_CS_CORE 的 lengthCapability **包含** type+length 这 4 字节，标准值 234
  if (out.length !== 234) throw new Error(`CS_CORE 长度算错: ${out.length}（应为 234）`)
  return out
}

/**
 * highColorDepth 取值就是**位宽本身**（FreeRDP `gcc.c` 的 HIGH_COLOR_DEPTH 枚举：
 * 0x04/0x08/0x0F/0x10/0x18），不是"特性位掩码"。
 *
 * 早期这里按位掩码写（32bpp → 0x0008），服务端把它读成 8bpp
 * （`gcc_read_client_core_data` 里直接 `clientColorDepth = highColorDepth`），
 * 于是整条会话降级成 8bpp 调色板位图。
 *
 * 32bpp 的表示法是 **highColorDepth = 24 + earlyCapabilityFlags 里的
 * RNS_UD_CS_WANT_32BPP_SESSION(0x0002)**。
 */
function highColorDepth(bpp: number): number {
  if (bpp >= 32) return 0x18 // 24，配合 WANT_32BPP 才能拿到 32bpp 会话
  if (bpp >= 24) return 0x18
  if (bpp >= 16) return 0x10
  if (bpp >= 15) return 0x0f
  return 0x08
}

/** 支持的色深位掩码：0x1=24bpp 0x2=16bpp 0x4=15bpp 0x8=32bpp */
function supportedColorDepths(bpp: number): number {
  if (bpp >= 32) return 0x000f // 24/16/15/32 全收
  if (bpp >= 24) return 0x000b // 24/16/15
  return 0x000a // 16/15
}

/** earlyCapabilityFlags：32bpp 会话必须显式声明 WANT_32BPP */
function earlyCapabilityFlags(bpp: number): number {
  const WANT_32BPP_SESSION = 0x0002
  return bpp >= 32 ? WANT_32BPP_SESSION : 0
}

/** CS_SECURITY：声明"RDP 层不做加密"（TLS 已加密；纯 RDP 时另行处理） */
export function encodeClientSecurityData(encryptionMethods: number, extEncryptionMethods: number): Buffer {
  const w = new ByteWriter()
  w.u16(CS.SECURITY).u16(12).u32(encryptionMethods).u32(extEncryptionMethods)
  return w.build()
}

/** CS_NET：请求加入的虚拟通道列表 */
export function encodeClientNetworkData(channels: readonly ChannelDef[]): Buffer {
  const w = new ByteWriter()
  w.u16(CS.NET)
  // length = header(4) + channelCount(4) + N × CHANNEL_DEF(12)
  w.u16(8 + channels.length * 12)
  // channelCount 是 **UINT32**（不是 u16）。写成 u16 会让服务端把后面的通道名
  // 当成计数读，报 `invalid length ... require at least 1818427394`。
  w.u32(channels.length)
  for (const ch of channels) {
    const name = Buffer.alloc(8)
    Buffer.from(ch.name, 'latin1').copy(name, 0, 0, Math.min(8, ch.name.length))
    w.raw(name)
    w.u32(ch.options ?? 0)
  }
  return w.build()
}

export interface ConnectInitialParams {
  core: ClientCoreParams
  channels: readonly ChannelDef[]
  /** 是否在 CS_SECURITY 里声明不使用 RDP 加密（TLS/NLA 时 true） */
  noRdpEncryption?: boolean
  /** 客户端期望的最大通道数等，一般用默认值 */
  maxChannelIds?: number
}

/** 组装完整 MCS Connect Initial PDU（含 TPKT / X.224） */
export function encodeMcsConnectInitial(p: ConnectInitialParams): Buffer {
  const blocks = Buffer.concat([
    encodeClientCoreData(p.core),
    encodeClientSecurityData(0, 0),
    encodeClientNetworkData(p.channels),
  ])

  // DomainParameters（[T.125]）：前四个由调用方/规范给定，其余是固定值
  // 取值对齐 FreeRDP libfreerdp/core/mcs.c:mcs_new()
  //   target  = (34,     2,     0,     0xFFFF)
  //   minimum = (1,      1,     1,     0x420)
  //   maximum = (0xFFFF, 0xFC17, 0xFFFF, 0xFFFF)
  const maxChannelIds = p.maxChannelIds ?? 34
  const domainParams = (a: number, b: number, c: number, maxPdu: number): Buffer =>
    berSequence(
      Buffer.concat([
        berInteger(a), // maxChannelIds
        berInteger(b), // maxUserIds
        berInteger(c), // maxTokenIds
        berInteger(1), // numPriorities（恒为 1）
        berInteger(0), // minThroughput（恒为 0）
        berInteger(1), // maxHeight（恒为 1）
        berInteger(maxPdu), // maxMCSPDUsize
        berInteger(2), // protocolVersion（恒为 2）
      ]),
    )

  const target = domainParams(maxChannelIds, 2, 0, 0xffff)
  const minimum = domainParams(1, 1, 1, 0x420)
  const maximum = domainParams(0xffff, 0xfc17, 0xffff, 0xffff)

  // GCC Conference Create Request 的内容（FreeRDP 的 "connectPDU"）：
  //   choice(conferenceCreateRequest) + selection(userData present) + numericString("1")
  //   + padding + numberOfSets(1) + choice(0xC0) + octetString("Duca") + octetString(blocks)
  const inner = Buffer.concat([
    Buffer.from([0x00]), // ConnectGCCPDU: conferenceCreateRequest
    Buffer.from([0x08]), // ConferenceCreateRequest: userData 存在
    perLength(0), // numeric string 长度（min 1，故 0）
    Buffer.from([0x10]), // BCD "1"
    Buffer.from([0x00]), // padding
    Buffer.from([0x01]), // number of UserData sets
    Buffer.from([0xc0]), // UserData::value present + h221NonStandard
    // h221NonStandard 的 PER OCTET STRING 长度是 `length - min`（min=4），
    // 所以 4 字节的 "Duca" 前面写的是 **0x00** 而不是 0x04。
    // 写成 0x04 时 FreeRDP 服务端会报 `per_read_octet_string: length mismatch: 8!= 4`
    // 并直接断开 —— 这是最隐蔽的一个坑。
    perLength(0),
    Buffer.from('Duca', 'latin1'),
    perLength(blocks.length),
    blocks,
  ])

  // ConnectData: key select 0 + ITU-T T.124 (02/98) OID = 0.0.20.124.0.1
  const gcc = Buffer.concat([
    Buffer.from([0x00]),
    Buffer.from([0x05, 0x00, 20, 124, 0x00, 0x01]),
    perLength(inner.length),
    inner,
  ])

  // ConnectInitial（[T.125] Connect-Initial）是 **APPLICATION 101 的 implicit SEQUENCE**，
  // 内容依次为：两个 DomainSelector、upwardFlag、三组 DomainParameters、userData(OCTET STRING)。
  // 少写前面六段服务端会直接把整包丢掉（表现为「连上但没有任何响应」）。
  const connectInitialBody = Buffer.concat([
    berOctetString(Buffer.from([0x01])), // callingDomainSelector
    berOctetString(Buffer.from([0x01])), // calledDomainSelector
    berBool(true), // upwardFlag
    target,
    minimum,
    maximum,
    berOctetString(gcc), // userData：装着 ConnectData
  ])

  const mcs = Buffer.concat([
    Buffer.from([BER_CLASS_APPL | BER_CONSTRUCT | BER_TAG_MASK, MCS_TYPE_CONNECT_INITIAL]),
    berLength(connectInitialBody.length),
    connectInitialBody,
  ])

  return encodeTpkt(encodeX224Data(mcs))
}

// ---------------------------------------------------------------------------
// MCS 简单 PDU（Erect Domain / Attach User / Channel Join / Send Data）
// ---------------------------------------------------------------------------

/**
 * MCS 域 PDU 用 **PER** 编码：choice 单字节 + 字段，**没有长度前缀**。
 * （只有 Connect Initial/Response 是 BER 带长度 —— 混用是这里的经典坑。）
 * TPKT 的总长字段负责界定边界，所以不需要 PDU 自己的长度。
 */
function mcsPdu(type: number, body: Buffer, options = 0): Buffer {
  const w = new ByteWriter()
  w.u8(((type << 2) | (options & 0x03)) & 0xff)
  w.raw(body)
  return encodeTpkt(encodeX224Data(w.build()))
}

/** Erect Domain Request：`04 01 00 01 00` */
export function encodeErectDomainRequest(): Buffer {
  return mcsPdu(1, Buffer.from([0x01, 0x00, 0x01, 0x00]))
}

/** Attach User Request：`28` */
export function encodeAttachUserRequest(): Buffer {
  return mcsPdu(10, Buffer.alloc(0))
}

/** Channel Join Request：`38 <userId-1001 BE> <channelId BE>` */
export function encodeChannelJoinRequest(userId: number, channelId: number): Buffer {
  const b = Buffer.alloc(4)
  b.writeUInt16BE(Math.max(0, userId - MCS_BASE_CHANNEL_ID) & 0xffff, 0)
  b.writeUInt16BE(channelId & 0xffff, 2)
  return mcsPdu(14, b)
}

/**
 * Send Data Request（承载所有上层数据）。
 *
 * 注意 userData 的长度字段**总是编成 2 字节**（`0x80 | hi`），这是 RDP 的实际做法，
 * 不是 PER 的"最短编码"—— 按最短编码写服务端会读错位。
 * initiator 同样要减 MCS_BASE_CHANNEL_ID。
 */
export function encodeSendData(userId: number, channelId: number, payload: Buffer): Buffer {
  // 头部固定 7 字节：initiator(2) + channelId(2) + dataPriority(1) + userDataLength(2)。
  // 早期这里写 `Buffer.alloc(5 + len)`，导致 payload 被截掉最后 2 字节、
  // 且 TPKT 总长比 userDataLength 声称的少 2 —— 服务端在
  // `rdp_read_header` 里做 `*length != tpktLength - headerLength` 校验就直接断开。
  const body = Buffer.alloc(7 + payload.length)
  body.writeUInt16BE(Math.max(0, userId - MCS_BASE_CHANNEL_ID) & 0xffff, 0)
  body.writeUInt16BE(channelId & 0xffff, 2)
  body[4] = 0x70 // dataPriority = top(0) | segmentation begin+end(11)
  body.writeUInt16BE((payload.length | 0x8000) & 0xffff, 5)
  payload.copy(body, 7)
  return mcsPdu(25, body)
}

// ---------------------------------------------------------------------------
// 解析：MCS Connect Response
// ---------------------------------------------------------------------------

export interface ServerCoreData {
  version: number
  /** 服务端选定的协议（与 X.224 协商结果应一致） */
  requestedProtocols: number
  earlyCapabilityFlags: number
}

export interface ServerSecurityData {
  encryptionMethod: number
  encryptionLevel: number
  /** Standard RDP Security 才有的 32 字节随机数 */
  serverRandom: Buffer | null
  /** 服务端 X.509 证书（含 RSA 公钥），仅 PROTOCOL_RDP 时下发 */
  serverCertificate: Buffer | null
}

export interface ConnectResponseData {
  /** 服务端分配的通道 ID（MCS result） */
  mcsResult: number
  core: ServerCoreData | null
  security: ServerSecurityData | null
  /** 服务端分配的 IO（全局）通道 ID，通常是 1003 */
  ioChannelId: number
  /**
   * 服务端为每个**请求过的**虚拟通道分配的 ID，**按请求顺序**排列。
   *
   * [MS-RDPBCGR] 2.2.1.4.4 的 TS_UD_SC_NET 只回 ID 数组、**不带通道名**，
   * 名字靠顺序对应（FreeRDP 的 `gcc_read_server_network_data` 直接写进
   * `mcs->channels[i]`，而那是按请求顺序填的）。早期按「id + name(8) + options(4)」
   * 解析（客户端格式）会把后面的字段整体读错位。
   */
  channelIds: number[]
  /** 原始 GCC 数据块（调试用） */
  rawBlocks: Array<{ type: number; data: Buffer }>
}

/** 解析 MCS Connect Response（TPKT 已剥掉） */
export function parseMcsConnectResponse(payload: Buffer): ConnectResponseData {
  const r = new ByteReader(payload)
  const li = r.u8()
  void li
  const code = r.u8()
  if (code !== 0xf0) throw new Error(`Connect Response 期望 X.224 Data(0xF0)，实际 0x${code.toString(16)}`)
  r.u8() // EOT

  const tag1 = r.u8()
  const tag2 = r.u8()
  if (tag1 !== 0x7f || tag2 !== MCS_TYPE_CONNECT_RESPONSE) {
    throw new Error(`期望 MCS Connect Response(0x7F66)，实际 0x${tag1.toString(16)}${tag2.toString(16)}`)
  }
  const len = readBerLength(r)
  const body = r.sub(Math.min(len, r.remaining))

  // ConnectResponse ::= SEQUENCE { result, calledConnectId, domainParameters, userData }
  const result = parseBerInteger(body)
  parseBerInteger(body) // calledConnectId
  parseDomainParameters(body)
  // userData 的外层是 BER OCTET STRING，但它的**内容**就是 ConnectData。
  // 这里只吃掉 tag + 长度，内容留给下面的 ConnectData 解析。
  expectBerTag(body, 0x04)
  readBerLength(body)

  // userData 内容是 ConnectData：choice(1) + OID(6) + PER 长度 + ConnectGCCPDU。
  // 直接把它当 GCC 块数组解析会立刻错位 —— 这是"channels 解析出空数组"的根因。
  const blocks = parseConnectDataBlocks(body)
  let core: ServerCoreData | null = null
  let security: ServerSecurityData | null = null
  let ioChannelId = 0
  const channelIds: number[] = []

  for (const b of blocks) {
    if (b.type === SC.CORE && b.data.length >= 8) {
      // TS_UD_SC_CORE（[MS-RDPBCGR] 2.2.1.4.2）只有三个 u32：
      //   version / clientRequestedProtocols / earlyCapabilityFlags
      // 桌面色深与分辨率是**客户端**在 CS_CORE 里声明的，服务端不回 ——
      // 早期按 CS_CORE 的布局去解，长度不足 12 就整块丢掉了。
      const br = new ByteReader(b.data)
      const version = br.u32()
      const requestedProtocols = br.u32()
      const earlyCapabilityFlags = br.remaining >= 4 ? br.u32() : 0
      core = { version, requestedProtocols, earlyCapabilityFlags }
    } else if (b.type === SC.SECURITY && b.data.length >= 8) {
      const br = new ByteReader(b.data)
      const encryptionMethod = br.u32()
      const encryptionLevel = br.u32()
      let serverRandom: Buffer | null = null
      let serverCertificate: Buffer | null = null
      if (br.remaining >= 12) {
        const randomLen = br.u32()
        br.u32() // randomMaxLen
        if (randomLen > 0 && randomLen <= br.remaining) serverRandom = br.bytes(randomLen)
      }
      if (br.remaining >= 4) {
        const certLen = br.u32()
        if (certLen > 0 && certLen <= br.remaining) serverCertificate = br.bytes(certLen)
      }
      security = { encryptionMethod, encryptionLevel, serverRandom, serverCertificate }
    } else if (b.type === SC.NET && b.data.length >= 4) {
      // TS_UD_SC_NET（[MS-RDPBCGR] 2.2.1.4.4）：
      //   mcsChannelId(u16) + channelCount(u16) + channelId(u16)×N（奇数补 2 字节）
      const br = new ByteReader(b.data)
      ioChannelId = br.u16()
      const count = br.u16()
      for (let i = 0; i < count && br.remaining >= 2; i += 1) channelIds.push(br.u16())
    }
  }

  return { mcsResult: result, core, security, ioChannelId, channelIds, rawBlocks: blocks }
}

function parseBerInteger(r: ByteReader): number {
  const tag = r.u8()
  // 0x02 = INTEGER，0x0A = ENUMERATED。Connect-Response 的 result 是 ENUMERATED，
  // 只认 0x02 会在「收到了 Connect Response」这一步就抛错。
  if (tag !== 0x02 && tag !== 0x0a) {
    throw new Error(`期望 BER INTEGER/ENUMERATED(0x02/0x0a)，实际 0x${tag.toString(16)}`)
  }
  const len = readBerLength(r)
  let v = 0
  for (let i = 0; i < len; i += 1) v = v * 256 + r.u8()
  return v
}

function parseDomainParameters(r: ByteReader): void {
  const tag = r.u8()
  if (tag !== 0x30) throw new Error(`期望 BER SEQUENCE(0x30)，实际 0x${tag.toString(16)}`)
  const len = readBerLength(r)
  const sub = r.sub(len)
  for (let i = 0; i < 8 && sub.remaining > 0; i += 1) parseBerInteger(sub)
}

function readBerOctetString(r: ByteReader): Buffer {
  expectBerTag(r, 0x04)
  const len = readBerLength(r)
  return r.bytes(Math.min(len, r.remaining))
}

function expectBerTag(r: ByteReader, want: number): void {
  const tag = r.u8()
  if (tag !== want) throw new Error(`期望 BER 标签 0x${want.toString(16)}，实际 0x${tag.toString(16)}`)
}

/** 拆出 GCC 里的 TS_UD_* 数据块（type u16 + length u16 + data） */
export function parseGccBlocks(b: Buffer): Array<{ type: number; data: Buffer }> {
  const out: Array<{ type: number; data: Buffer }> = []
  let pos = 0
  while (pos + 4 <= b.length) {
    const type = b.readUInt16LE(pos)
    const length = b.readUInt16LE(pos + 2)
    pos += 4
    if (length < 4 || pos + (length - 4) > b.length) break
    out.push({ type, data: Buffer.from(b.subarray(pos, pos + length - 4)) })
    pos += length - 4
  }
  return out
}

/** 读 PER 长度（1 字节，或 0x80|hi + lo 的两字节大端形式） */
function readPerLength(r: ByteReader): number {
  const b = r.u8()
  if ((b & 0x80) === 0) return b
  return ((b & 0x7f) << 8) | r.u8()
}

/** 读 PER INTEGER（长度前缀 + 大端值） */
function readPerInteger(r: ByteReader): number {
  const n = readPerLength(r)
  let v = 0
  for (let i = 0; i < n; i += 1) v = v * 256 + r.u8()
  return v
}

/** 读 PER INTEGER16（定长 2 字节大端，带最小值偏移） */
function readPerInteger16(r: ByteReader, min: number): number {
  return r.u16be() + min
}

/**
 * 从 ConnectData 里取出 GCC 数据块。
 *
 * ConnectData 布局（[T.124]，与 `gcc_read_conference_create_response` 对应）：
 * ```
 * choice(1)=0 | OID(0x05 00 14 7c 00 01) | PER 长度
 * ConnectGCCPDU: choice(1) | nodeID(2, min=1001) | tag(PER int) | result(1) | numberOfSets(1)
 * UserData: choice(1) | h221 键(PER 串) | PER 长度 + GCC 块
 * ```
 */
function parseConnectDataBlocks(r: ByteReader): Array<{ type: number; data: Buffer }> {
  try {
    r.u8() // ConnectData choice
    const oidLen = r.u8() // 0x05
    r.skip(oidLen) // OID 内容
    readPerLength(r) // connectPDU 长度

    r.u8() // ConnectGCCPDU choice（0 = conferenceCreateResponse）
    readPerInteger16(r, MCS_BASE_CHANNEL_ID) // nodeID
    readPerInteger(r) // tag
    r.u8() // result
    r.u8() // numberOfSets
    r.u8() // UserData choice（0xC0）
    const keyLen = readPerLength(r) + 4 // h221NonStandard 的 PER 串长度是 len-min，min=4
    r.skip(Math.min(keyLen, r.remaining)) // "McDn"

    const blocksLen = readPerLength(r)
    return parseGccBlocks(r.bytes(Math.min(blocksLen, r.remaining)))
  } catch {
    return []
  }
}

// ---------------------------------------------------------------------------
// 解析：其它 MCS PDU
// ---------------------------------------------------------------------------

export interface McsPdu {
  /** MCS 的 DOMAIN MCSPDU 类型（1=Erect,2=Disconnect,10=AttachUserReq,11=AttachUserCf,14=JoinReq,15=JoinCf,25=SendDataReq,26=SendDataInd,27=UniformSend,28=DisconnectUltimatum） */
  type: number
  /** SendData 时有效 */
  userId: number
  channelId: number
  payload: Buffer
}

/** 解析 TPKT 之后（X.224 + MCS）的任意 PDU */
export function parseMcsPdu(payload: Buffer): McsPdu {
  const r = new ByteReader(payload)
  const li = r.u8()
  void li
  const code = r.u8()
  if (code !== 0xf0) throw new Error(`期望 X.224 Data(0xF0)，实际 0x${code.toString(16)}`)
  r.u8() // EOT
  const choice = r.u8()
  const type = choice >> 2
  switch (type) {
    case 11: {
      // AttachUserConfirm ::= [APPLICATION 11] { result, initiator }
      const result = r.u8()
      const userId = r.u16be() + MCS_BASE_CHANNEL_ID
      return { type, userId, channelId: result, payload: Buffer.alloc(0) }
    }
    case 15: {
      // ChannelJoinConfirm ::= [APPLICATION 15] { result, initiator, requested, channelId? }
      const result = r.u8()
      const userId = r.remaining >= 2 ? r.u16be() + MCS_BASE_CHANNEL_ID : 0
      const requested = r.remaining >= 2 ? r.u16be() : 0
      const channelId = r.remaining >= 2 ? r.u16be() : requested
      return { type, userId, channelId: result === 0 ? channelId : requested, payload: Buffer.alloc(0) }
    }
    case 26:
    case 25: {
      // SendDataIndication / SendDataRequest { initiator, channelId, dataPriority, segmentation, userData }
      const userId = r.u16be() + MCS_BASE_CHANNEL_ID
      const channelId = r.u16be()
      r.u8() // dataPriority | segmentation
      const lenHi = r.u8()
      let length = 0
      if ((lenHi & 0x80) !== 0) {
        length = ((lenHi & 0x7f) << 8) | r.u8()
      } else {
        length = lenHi
      }
      const data = r.bytes(Math.min(length, r.remaining))
      return { type, userId, channelId, payload: data }
    }
    case 2: {
      // DisconnectProviderUltimatum
      return { type, userId: 0, channelId: 0, payload: r.restBytes() }
    }
    default:
      return { type, userId: 0, channelId: 0, payload: r.restBytes() }
  }
}
