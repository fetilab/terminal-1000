/**
 * IPC 契约：单一通道 + 域/动作路由。
 *
 * 设计要点
 * - 只有一条 Electron IPC 通道（`t1000`），避免通道名散落各处。
 * - 载荷统一 `{ domain, action, payload }`，主进程按 domain 分派到 handler。
 * - 入参在 handler 边界用 zod 校验；这里给出信封与各域的 schema 定义位置。
 */

import { z } from 'zod'

/** 唯一的 IPC 通道名 */
export const IPC_CHANNEL = 't1000' as const

/** IPC 域（与主进程服务边界一一对应，见 docs/ARCHITECTURE.md §3） */
export const IPC_DOMAINS = [
  'app',
  'store',
  'ssh',
  'sftp',
  'forward',
  'pty',
  'telnet',
  'vnc',
  'rdp',
  'serial',
  'monitor',
  'notes',
  'completion',
  'ai',
  'mcp',
  'sessionlog',
  'settings',
  'sync',
  'hotkey',
  'broadcast',
  'quickcmd',
  'system',
  'update',
  'shellIntegration',
  'clipboard',
] as const

export type IpcDomain = (typeof IPC_DOMAINS)[number]

/** 请求信封 */
export interface IpcRequest<D extends IpcDomain = IpcDomain, A extends string = string, P = unknown> {
  domain: D
  action: A
  payload: P
}

/** 成功响应 */
export interface IpcOk<T> {
  ok: true
  data: T
}

/** 失败响应：code 稳定可判，message 面向用户 */
export interface IpcErr {
  ok: false
  error: {
    code: IpcErrorCode
    message: string
    /** 可选的补充数据（如 zod 的 issues） */
    detail?: unknown
  }
}

export type IpcResponse<T> = IpcOk<T> | IpcErr

/** 稳定错误码 */
export type IpcErrorCode =
  | 'BAD_REQUEST'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'NOT_CONNECTED'
  | 'TIMEOUT'
  | 'UNSUPPORTED'
  | 'INTERNAL'

export const ipcRequestSchema = z.object({
  domain: z.enum(IPC_DOMAINS),
  action: z.string().min(1),
  payload: z.unknown(),
})

/** 构造请求（渲染侧用，保证类型收敛） */
export function ipcRequest<D extends IpcDomain, A extends string, P>(
  domain: D,
  action: A,
  payload: P,
): IpcRequest<D, A, P> {
  return { domain, action, payload }
}

/**
 * 各域动作名。集中登记以免拼写漂移；新增动作先加这里。
 */
export const Actions = {
  app: [
    'getInfo',
    'getPaths',
    'openExternal',
    'showItemInFolder',
    'quit',
    'relaunch',
    // 延迟探测：ping 单个目标；pingMany 一次探一批（列表刷新用，避免 N 次 IPC 往返）
    'ping',
    'pingMany',
    // 本机文件对话框与默认程序打开（Electron 32+ 渲染层拿不到 File.path，必须主进程做）
    'pickLocalPath',
    'openPath',
    // kitty 内核的 wasm 字节（渲染层 Worker 需要它才能实例化；打包后不在 node_modules 里）
    'kittyWasm',
    // 动态背景 TS 脚本：读源码并转译成 JS（内置脚本按名字取，自定义脚本按路径取）
    'compileBackgroundScript',
    // 动态背景：列出内置脚本名（设置下拉用）
    'listBackgroundScripts',
    /** 打开一个新的应用窗口 */
    'newWindow',
    /** 导出诊断包（脱敏设置 + 日志摘要 + 环境信息） */
    'exportDiagnostics',
  ] as const,

  store: [
    'listConnections',
    'getConnection',
    'saveConnection',
    'deleteConnection',
    'moveConnection',
    'listGroups',
    'saveGroup',
    'deleteGroup',
    'exportBackup',
    'importBackup',
    'setMasterPassword',
    'unlock',
    'lock',
    'isUnlocked',
    'search',
    /** 解析 ~/.ssh/config 并批量导入连接（与 importBackup 是两件事） */
    'importOpenSsh',
    /** 可复用的登录凭证（实现早已存在，此前漏声明） */
    /** 工作区布局：按连接独立保存分屏/标签结构（spec：布局存在本地数据库） */
    'listLayouts',
    'saveLayout',
    'deleteLayout',
    'listCredentials',
    'saveCredential',
    /** 删除一个已保存的登录凭证 */
    'deleteCredential',
  ] as const,


  ssh: [
    'connect',
    'disconnect',
    'listSessions',
    'write',
    'resize',
    'verifyHostKey',
    'respondAuth',
    'testConnection',
    'reconnect',
    'setEncoding',
    /** 读取交互式 shell 的当前目录（来自 OSC 7；未知时 cwd 为 null） */
    'getCwd',
    /** 生成一对 SSH 密钥（返回公钥 + 私钥文本，不落盘） */
    'generateKeyPair',
    /** 列出已记住的主机指纹（known hosts） */
    'listKnownHosts',
    /** 忘记某个已记住的主机指纹 */
    'forgetKnownHost',
  ] as const,

  sftp: [
    'list',
    'stat',
    'mkdir',
    'rename',
    'remove',
    'chmod',
    /** 只算不改：预览将要执行的 chmod 命令（spec 要求的「预备执行命令区域」） */
    'previewChmod',
    'home',
    'readFile',
    'writeFile',
    'upload',
    'download',
    'cancelTransfer',
    'listTransfers',
    'openEditor',
    /** 把本地编辑副本的改动写回远端（用户在编辑器里保存后调用） */
    'saveEditor',
    /** 结束编辑会话（停止监听本地副本） */
    'closeEditor',
    // 远端目录监听（轮询实现；SFTP 协议本身无 watch 能力）
  ] as const,

  forward: [
    'open',
    'close',
    'list',
    /** 隧道模板（实现早已存在，此前漏声明 —— 声明缺失会让渲染层拿不到类型） */
    'templates',
  ] as const,

  // pty 也要 getCwd：本地终端与 SSH 终端应有一致的能力
  pty: ['open', 'close', 'write', 'resize', 'list', 'listProfiles', 'listShells',
    'getCwd',
  ] as const,

  telnet: ['connect', 'disconnect', 'write',
    /** 会话列表与终端尺寸调整（实现早已存在，此前漏声明） */
    'list',
    'resize',
  ] as const,

  vnc: [
    'connect',
    'disconnect',
    'sendPointer',
    'sendKey',
    'sendWheel',
    'sendClipboard',
    /** 请求远端改变分辨率（ExtendedDesktopSize + SetDesktopSize，不支持时如实回 supported:false） */
    'sendResize',
    'refresh',
  ] as const,

  rdp: [
    'connect',
    'disconnect',
    /** 请求远端改分辨率（Display Control 虚拟通道；不支持时回退为重启会话） */
    'sendResize',
    'sendPointer',
    'sendMouse',
    'sendKey',
    'sendWheel',
    'sendClipboard',
    /** 请服务端重画整屏（标签页切回来、窗口从最小化恢复） */
    'refresh',
    /** 隐藏时抑制服务端输出，省带宽 */
    'suppressOutput',
    /** 会话统计（帧数/带宽） */
    'stats',
  ] as const,

  serial: [
    /** 枚举本机可用串口设备 */
    'listPorts',
    'open',
    'close',
    'write',
    'resize',
  ] as const,

  monitor: [
    'start',
    'stop',
    'getSnapshot',
    'listCards',
    'setCards',
    'refresh',
    /** 读取某会话最近一段时间的指标历史（用于曲线图） */
    'getHistory',
    /** 远端常驻代理（经 SSH 隧道采集）：探测 / 安装 / 停止 / 卸载 / 拒绝 */
    'probeAgent',
    'installAgent',
    'stopAgent',
    'uninstallAgent',
    'declineAgent',
  ] as const,

  notes: [
    'list',
    'get',
    'save',
    'delete',
    'restore',
    'purge',
    'listFolders',
    'saveFolder',
    'deleteFolder',
  ] as const,

  completion: [
    'complete',
    'settings',
    'setSettings',
    'listSpecs',
    /** 命令搜索 / 离线命令手册：查用途、安装方式、语法、参数与示例 */
    'search',
  ] as const,

  ai: ['listChats', 'getChat', 'send', 'cancel', 'deleteChat', 'listProviders', 'setProvider'] as const,

  mcp: [
    'status',
    'start',
    'stop',
    'listTools',
    'setPolicy',
    // 客户端令牌管理：明文令牌只在 createClient 返回一次，之后只有摘要
    'listClients',
    'createClient',
    'revokeClient',
  ] as const,

  sessionlog: [
    'start',
    'stop',
    'list',
    'read',
    'delete',
    /** 读回放帧（按时间区间取，不一次塞整场录制） */
    'replay',
    /** 录制设置（间隔/自动压缩/是否录制） */
    'getSettings',
    'setSettings',
    /** 把某场录制导出为 asciinema .cast 文本 */
    'exportCast',
  ] as const,

  /**
   * Shell Integration（OSC 133 命令块）。
   * 一个域覆盖所有会话类型（ssh / pty / telnet）—— 解析走 subscribeAllSessionData，
   * 不需要在 ssh 与 pty 里各放一份（那样迟早会不一致）。
   */
  shellIntegration: ['listCommandBlocks'] as const,

  /**
   * 系统剪贴板。
   *
   * 为什么不让渲染层直接用 `navigator.clipboard`：那是 HTML 剪贴板 API，
   * 在 Electron 里有两条硬限制 ——
   * 1. `writeText`/`readText` 都要求 **document 有焦点**，否则直接
   *    `NotAllowedError: Document is not focused`（切走窗口、点开右键菜单、
   *    拖选后失焦的瞬间就会失败）；
   * 2. `readText` 还要 `clipboard-read` 权限，而 Electron 默认不授予。
   * 主进程的 `clipboard` 模块直接对接系统剪贴板，不受这两条限制，
   * 行为也与系统里别的程序完全一致（X11 上还能正确成为 selection owner）。
   */
  clipboard: [
    /** 读系统剪贴板文本（读不到返回空串） */
    'read',
    /** 写系统剪贴板文本 */
    'write',
    /** 读 X11 PRIMARY 选择（中键粘贴用；其它平台回退到普通剪贴板） */
    'readSelection',
    /** 写 X11 PRIMARY 选择（选中即复制到 selection） */
    'writeSelection',
  ] as const,

  settings: ['getAll', 'get', 'set', 'reset'] as const,

  sync: [
    'status',
    'login',
    'logout',
    'push',
    'pull',
    'resolveConflict',
    /** 设置传输方式（http 仅回环 / tls 加密通道）。显式选择，不做自动回退 */
    'setTransport',
    /** 探测 TLS 服务端证书身份（只握手、不发数据）→ 交用户核对指纹 */
    'inspectServer',
    /** 用户确认指纹后写入钉扎 */
    'trustServer',
    /** 清除钉扎（仅在明确知道服务端换了密钥时用） */
    'forgetServer',
  ] as const,

  broadcast: [
    /** 用一批已打开的会话建立广播组 */
    'create',
    /** 解散广播组（不影响会话本身） */
    'dissolve',
    'add',
    'remove',
    /** 切换独立 / 广播模式 */
    'setMode',
    /** 广播输入（广播模式下由渲染层把任意终端的输入发到这里） */
    'send',
    'list',
    'status',
  ] as const,

  update: [
    /** 当前版本与上次检查结果（不发网络请求） */
    'getInfo',
    /** 主动检查更新 */
    'check',
    /** 用系统浏览器打开下载页（不自动下载/安装） */
    'openDownload',
    /** 下载当前平台对应的安装包并校验 SHA256SUMS（保存到下载目录） */
    'download',
  ] as const,

  system: [
    /** 立即锁定本地库（与自动锁屏共用事件） */
    'lockNow',
    /** 立即执行一次备份 */
    'backupNow',
    /** 列出已有备份（供恢复界面用） */
    'listBackups',
    /** 设置变更后重新应用运行期系统项（如开机自启） */
    'applyRuntime',
  ] as const,

  quickcmd: [
    'list',
    'listGroups',
    'save',
    'delete',
    'move',
    'reorder',
    'saveGroup',
    'deleteGroup',
    'previewGroupDelete',
    'search',
    'render',
    'parameterDialog',
    'execute',
    'paste',
    'analyze',
    'variables',
    'history',
    'clearHistory',
    'storage',
  ] as const,

  hotkey: [
    /** 列出全部绑定及其实时注册状态（是否被别的程序占用等） */
    'list',
    /** 重新从设置读取并注册（设置里改完快捷键后调用） */
    'reload',
    /** 只改一条绑定并立即生效 */
    'setBinding',
    /** 恢复默认快捷键 */
    'reset',
  ] as const,
} as const

export type DomainAction<D extends IpcDomain> = (typeof Actions)[D][number]
