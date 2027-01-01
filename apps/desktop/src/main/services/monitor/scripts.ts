// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

/**
 * 采集脚本的生成、分发与版本比对。
 *
 * 设计要点（这里是对参考实现低效点的改进）：
 * - **脚本只上传一次**：先读远端 `VERSION`，与本机 `SCRIPT_VERSION` 相同就直接跳过，
 *   连存在性检查都不做；只有版本不同或文件缺失（VERSION 读不到）才走一次安装命令。
 * - **安装是单次 exec**：用带引号的 heredoc 一次性写入脚本 + 版本号，
 *   不依赖 SFTP 子系统、不需要 chmod（用 `sh <file>` 调用）。
 * - **采集与安装都复用同一条既有 SSH 连接**（`session.exec`），不额外建连。
 * - 脚本输出是**单个 JSON 对象**且**按需采集**：只跑被启用卡片对应的模块，
 *   关掉的卡片不会产生任何远端命令。
 *
 * 脚本本体在 `COLLECTOR_SCRIPT`，已同步单独在 dash / busybox ash 下做过
 * `sh -n` 语法校验与真实 `/proc` 实跑校验（见 scripts.test.ts）。
 * Windows 服务器走同一套「版本比对 → 按需安装 → 按模块采集」协议的 PowerShell
 * 实现（COLLECTOR_PS1 + detectPlatformCommand / windows* 命令），见下方 Windows 段。
 */

import type { MonitorCardConfig, MonitorCardKind } from '@t1000/shared'

/**
 * 采集脚本版本。**改动 COLLECTOR_SCRIPT 时必须同时递增**，
 * 否则已安装过旧脚本的远端不会触发重新上传。
 */
export const SCRIPT_VERSION = '1'

/** 远端落地目录。用 $HOME 而不是 ~：命令可能被非交互 shell 执行，~ 不保证展开。 */
export const REMOTE_DIR = '$HOME/.t1000-monitor'
export const REMOTE_SCRIPT_PATH = `${REMOTE_DIR}/collect.sh`
export const REMOTE_VERSION_PATH = `${REMOTE_DIR}/VERSION`

/** heredoc 终止符（带引号，禁止远端做变量展开）；脚本正文不得包含它。 */
export const HEREDOC_MARKER = 'T1000_COLLECTOR_EOF'

/** 远端 VERSION 缺失时的哨兵输出 */
export const VERSION_MISSING_SENTINEL = '__T1000_MISSING__'
/** 安装命令成功时的哨兵输出 */
export const INSTALL_OK_SENTINEL = '__T1000_OK__'

/**
 * Windows PowerShell 采集脚本版本。**改动 COLLECTOR_PS1 时必须同时递增**。
 * 与 POSIX 的 SCRIPT_VERSION 相互独立：版本落在远端 `.t1000-monitor/ps.version`，
 * 不与 Linux 的 `VERSION` 文件共用（同一台 Windows 服务器上两套文件互不覆盖）。
 * 1：初版（实机验证发现 [ordered] 不能作函数参数类型，PS 5.1 解析直接失败）。
 * 2：To-Obj 参数改为无类型（[ordered] 类型标注是 PS 5.1 的解析错误）。
 * 3：网络模块累计字节改用 Win32_PerfRawData_Tcpip_NetworkInterface（raw BULK_COUNT
 *    计数器 = 开机以来累计字节），按实例名与 formatted 类精确 join；实测部分系统
 *    （Win11 SSH 环境）Get-NetAdapterStatistics / MSFT_NetAdapterStatistics 全部不可用。
 */
export const PS_SCRIPT_VERSION = '3'

/** Windows 远端落地目录/文件名（实际路径由 $env:USERPROFILE + Join-Path 拼出，天然容忍用户名里的空格） */
export const WIN_DIR_NAME = '.t1000-monitor'
export const WIN_SCRIPT_NAME = 'collect.ps1'
export const WIN_VERSION_NAME = 'ps.version'

/** 平台探测命中 Windows 时的哨兵输出（collector 以「stdout 包含哨兵」判 Windows） */
export const DETECT_WINDOWS_SENTINEL = '__T1000_WIN__'

/**
 * 安装命令的脚本分片大小（COLLECTOR_PS1 每片字符数）。
 *
 * Windows 单条命令行长度上限：cmd.exe 默认 shell 是 8191 字符（CreateProcess 总限 32767）。
 * 一条分片命令 = `powershell.exe ... -EncodedCommand <b64>`，b64 是「分片写入命令」的
 * UTF-16LE 再编码，长度约为命令文本的 2.67 倍；按 1600 字符分片时每条命令约 6.5k 字符，
 * 低于 cmd.exe 的 8191 上限并留有余量（测试里有逐条 < 8191 的断言）。
 */
export const WIN_INSTALL_CHUNK_CHARS = 1600

/**
 * 随包分发的 Windows PowerShell 采集脚本（`collectorPs1Lines().join('\n')`）。
 * 目标是 Windows 10 / Server 2016+ 自带的 Windows PowerShell 5.1+，零外部依赖
 * （全部走 Get-CimInstance / WMI 性能计数器）。
 * **必须是纯 ASCII**：Windows PowerShell 5.1 把无 BOM 的 .ps1 按 ANSI 编码读，
 * 非 ASCII 字符在中文区域设置下会变乱码甚至语法错误（安装分片按 UTF-8 无 BOM 写入）。
 */
export const COLLECTOR_PS1 = collectorPs1Lines().join('\n')

/** 处理进程列表条数上限的默认值（与 MonitorSettings.processLimit 默认一致） */
export const DEFAULT_PROCESS_LIMIT = 8
/** 连续失败多少次后自动暂停（与 MonitorSettings.failurePauseThreshold 默认一致） */
export const DEFAULT_FAILURE_PAUSE_THRESHOLD = 3

/**
 * 随包分发的 POSIX sh 采集脚本。
 * 生成方式：`COLLECTOR_SCRIPT_LINES.join('\n')`（逐行字面量，避免模板串里 ${} 被误展开）。
 */
export const COLLECTOR_SCRIPT = collectorScriptLines().join('\n')

/** 采集模块（顺序即命令参数顺序，保持稳定以便测试与缓存友好） */
export const MONITOR_MODULES = [
  'system',
  'cpu',
  'memory',
  'network',
  'disk',
  'process',
  'gpu',
] as const

export type MonitorModule = (typeof MONITOR_MODULES)[number]

/** 卡片种类 → 采集脚本模块 */
export const MODULE_BY_CARD: Record<MonitorCardKind, MonitorModule> = {
  system: 'system',
  cpu: 'cpu',
  memory: 'memory',
  network: 'network',
  disk: 'disk',
  process: 'process',
  gpu: 'gpu',
}

/**
 * 由卡片配置推导出要执行的模块列表。
 * 关闭的卡片不产生模块 —— 这是「关卡片 = 不发命令」的性能保证点。
 * 输出按 MONITOR_MODULES 的固定顺序去重，保证命令字符串可预测。
 */
export function modulesForCards(cards: readonly MonitorCardConfig[]): MonitorModule[] {
  const wanted = new Set<MonitorModule>()
  for (const card of cards) {
    if (!card.enabled) continue
    const mod = MODULE_BY_CARD[card.kind]
    if (mod) wanted.add(mod)
  }
  return MONITOR_MODULES.filter((m) => wanted.has(m))
}

/**
 * 版本探测命令：脚本与 VERSION 都在 → 输出 VERSION；否则输出缺失哨兵。
 * 单次 exec，避免多次 SSH 往返（参考实现要查 3 次存在性）。
 */
export function versionCheckCommand(): string {
  return [
    `if [ -f "${REMOTE_SCRIPT_PATH}" ] && [ -f "${REMOTE_VERSION_PATH}" ]; then`,
    `cat "${REMOTE_VERSION_PATH}"`,
    'else',
    `printf '%s\\n' '${VERSION_MISSING_SENTINEL}'`,
    'fi',
  ].join('\n')
}

/**
 * 安装/更新命令：一次 heredoc 写完脚本与 VERSION。
 * 调用方应自行判断是否真的需要安装（版本一致时不要调用本函数）。
 */
export function installCommand(): string {
  return [
    `mkdir -p "${REMOTE_DIR}" && cat > "${REMOTE_SCRIPT_PATH}" <<'${HEREDOC_MARKER}'`,
    COLLECTOR_SCRIPT,
    HEREDOC_MARKER,
    `printf '%s' '${SCRIPT_VERSION}' > "${REMOTE_VERSION_PATH}" && printf '%s\\n' '${INSTALL_OK_SENTINEL}'`,
  ].join('\n')
}

/**
 * 采集命令。模块名来自固定枚举，不拼接用户输入。
 * 传入未知模块会被静默丢弃（防御式：远端脚本本身也只认已知模块）。
 */
export function collectCommand(
  modules: readonly string[],
  options: { processLimit?: number } = {},
): string {
  const limit = clampInt(options.processLimit ?? DEFAULT_PROCESS_LIMIT, 1, 200)
  const list = modules.filter((m): m is MonitorModule =>
    (MONITOR_MODULES as readonly string[]).includes(m),
  )
  const suffix = list.length > 0 ? ` ${list.join(' ')}` : ''
  return `T1000_PROC_LIMIT=${limit} T1000_MONITOR_DIR="${REMOTE_DIR}" sh "${REMOTE_SCRIPT_PATH}"${suffix}`
}

/** 解析版本探测输出；缺失/空 → null */
export function parseRemoteVersion(stdout: string): string | null {
  const line = stdout
    .split(/\r?\n/)
    .map((s) => s.trim())
    .find((s) => s.length > 0)
  if (!line || line === VERSION_MISSING_SENTINEL) return null
  return line
}

/**
 * 版本一致才跳过上传；读不到版本（null）一律视为需要安装。
 * current 缺省是 POSIX 的 SCRIPT_VERSION；Windows 路径必须显式传 PS_SCRIPT_VERSION。
 */
export function needsInstall(remoteVersion: string | null, current: string = SCRIPT_VERSION): boolean {
  return remoteVersion !== current
}

/** 脚本正文里 TEMPLATE VERSION= 的声明值（用于断言与 SCRIPT_VERSION 同步） */
export function scriptDeclaredVersion(): string | null {
  const m = /^VERSION=(\S+)$/m.exec(COLLECTOR_SCRIPT)
  return m?.[1] ?? null
}

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return Math.min(max, Math.max(min, Math.trunc(value)))
}

// ── Windows PowerShell 采集（平台探测 / 安装 / 版本 / 采集）─────────────────
//
// Windows OpenSSH 的默认 shell 可能是 cmd.exe，也可能是 powershell.exe，两边对
// 引号/变量展开的规则完全不同。所有 Windows 命令因此统一走
// `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand <b64>`：
// b64 是 UTF-16LE 编码的命令文本，只含 base64 字符、没有任何 shell 元字符，
// 两种默认 shell 下行为一致（-EncodedCommand 在 Windows PowerShell 5.1 即可用）。

/** 把 PowerShell 命令文本编码成一条可执行命令行（cmd.exe / PowerShell 默认 shell 均兼容） */
export function encodePsCommand(ps: string): string {
  return `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ${Buffer.from(
    ps,
    'utf16le',
  ).toString('base64')}`
}

/** 诊断/测试辅助：从 encodePsCommand 生成的命令行里还原 PowerShell 命令文本 */
export function decodePsCommand(command: string): string {
  const marker = '-EncodedCommand '
  const idx = command.indexOf(marker)
  const b64 = idx >= 0 ? command.slice(idx + marker.length).trim() : ''
  return Buffer.from(b64, 'base64').toString('utf16le')
}

function winScriptPath(): string {
  return `Join-Path $env:USERPROFILE '${WIN_DIR_NAME}\\${WIN_SCRIPT_NAME}'`
}

/**
 * 平台探测命令：Windows 上输出 DETECT_WINDOWS_SENTINEL；Linux 上 powershell.exe
 * 不存在（Linux 的 PowerShell 叫 pwsh），命令失败 → stdout 不含哨兵 → 判为 posix。
 * 每会话只探测一次（collector 缓存结果）。
 */
export function detectPlatformCommand(): string {
  return encodePsCommand(`Write-Output '${DETECT_WINDOWS_SENTINEL}'`)
}

/**
 * Windows 版本探测：collect.ps1 与 ps.version 都在、且脚本首行带 terminal-1000 标记
 * 时输出版本号；否则输出缺失哨兵（与 POSIX 共用 parseRemoteVersion/needsInstall）。
 * 首行标记是为了在「脚本被截断/损坏但版本文件还在」的残局下仍能触发重装。
 */
export function windowsVersionCheckCommand(): string {
  return encodePsCommand(
    [
      `$dir = Join-Path $env:USERPROFILE '${WIN_DIR_NAME}'`,
      `$sp = Join-Path $dir '${WIN_SCRIPT_NAME}'`,
      `$vp = Join-Path $dir '${WIN_VERSION_NAME}'`,
      `if ((Test-Path -LiteralPath $sp) -and (Test-Path -LiteralPath $vp) -and ((Get-Content -LiteralPath $sp -TotalCount 1) -like '*terminal-1000*')) {`,
      `  $v = Get-Content -LiteralPath $vp -Raw`,
      `  if ($v) { Write-Output $v.Trim() } else { Write-Output '${VERSION_MISSING_SENTINEL}' }`,
      `} else { Write-Output '${VERSION_MISSING_SENTINEL}' }`,
    ].join('; '),
  )
}

/**
 * Windows 安装/更新命令：COLLECTOR_PS1 按 WIN_INSTALL_CHUNK_CHARS 分片，逐片
 * base64(UTF-8) 传输，PowerShell 侧解码后首片 WriteAllText（截断旧文件）、
 * 后续 AppendAllText 追加落地；最后一条写 ps.version 并用 [scriptblock]::Create
 * 做一次语法校验，全部成功才输出 INSTALL_OK_SENTINEL。
 *
 * 安全性：
 * - base64 只含 [A-Za-z0-9+/=]，不会被 cmd.exe/PowerShell 二次解析；
 * - 任何一片失败 → ps.version 不会写下一次安装永远从头开始（首片截断），无半截脚本生效；
 * - 每条命令 < 8191 字符（见 WIN_INSTALL_CHUNK_CHARS 注释），不超 cmd.exe 命令行上限。
 */
export function windowsInstallCommands(): string[] {
  const chunks: string[] = []
  for (let i = 0; i < COLLECTOR_PS1.length; i += WIN_INSTALL_CHUNK_CHARS) {
    chunks.push(COLLECTOR_PS1.slice(i, i + WIN_INSTALL_CHUNK_CHARS))
  }
  const cmds = chunks.map((chunk, i) => {
    const io = i === 0 ? 'WriteAllText' : 'AppendAllText'
    const b64 = Buffer.from(chunk, 'utf8').toString('base64')
    return encodePsCommand(
      [
        `$dir = Join-Path $env:USERPROFILE '${WIN_DIR_NAME}'`,
        `New-Item -ItemType Directory -Force -Path $dir | Out-Null`,
        `$p = Join-Path $dir '${WIN_SCRIPT_NAME}'`,
        `$d = '${b64}'`,
        `[IO.File]::${io}($p, [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($d)), (New-Object System.Text.UTF8Encoding($false)))`,
      ].join('; '),
    )
  })
  cmds.push(
    encodePsCommand(
      [
        `$dir = Join-Path $env:USERPROFILE '${WIN_DIR_NAME}'`,
        `New-Item -ItemType Directory -Force -Path $dir | Out-Null`,
        `[IO.File]::WriteAllText((Join-Path $dir '${WIN_VERSION_NAME}'), '${PS_SCRIPT_VERSION}', (New-Object System.Text.UTF8Encoding($false)))`,
        `$null = [scriptblock]::Create([IO.File]::ReadAllText((Join-Path $dir '${WIN_SCRIPT_NAME}')))`,
        `Write-Output '${INSTALL_OK_SENTINEL}'`,
      ].join('; '),
    ),
  )
  return cmds
}

/**
 * Windows 采集命令：调用已安装的 collect.ps1，把 JSON 打到 stdout。
 * 脚本缺失时明确 exit 2（collector 据此走失败计数/自动暂停）；正常完成时脚本自身 exit 0。
 * 模块名来自固定枚举（未知模块静默丢弃，与 collectCommand 一致）；全部无效时用
 * 'none' 占位 —— 脚本只认已知模块名，会输出空对象而不是回退成全模块。
 */
export function windowsCollectCommand(
  modules: readonly string[],
  options: { processLimit?: number } = {},
): string {
  const limit = clampInt(options.processLimit ?? DEFAULT_PROCESS_LIMIT, 1, 200)
  const list = modules.filter((m): m is MonitorModule =>
    (MONITOR_MODULES as readonly string[]).includes(m),
  )
  const arg = list.length > 0 ? list.join(',') : 'none'
  return encodePsCommand(
    // 报错走 stdout（Write-Error 在 stderr 重定向下是 CLIXML 二进制，不可读）
    `$s = ${winScriptPath()}; if (-not (Test-Path -LiteralPath $s)) { Write-Output ('collector script missing: ' + $s); exit 2 }; & $s -Modules '${arg}' -ProcLimit ${limit}`,
  )
}

// ── 脚本正文（逐行字面量；函数声明会提升，供上方常量初始化调用）──────────
function collectorScriptLines(): string[] {
  return [
    "#!/bin/sh",
    "# terminal-1000 remote metrics collector (POSIX sh; GNU coreutils + busybox)",
    "#",
    "# usage: sh collect.sh [module ...]      modules: system cpu memory network disk process gpu",
    "# env:   T1000_MONITOR_DIR   cache dir (default $HOME/.t1000-monitor)",
    "#        T1000_PROC_LIMIT    top-N process rows (default 8)",
    "# out:   one JSON object on stdout. A failing module is skipped, never fatal.",
    "VERSION=1",
    "",
    "DIR=\"${T1000_MONITOR_DIR:-$HOME/.t1000-monitor}\"",
    "LIMIT=\"${T1000_PROC_LIMIT:-8}\"",
    "case \"$LIMIT\" in ''|*[!0-9]*) LIMIT=8 ;; esac",
    "[ \"$LIMIT\" -gt 200 ] && LIMIT=200",
    "",
    "[ \"$1\" = \"--version\" ] && { printf '%s\\n' \"$VERSION\"; exit 0; }",
    "",
    "mkdir -p \"$DIR\" 2>/dev/null",
    "",
    "FIRST=1",
    "SEP=''",
    "HAVE_AWK=0",
    "command -v awk >/dev/null 2>&1 && HAVE_AWK=1",
    "",
    "if command -v sed >/dev/null 2>&1; then",
    "  esc() { printf '%s' \"$1\" | tr -d '\\r' | tr '\\t' ' ' | tr '\\n' ' ' | sed -e 's/\\\\/\\\\\\\\/g' -e 's/\"/\\\\\"/g'; }",
    "else",
    "  esc() { printf '%s' \"$1\" | tr -d '\"\\r\\n\\t\\\\'; }",
    "fi",
    "",
    "# JSON string (with quotes) from one shell value",
    "jstr() { printf '\"%s\"' \"$(esc \"$1\")\"; }",
    "# unsigned integer, 0 on garbage",
    "num() { case \"$1\" in ''|*[!0-9]*) printf '0' ;; *) printf '%s' \"$1\" ;; esac; }",
    "# unsigned decimal, 0 on garbage",
    "fnum() { case \"$1\" in ''|*[!0-9.]*) printf '0' ;; *) printf '%s' \"$1\" ;; esac; }",
    "",
    "# append `\"key\":value` into the current object; an empty value is skipped",
    "kv() {",
    "  [ -z \"$2\" ] && return 0",
    "  if [ -z \"$SEP\" ]; then SEP=1; else printf ','; fi",
    "  printf '\"%s\":%s' \"$1\" \"$2\"",
    "}",
    "",
    "# ── system ────────────────────────────────────────────────────────────────",
    "m_system() {",
    "  host=$(hostname 2>/dev/null)",
    "  kernel=$(uname -r 2>/dev/null)",
    "  arch=$(uname -m 2>/dev/null)",
    "  tz=$(date +%Z 2>/dev/null)",
    "  if [ -z \"$tz\" ] && [ -r /etc/timezone ]; then tz=$(head -n1 /etc/timezone 2>/dev/null); fi",
    "  up=''",
    "  if [ -r /proc/uptime ]; then up=$(cut -d' ' -f1 /proc/uptime 2>/dev/null | cut -d. -f1); fi",
    "  users=''",
    "  if command -v who >/dev/null 2>&1; then users=$(who 2>/dev/null | wc -l | tr -dc '0-9'); fi",
    "  load1=''; load2=''; load3=''",
    "  if [ -r /proc/loadavg ]; then",
    "    set -- $(cut -d' ' -f1-3 /proc/loadavg 2>/dev/null)",
    "    load1=$1; load2=$2; load3=$3",
    "  fi",
    "  distro=''; release=''",
    "  if [ -r /etc/os-release ]; then",
    "    distro=$(grep '^ID=' /etc/os-release 2>/dev/null | head -n1 | cut -d= -f2- | tr -d '\"')",
    "    release=$(grep '^VERSION_ID=' /etc/os-release 2>/dev/null | head -n1 | cut -d= -f2- | tr -d '\"')",
    "  fi",
    "  if [ -z \"$distro\" ] && [ -r /etc/debian_version ]; then distro=debian; fi",
    "  if [ -z \"$distro\" ] && [ -r /etc/redhat-release ]; then distro=redhat; fi",
    "",
    "  printf '{'",
    "  SEP=''",
    "  [ -n \"$host\" ] && kv hostname \"$(jstr \"$host\")\"",
    "  [ -n \"$distro\" ] && kv distro \"$(jstr \"$distro\")\"",
    "  [ -n \"$release\" ] && kv release \"$(jstr \"$release\")\"",
    "  [ -n \"$kernel\" ] && kv kernel \"$(jstr \"$kernel\")\"",
    "  [ -n \"$arch\" ] && kv arch \"$(jstr \"$arch\")\"",
    "  [ -n \"$tz\" ] && kv timezone \"$(jstr \"$tz\")\"",
    "  [ -n \"$up\" ] && kv uptimeSeconds \"$(num \"$up\")\"",
    "  [ -n \"$users\" ] && kv users \"$(num \"$users\")\"",
    "  if [ -n \"$load1\" ] && [ -n \"$load2\" ] && [ -n \"$load3\" ]; then",
    "    kv loadAvg \"[$(fnum \"$load1\"),$(fnum \"$load2\"),$(fnum \"$load3\")]\"",
    "  fi",
    "  printf '}'",
    "}",
    "",
    "# ── cpu (per-core; delta between two /proc/stat samples) ──────────────────",
    "m_cpu() {",
    "  model=$(grep -m1 'model name' /proc/cpuinfo 2>/dev/null | cut -d: -f2- | sed -e 's/^ *//' -e 's/ *$//')",
    "  if [ -z \"$model\" ]; then",
    "    model=$(grep -m1 -i '^hardware' /proc/cpuinfo 2>/dev/null | cut -d: -f2- | sed -e 's/^ *//')",
    "  fi",
    "  logical=$(grep -c '^processor' /proc/cpuinfo 2>/dev/null | tr -dc '0-9')",
    "  if [ -z \"$logical\" ] || [ \"$logical\" -le 0 ]; then",
    "    logical=$(getconf _NPROCESSORS_ONLN 2>/dev/null | tr -dc '0-9')",
    "  fi",
    "  physical=''",
    "  if [ \"$HAVE_AWK\" = 1 ]; then",
    "    physical=$(awk '/^physical id/{p=$4} /^core id/{print p \"/\" $4}' /proc/cpuinfo 2>/dev/null | sort -u | wc -l | tr -dc '0-9')",
    "    case \"$physical\" in ''|0) physical='' ;; esac",
    "  fi",
    "  tempc=''",
    "  tmax=''",
    "  for f in /sys/class/thermal/thermal_zone*/temp; do",
    "    [ -r \"$f\" ] || continue",
    "    t=$(tr -dc '0-9' < \"$f\" 2>/dev/null)",
    "    [ -z \"$t\" ] && continue",
    "    if [ -z \"$tmax\" ] || [ \"$t\" -gt \"$tmax\" ]; then tmax=$t; fi",
    "  done",
    "  if [ -n \"$tmax\" ]; then",
    "    if [ \"$HAVE_AWK\" = 1 ]; then",
    "      tempc=$(awk -v t=\"$tmax\" 'BEGIN{printf \"%.1f\", t/1000}')",
    "    else",
    "      tempc=$((tmax / 1000))",
    "    fi",
    "  fi",
    "",
    "  nowline=$(grep '^cpu' /proc/stat 2>/dev/null)",
    "  prevline=''",
    "  prevfile=\"$DIR/.cpu.prev\"",
    "  if [ -s \"$prevfile\" ]; then prevline=$(cat \"$prevfile\" 2>/dev/null); fi",
    "  if [ -z \"$prevline\" ]; then",
    "    sleep 0.2 2>/dev/null || sleep 1",
    "    prevline=$nowline",
    "    nowline=$(grep '^cpu' /proc/stat 2>/dev/null)",
    "  fi",
    "  printf '%s\\n' \"$nowline\" > \"$prevfile\" 2>/dev/null",
    "",
    "  cores='[]'",
    "  usagetotal=''",
    "  if [ \"$HAVE_AWK\" = 1 ] && [ -n \"$prevline\" ] && [ -n \"$nowline\" ]; then",
    "    printf '%s\\n' \"$prevline\" > \"$DIR/.cpu.a\" 2>/dev/null",
    "    printf '%s\\n' \"$nowline\" > \"$DIR/.cpu.b\" 2>/dev/null",
    "    agg=$(paste -d' ' \"$DIR/.cpu.a\" \"$DIR/.cpu.b\" 2>/dev/null | awk '",
    "      function pct(t, i,   v) {",
    "        if (t <= 0) return \"0.0\"",
    "        v = (t - i) * 100 / t",
    "        if (v < 0) v = 0",
    "        if (v > 100) v = 100",
    "        return sprintf(\"%.1f\", v)",
    "      }",
    "      {",
    "        half = int((NF - 2) / 2)",
    "        if (half < 1) next",
    "        m = (half > 8) ? 8 : half",
    "        t1 = 0; i1 = 0; t2 = 0; i2 = 0",
    "        for (k = 0; k < m; k++) { v = $(2 + k); t1 += v; if (k == 3 || k == 4) i1 += v }",
    "        for (k = 0; k < m; k++) { v = $(half + 3 + k); t2 += v; if (k == 3 || k == 4) i2 += v }",
    "        if ($1 == \"cpu\") { printf(\"TOTAL %s\\n\", pct(t2 - t1, i2 - i1)) }",
    "        else { idx = $1; sub(/^cpu/, \"\", idx); printf(\"CORE %d %s\\n\", idx, pct(t2 - t1, i2 - i1)) }",
    "      }')",
    "    if [ -n \"$agg\" ]; then",
    "      usagetotal=$(printf '%s\\n' \"$agg\" | awk '/^TOTAL/{print $2; exit}')",
    "      cjson=$(printf '%s\\n' \"$agg\" | awk '/^CORE/{printf \"%s{\\\"index\\\":%d,\\\"usage\\\":%s}\", (c++ ? \",\" : \"\"), $2, $3}')",
    "      cores=\"[$cjson]\"",
    "    fi",
    "  fi",
    "",
    "  printf '{'",
    "  SEP=''",
    "  kv usage \"$(fnum \"$usagetotal\")\"",
    "  kv cores \"$cores\"",
    "  [ -n \"$model\" ] && kv model \"$(jstr \"$model\")\"",
    "  [ -n \"$logical\" ] && kv logicalCount \"$(num \"$logical\")\"",
    "  [ -n \"$physical\" ] && kv physicalCount \"$(num \"$physical\")\"",
    "  [ -n \"$tempc\" ] && kv temperatureC \"$(fnum \"$tempc\")\"",
    "  printf '}'",
    "}",
    "",
    "# ── memory ────────────────────────────────────────────────────────────────",
    "m_memory() {",
    "  [ -r /proc/meminfo ] || return 0",
    "  vals=$(awk '/^(MemTotal|MemFree|Buffers|Cached|SReclaimable|SwapTotal|SwapFree):/{n=$1; sub(/:$/,\"\",n); printf \"%s %s\\n\", n, $2}' /proc/meminfo 2>/dev/null)",
    "  totalK=''; freeK=''; buffK=''; cacheK=''; srecK=''; swapTotK=''; swapFreeK=''",
    "  while read -r k v; do",
    "    case \"$k\" in",
    "      MemTotal) totalK=$v ;;",
    "      MemFree) freeK=$v ;;",
    "      Buffers) buffK=$v ;;",
    "      Cached) cacheK=$v ;;",
    "      SReclaimable) srecK=$v ;;",
    "      SwapTotal) swapTotK=$v ;;",
    "      SwapFree) swapFreeK=$v ;;",
    "    esac",
    "  done <<EOF",
    "$vals",
    "EOF",
    "  total=$(num \"$totalK\")",
    "  [ \"$total\" -gt 0 ] || return 0",
    "  free_m=$(num \"$freeK\"); buff=$(num \"$buffK\"); cache=$(num \"$cacheK\"); srec=$(num \"$srecK\")",
    "  cached=$(( (buff + cache + srec) * 1024 ))",
    "  usedk=$(( total - free_m - buff - cache - srec ))",
    "  [ \"$usedk\" -lt 0 ] && usedk=0",
    "  swapt=$(num \"$swapTotK\"); swapf=$(num \"$swapFreeK\")",
    "  swusedk=$(( swapt - swapf ))",
    "  [ \"$swusedk\" -lt 0 ] && swusedk=0",
    "",
    "  printf '{'",
    "  SEP=''",
    "  kv totalBytes \"$(( total * 1024 ))\"",
    "  kv usedBytes \"$(( usedk * 1024 ))\"",
    "  kv freeBytes \"$(( free_m * 1024 ))\"",
    "  [ \"$cached\" -gt 0 ] && kv cachedBytes \"$cached\"",
    "  if [ \"$swapt\" -gt 0 ]; then",
    "    kv swapTotalBytes \"$(( swapt * 1024 ))\"",
    "    kv swapUsedBytes \"$(( swusedk * 1024 ))\"",
    "  fi",
    "  printf '}'",
    "}",
    "",
    "# ── network (rates from cached counters) ──────────────────────────────────",
    "m_network() {",
    "  [ -r /proc/net/dev ] || return 0",
    "  raw=$(awk '",
    "    NR > 2 {",
    "      line = $0",
    "      sub(/^[ \\t]+/, \"\", line)",
    "      i = index(line, \":\")",
    "      if (i == 0) next",
    "      name = substr(line, 1, i - 1)",
    "      rest = substr(line, i + 1)",
    "      sub(/^[ \\t]+/, \"\", rest)",
    "      split(rest, f, \" \")",
    "      if (name == \"lo\" || name == \"docker0\" || name ~ /^veth/) next",
    "      print name, f[1], f[9]",
    "    }' /proc/net/dev 2>/dev/null)",
    "  [ -z \"$raw\" ] && return 0",
    "",
    "  now_ts=$(num \"$(date +%s 2>/dev/null)\")",
    "  prev_ts=0",
    "  [ -s \"$DIR/.net.ts\" ] && prev_ts=$(num \"$(cat \"$DIR/.net.ts\" 2>/dev/null)\")",
    "  prevdata=''",
    "  [ -s \"$DIR/.net.prev\" ] && prevdata=$(cat \"$DIR/.net.prev\" 2>/dev/null)",
    "  printf '%s' \"$now_ts\" > \"$DIR/.net.ts\" 2>/dev/null",
    "  printf '%s\\n' \"$raw\" > \"$DIR/.net.prev\" 2>/dev/null",
    "  dt=$(( now_ts - prev_ts ))",
    "",
    "  ifaces=''; rxtot=0; txtot=0; rxspd=0; txspd=0",
    "  while read -r name rx tx; do",
    "    [ -z \"$name\" ] && continue",
    "    rx=$(num \"$rx\"); tx=$(num \"$tx\")",
    "    rxtot=$(( rxtot + rx )); txtot=$(( txtot + tx ))",
    "    irx=''; itx=''",
    "    if [ \"$dt\" -gt 0 ] && [ -n \"$prevdata\" ]; then",
    "      p=$(printf '%s\\n' \"$prevdata\" | grep \"^$name \" | head -n1)",
    "      if [ -n \"$p\" ]; then",
    "        set -- $p",
    "        prx=$(num \"$2\"); ptx=$(num \"$3\")",
    "        drx=$(( rx - prx )); dtx=$(( tx - ptx ))",
    "        [ \"$drx\" -lt 0 ] && drx=0",
    "        [ \"$dtx\" -lt 0 ] && dtx=0",
    "        irx=$(( drx / dt )); itx=$(( dtx / dt ))",
    "        rxspd=$(( rxspd + irx )); txspd=$(( txspd + itx ))",
    "      fi",
    "    fi",
    "    item=\"{\\\"name\\\":$(jstr \"$name\"),\\\"rxBytes\\\":$rx,\\\"txBytes\\\":$tx\"",
    "    [ -n \"$irx\" ] && item=\"$item,\\\"rxSpeed\\\":$irx,\\\"txSpeed\\\":$itx\"",
    "    item=\"$item}\"",
    "    if [ -z \"$ifaces\" ]; then ifaces=$item; else ifaces=\"$ifaces,$item\"; fi",
    "  done <<EOF",
    "$raw",
    "EOF",
    "",
    "  printf '{'",
    "  SEP=''",
    "  kv interfaces \"[$ifaces]\"",
    "  kv rxTotalBytes \"$rxtot\"",
    "  kv txTotalBytes \"$txtot\"",
    "  kv rxSpeed \"$rxspd\"",
    "  kv txSpeed \"$txspd\"",
    "  printf '}'",
    "}",
    "",
    "# base device name: sda1 -> sda, nvme0n1p2 -> nvme0n1, mmcblk0p1 -> mmcblk0",
    "devbase_awk='function b(nm){ if(nm ~ /^nvme[0-9]+n[0-9]+/){match(nm,/^nvme[0-9]+n[0-9]+/);return substr(nm,1,RLENGTH)} if(nm ~ /^mmcblk[0-9]+/){match(nm,/^mmcblk[0-9]+/);return substr(nm,1,RLENGTH)} if(nm ~ /^[a-z]+[0-9]+$/){sub(/[0-9]+$/,\"\",nm)} return nm }'",
    "devbase() {",
    "  [ \"$HAVE_AWK\" = 1 ] || { printf '%s' \"$1\"; return 0; }",
    "  printf '%s' \"$1\" | awk \"$devbase_awk\"' { print b($1) }' 2>/dev/null",
    "}",
    "",
    "# ── disk (per-partition usage + device throughput) ────────────────────────",
    "m_disk() {",
    "  spd=''",
    "  readspeed=0; writespeed=0",
    "  if [ \"$HAVE_AWK\" = 1 ] && [ -r /proc/diskstats ]; then",
    "    now_ts=$(num \"$(date +%s 2>/dev/null)\")",
    "    prev_ts=0",
    "    [ -s \"$DIR/.disk.ts\" ] && prev_ts=$(num \"$(cat \"$DIR/.disk.ts\" 2>/dev/null)\")",
    "    prevdata=''",
    "    [ -s \"$DIR/.disk.prev\" ] && prevdata=$(cat \"$DIR/.disk.prev\" 2>/dev/null)",
    "    cur=$(awk '$3 ~ /^(sd|vd|hd|xvd|nvme|mmcblk|loop)/ { print $3, $6, $10 }' /proc/diskstats 2>/dev/null)",
    "    printf '%s' \"$now_ts\" > \"$DIR/.disk.ts\" 2>/dev/null",
    "    printf '%s\\n' \"$cur\" > \"$DIR/.disk.prev\" 2>/dev/null",
    "    dt=$(( now_ts - prev_ts ))",
    "    if [ \"$dt\" -gt 0 ] && [ -n \"$prevdata\" ] && [ -n \"$cur\" ]; then",
    "      printf '%s\\n' \"$prevdata\" > \"$DIR/.disk.p\" 2>/dev/null",
    "      printf '%s\\n' \"$cur\" > \"$DIR/.disk.c\" 2>/dev/null",
    "      spd=$(awk -v dt=\"$dt\" \"$devbase_awk\"'",
    "        NR == FNR { bb = b($1); if ($1 == bb) { pr[bb] = $2; pw[bb] = $3 } next }",
    "        { bb = b($1); if ($1 == bb) { dr = $2 - pr[bb]; dw = $3 - pw[bb]; if (dr < 0) dr = 0; if (dw < 0) dw = 0; printf \"%s %d %d\\n\", bb, dr * 512 / dt, dw * 512 / dt } }",
    "      ' \"$DIR/.disk.p\" \"$DIR/.disk.c\" 2>/dev/null)",
    "      if [ -n \"$spd\" ]; then",
    "        readspeed=$(printf '%s\\n' \"$spd\" | awk '{ s += $2 } END { printf \"%d\", s + 0 }')",
    "        writespeed=$(printf '%s\\n' \"$spd\" | awk '{ s += $3 } END { printf \"%d\", s + 0 }')",
    "      fi",
    "    fi",
    "  fi",
    "",
    "  parts=''",
    "  dfout=$(df -kP 2>/dev/null | tail -n +2)",
    "  while read -r dev kb used avail cap mount; do",
    "    [ -z \"$mount\" ] && continue",
    "    kb=$(num \"$kb\"); used=$(num \"$used\"); avail=$(num \"$avail\")",
    "    [ \"$kb\" -gt 0 ] || continue",
    "    typ=''",
    "    [ -r /proc/mounts ] && typ=$(awk -v m=\"$mount\" '$2 == m { print $3; exit }' /proc/mounts 2>/dev/null)",
    "    case \"$typ\" in tmpfs|devtmpfs|squashfs|efivarfs) continue ;; esac",
    "    pct=$(num \"$(printf '%s' \"$cap\" | tr -dc '0-9')\")",
    "    [ \"$pct\" -gt 0 ] || pct=$(( used * 100 / kb ))",
    "    [ \"$pct\" -gt 100 ] && pct=100",
    "    rs=''; ws=''",
    "    if [ -n \"$spd\" ]; then",
    "      base=$(devbase \"$(basename \"$dev\")\")",
    "      if [ -n \"$base\" ]; then",
    "        row=$(printf '%s\\n' \"$spd\" | grep \"^$base \" | head -n1)",
    "        if [ -n \"$row\" ]; then set -- $row; rs=$(num \"$2\"); ws=$(num \"$3\"); fi",
    "      fi",
    "    fi",
    "    item=\"{\\\"mount\\\":$(jstr \"$mount\"),\\\"device\\\":$(jstr \"$dev\"),\\\"fsType\\\":$(jstr \"$typ\"),\\\"totalBytes\\\":$(( kb * 1024 )),\\\"usedBytes\\\":$(( used * 1024 )),\\\"availableBytes\\\":$(( avail * 1024 )),\\\"usedPercent\\\":$pct\"",
    "    [ -n \"$rs\" ] && item=\"$item,\\\"readSpeed\\\":$rs,\\\"writeSpeed\\\":$ws\"",
    "    item=\"$item}\"",
    "    if [ -z \"$parts\" ]; then parts=$item; else parts=\"$parts,$item\"; fi",
    "  done <<EOF",
    "$dfout",
    "EOF",
    "",
    "  printf '{'",
    "  SEP=''",
    "  kv partitions \"[$parts]\"",
    "  kv readSpeed \"$readspeed\"",
    "  kv writeSpeed \"$writespeed\"",
    "  printf '}'",
    "}",
    "",
    "# ── process (GNU ps / busybox ps / procfs backends) ───────────────────────",
    "awk_esc='function esc(s){ gsub(/\\\\/,\"\\\\\\\\\",s); gsub(/\"/,\"\\\\\\\"\",s); gsub(/\\r/,\"\",s); return s }",
    "function kb(v,   n, u) {",
    "  if (v == \"\") return 0",
    "  n = v + 0",
    "  u = substr(v, length(v), 1)",
    "  if (u == \"m\" || u == \"M\") return n * 1024",
    "  if (u == \"g\" || u == \"G\") return n * 1024 * 1024",
    "  if (u == \"t\" || u == \"T\") return n * 1024 * 1024 * 1024",
    "  return n",
    "}'",
    "",
    "# GNU ps / procps: pcpu is reported directly (may exceed 100 on multi-core)",
    "ps_gnu() {",
    "  out=$(ps -eww -o pid=,stat=,pcpu=,rss=,user=,args= 2>/dev/null)",
    "  [ -z \"$out\" ] && return 0",
    "  set -- $(printf '%s\\n' \"$out\" | head -n1)",
    "  case \"${1:-}\" in ''|*[!0-9]*) return 0 ;; esac",
    "  [ $# -ge 6 ] || return 0",
    "  printf '%s\\n' \"$out\" | awk -v mt=\"$memtotal\" \"$awk_esc\"'",
    "    /^[ \\t]*[0-9]+[ \\t]/ {",
    "      pid = $1; state = $2; cpu = $3 + 0; rss = kb($4); user = $5",
    "      cmd = \"\"; for (i = 6; i <= NF; i++) cmd = cmd (i > 6 ? \" \" : \"\") $i",
    "      if (length(cmd) > 160) cmd = substr(cmd, 1, 160)",
    "      mem = (mt > 0) ? rss * 100 / mt : 0",
    "      printf \"%.1f\\t%d\\t%.1f\\t%s\\t%s\\t%s\\n\", cpu, pid, mem, esc(user), esc(state), esc(cmd)",
    "    }' 2>/dev/null",
    "}",
    "",
    "# busybox ps with a `time` column (CPU% from cumulative CPU time deltas)",
    "ps_time_awk=\"$awk_esc\"'",
    "  function secs(t,   n, a, d) {",
    "    if (t == \"\") return 0",
    "    r = 0",
    "    if (index(t, \"-\") > 0) { n = split(t, d, \"-\"); r = d[1] * 86400; t = d[2] }",
    "    n = split(t, a, \":\")",
    "    if (n == 3) return r + a[1] * 3600 + a[2] * 60 + a[3]",
    "    if (n == 2) return r + a[1] * 60 + a[2]",
    "    return r + t",
    "  }",
    "  BEGIN { while ((getline line < pf) > 0) { split(line, p, \" \"); prev[p[1]] = secs(p[2]) } close(pf) }",
    "  /^[ \\t]*[0-9]+[ \\t]/ {",
    "    pid = $1; state = $2; rss = kb($3); t = $4; user = $5",
    "    cmd = \"\"; for (i = 6; i <= NF; i++) cmd = cmd (i > 6 ? \" \" : \"\") $i",
    "    if (length(cmd) > 160) cmd = substr(cmd, 1, 160)",
    "    cur = secs(t); cpu = 0",
    "    if ((pid in prev) && dt > 0) { cpu = (cur - prev[pid]) * 100 / dt; if (cpu < 0) cpu = 0 }",
    "    mem = (mt > 0) ? rss * 100 / mt : 0",
    "    printf \"%.1f\\t%d\\t%.1f\\t%s\\t%s\\t%s\\n\", cpu, pid, mem, esc(user), esc(state), esc(cmd)",
    "  }'",
    "",
    "ps_bb_time() {",
    "  out=$(ps -o pid=,stat=,rss=,time=,user=,args= 2>/dev/null)",
    "  [ -z \"$out\" ] && return 0",
    "  set -- $(printf '%s\\n' \"$out\" | head -n1)",
    "  case \"${1:-}\" in ''|*[!0-9]*) return 0 ;; esac",
    "  [ $# -ge 5 ] || return 0",
    "  now_ts=$(num \"$(date +%s 2>/dev/null)\")",
    "  prev_ts=0",
    "  [ -s \"$DIR/.procb.ts\" ] && prev_ts=$(num \"$(cat \"$DIR/.procb.ts\" 2>/dev/null)\")",
    "  dt=$(( now_ts - prev_ts ))",
    "  printf '%s' \"$now_ts\" > \"$DIR/.procb.ts\" 2>/dev/null",
    "  oldf=\"$DIR/.procb.old\"",
    "  rm -f \"$oldf\" 2>/dev/null",
    "  [ -s \"$DIR/.procb.prev\" ] && mv \"$DIR/.procb.prev\" \"$oldf\" 2>/dev/null",
    "  printf '%s\\n' \"$out\" | awk '{ print $1, $4 }' > \"$DIR/.procb.prev\" 2>/dev/null",
    "  printf '%s\\n' \"$out\" | awk -v mt=\"$memtotal\" -v dt=\"$dt\" -v pf=\"$oldf\" \"$ps_time_awk\" 2>/dev/null",
    "}",
    "",
    "# busybox ps without CPU time (busybox >= 1.3x dropped `time` from -o):",
    "# pid/stat/rss/user/args still work, CPU is reported as 0 and the list is",
    "# ordered by memory instead (see the multi-key sort in m_process).",
    "ps_bb_basic() {",
    "  out=$(ps -o pid=,stat=,rss=,user=,args= 2>/dev/null)",
    "  if [ -z \"$out\" ]; then",
    "    out=$(ps -o pid,stat,rss,user,args 2>/dev/null | tail -n +2)",
    "  fi",
    "  [ -z \"$out\" ] && return 0",
    "  set -- $(printf '%s\\n' \"$out\" | head -n1)",
    "  case \"${1:-}\" in ''|*[!0-9]*) return 0 ;; esac",
    "  [ $# -ge 5 ] || return 0",
    "  printf '%s\\n' \"$out\" | awk -v mt=\"$memtotal\" \"$awk_esc\"'",
    "    /^[ \\t]*[0-9]+[ \\t]/ {",
    "      pid = $1; state = $2; rss = kb($3); user = $4",
    "      cmd = \"\"; for (i = 5; i <= NF; i++) cmd = cmd (i > 5 ? \" \" : \"\") $i",
    "      if (length(cmd) > 160) cmd = substr(cmd, 1, 160)",
    "      mem = (mt > 0) ? rss * 100 / mt : 0",
    "      printf \"0.0\\t%d\\t%.1f\\t%s\\t%s\\t%s\\n\", pid, mem, esc(user), esc(state), esc(cmd)",
    "    }' 2>/dev/null",
    "}",
    "",
    "# last resort: walk /proc/[0-9]*/stat directly (needs no ps at all)",
    "ps_procfs() {",
    "  clk=$(num \"$(getconf CLK_TCK 2>/dev/null)\"); [ \"$clk\" -gt 0 ] || clk=100",
    "  pg=$(num \"$(getconf PAGESIZE 2>/dev/null)\"); [ \"$pg\" -gt 0 ] || pg=4096",
    "  now_ts=$(num \"$(date +%s 2>/dev/null)\")",
    "  prev_ts=0",
    "  [ -s \"$DIR/.procf.ts\" ] && prev_ts=$(num \"$(cat \"$DIR/.procf.ts\" 2>/dev/null)\")",
    "  dt=$(( now_ts - prev_ts ))",
    "  printf '%s' \"$now_ts\" > \"$DIR/.procf.ts\" 2>/dev/null",
    "  awk -v mt=\"$memtotal\" -v clk=\"$clk\" -v pg=\"$pg\" -v dt=\"$dt\" -v pf=\"$DIR/.procf.prev\" \"$awk_esc\"'",
    "    BEGIN { while ((getline line < pf) > 0) { split(line, p, \" \"); prev[p[1]] = p[2] + 0 } close(pf) }",
    "    {",
    "      raw = $0",
    "      pid = $1",
    "      body = raw",
    "      sub(/^[0-9]+ \\([^)]*\\) /, \"\", body)",
    "      split(body, f, \" \")",
    "      state = f[1]; ut = f[12]; st = f[13]; rss = f[22]",
    "      if (pid == \"\" || state == \"\" || ut == \"\") next",
    "      ticks = ut + st",
    "      cpu = 0",
    "      if (dt > 0 && (pid in prev)) { cpu = (ticks - prev[pid]) * 100 / dt / clk; if (cpu < 0) cpu = 0 }",
    "      mem = (mt > 0) ? (rss + 0) * pg / 1024 * 100 / mt : 0",
    "      comm = raw",
    "      sub(/^[0-9]+ \\(/, \"\", comm)",
    "      sub(/\\) .*$/, \"\", comm)",
    "      printf \"%.1f\\t%d\\t%.1f\\t\\t%s\\t%s\\n\", cpu, pid, mem, esc(state), esc(comm)",
    "      print pid, ticks > pf",
    "    }' /proc/[0-9]*/stat 2>/dev/null",
    "}",
    "",
    "m_process() {",
    "  memtotal=$(num \"$(awk '/^MemTotal:/{ print $2; exit }' /proc/meminfo 2>/dev/null)\")",
    "  cached=$(cat \"$DIR/.proc.backend\" 2>/dev/null)",
    "  rows=''",
    "  case \"$cached\" in",
    "    gnu) rows=$(ps_gnu) ;;",
    "    bbtime) rows=$(ps_bb_time) ;;",
    "    procfs) rows=$(ps_procfs) ;;",
    "    bbbasic) rows=$(ps_bb_basic) ;;",
    "  esac",
    "  if [ -z \"$rows\" ]; then",
    "    be=''",
    "    rows=$(ps_gnu); [ -n \"$rows\" ] && be=gnu",
    "    if [ -z \"$rows\" ]; then rows=$(ps_bb_time); [ -n \"$rows\" ] && be=bbtime; fi",
    "    if [ -z \"$rows\" ]; then rows=$(ps_procfs); [ -n \"$rows\" ] && be=procfs; fi",
    "    if [ -z \"$rows\" ]; then rows=$(ps_bb_basic); [ -n \"$rows\" ] && be=bbbasic; fi",
    "    [ -n \"$be\" ] && printf '%s' \"$be\" > \"$DIR/.proc.backend\" 2>/dev/null",
    "  fi",
    "  [ -z \"$rows\" ] && return 0",
    "",
    "  sorted=$(printf '%s\\n' \"$rows\" | sort -t'\t' -k1,1nr -k3,3nr 2>/dev/null)",
    "  [ -z \"$sorted\" ] && sorted=$(printf '%s\\n' \"$rows\" | sort -t'\t' -k1,1 -nr 2>/dev/null)",
    "  [ -z \"$sorted\" ] && sorted=$rows",
    "  json=$(printf '%s\\n' \"$sorted\" | head -n \"$LIMIT\" | awk -F'\\t' \"$awk_esc\"'",
    "    {",
    "      printf \"%s{\\\"pid\\\":%d,\\\"command\\\":\\\"%s\\\",\\\"cpu\\\":%.1f,\\\"memory\\\":%.1f\", (NR > 1 ? \",\" : \"\"), $2, esc($6), $1, $3",
    "      if ($4 != \"\") printf \",\\\"user\\\":\\\"%s\\\"\", esc($4)",
    "      if ($5 != \"\") printf \",\\\"state\\\":\\\"%s\\\"\", esc($5)",
    "      printf \"}\"",
    "    }' 2>/dev/null)",
    "  [ -z \"$json\" ] && return 0",
    "  printf '[%s]' \"$json\"",
    "}",
    "",
    "# ── gpu (nvidia-smi; absent => module absent) ─────────────────────────────",
    "m_gpu() {",
    "  command -v nvidia-smi >/dev/null 2>&1 || return 0",
    "  csv=$(nvidia-smi --query-gpu=index,name,utilization.gpu,memory.total,memory.used,temperature.gpu --format=csv,noheader,nounits 2>/dev/null)",
    "  [ -z \"$csv\" ] && return 0",
    "  json=$(printf '%s\\n' \"$csv\" | awk -F', *' \"$awk_esc\"'",
    "    NF >= 4 {",
    "      printf \"%s{\\\"index\\\":%d,\\\"name\\\":\\\"%s\\\"\", (NR > 1 ? \",\" : \"\"), $1, esc($2)",
    "      if ($3 != \"\" && $3 != \"[N/A]\") printf \",\\\"utilization\\\":%.1f\", $3",
    "      if ($4 != \"\" && $4 != \"[N/A]\") printf \",\\\"memoryTotalBytes\\\":%d\", $4 * 1048576",
    "      if ($5 != \"\" && $5 != \"[N/A]\") printf \",\\\"memoryUsedBytes\\\":%d\", $5 * 1048576",
    "      if ($6 != \"\" && $6 != \"[N/A]\") printf \",\\\"temperatureC\\\":%.1f\", $6",
    "      printf \"}\"",
    "    }' 2>/dev/null)",
    "  [ -z \"$json\" ] && return 0",
    "  printf '[%s]' \"$json\"",
    "}",
    "",
    "# ── dispatch ──────────────────────────────────────────────────────────────",
    "emit() {",
    "  [ -z \"$2\" ] && return 0",
    "  if [ \"$FIRST\" = 1 ]; then FIRST=0; else printf ','; fi",
    "  printf '\"%s\":%s' \"$1\" \"$2\"",
    "}",
    "",
    "printf '{'",
    "for m in \"$@\"; do",
    "  v=''",
    "  case \"$m\" in",
    "    system) v=$(m_system) ;;",
    "    cpu) v=$(m_cpu) ;;",
    "    memory) v=$(m_memory) ;;",
    "    network) v=$(m_network) ;;",
    "    disk) v=$(m_disk) ;;",
    "    process) v=$(m_process) ;;",
    "    gpu) v=$(m_gpu) ;;",
    "  esac",
    "  emit \"$m\" \"$v\"",
    "done",
    "printf '}\\n'",
  ]
}

// 逐行字面量（与 POSIX 脚本同一套路）。行内必须保持纯 ASCII；
// TS 里的反斜杠转义只出现在这些行：注释路径 \\、正则 \\d、注册表路径 \\\\。
function collectorPs1Lines(): string[] {
  return [
    "# terminal-1000 remote metrics collector (Windows PowerShell 5.1+)",
    "# Installed at %USERPROFILE%\\.t1000-monitor\\collect.ps1; version tracked in ps.version.",
    "# usage:  powershell -NoProfile -ExecutionPolicy Bypass -File collect.ps1 [-Modules a,b] [-ProcLimit N]",
    "# env:    T1000_MODULES / T1000_PROC_LIMIT are honored when the matching parameter is omitted.",
    "# out:    exactly one JSON object on stdout; per-module failures become warnings, never fatal.",
    "# NOTE:   keep this file pure ASCII - Windows PowerShell 5.1 reads BOM-less .ps1 as ANSI.",
    "",
    "param(",
    "    [string]$Modules = '',",
    "    [int]$ProcLimit = 0",
    ")",
    "",
    "$ErrorActionPreference = 'SilentlyContinue'",
    "$ProgressPreference = 'SilentlyContinue'",
    "try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false) } catch { }",
    "",
    "$warnings = New-Object System.Collections.Generic.List[string]",
    "",
    "# -- module set & process limit ------------------------------------------------",
    "$allModules = @('system','cpu','memory','network','disk','process','gpu')",
    "$modStr = $Modules",
    "if ([string]::IsNullOrWhiteSpace($modStr)) { $modStr = $env:T1000_MODULES }",
    "if ([string]::IsNullOrWhiteSpace($modStr)) { $modStr = ($allModules -join ',') }",
    "$want = @{}",
    "foreach ($m in $modStr.Replace(';', ',').Replace(' ', ',').Split(',')) {",
    "    $mm = $m.Trim().ToLowerInvariant()",
    "    if ($allModules -contains $mm) { $want[$mm] = $true }",
    "}",
    "",
    "$limit = 8",
    "if ($ProcLimit -gt 0) { $limit = $ProcLimit }",
    "elseif ($env:T1000_PROC_LIMIT -match '^\\d+$') { $limit = [int]$env:T1000_PROC_LIMIT }",
    "if ($limit -lt 1) { $limit = 1 }",
    "if ($limit -gt 200) { $limit = 200 }",
    "",
    "function Add-Warn([string]$msg) { $warnings.Add($msg) }",
    // 注意：[ordered] 只能标注哈希字面量，作为参数类型是 PS 5.1 的解析错误
    "function To-Obj($h) { New-Object psobject -Property $h }",
    "",
    "$out = [ordered]@{}",
    "",
    "# -- system --------------------------------------------------------------------",
    "if ($want.ContainsKey('system')) {",
    "    try {",
    "        $os = Get-CimInstance Win32_OperatingSystem",
    "        if ($os) {",
    "            $cs = Get-CimInstance Win32_ComputerSystem",
    "            $s = [ordered]@{}",
    "            $h = $env:COMPUTERNAME",
    "            if (-not $h) { $h = $cs.Name }",
    "            if ($h) { $s.hostname = $h }",
    "            if ($os.Caption) { $s.distro = [string]$os.Caption }",
    "            $rel = ''",
    "            try {",
    "                $cv = Get-ItemProperty \"HKLM:\\\\SOFTWARE\\\\Microsoft\\\\Windows NT\\\\CurrentVersion\"",
    "                $rel = $cv.DisplayVersion",
    "                if (-not $rel) { $rel = $cv.ReleaseId }",
    "            } catch { }",
    "            if (-not $rel) { $rel = $os.Version }",
    "            if ($rel) { $s.release = [string]$rel }",
    "            if ($os.Version) { $s.kernel = [string]$os.Version }",
    "            $arch = [string]$os.OSArchitecture",
    "            if ($arch -like '*64*') { $arch = 'x86_64' } elseif ($arch -like '*32*') { $arch = 'x86' }",
    "            if ($arch) { $s.arch = $arch }",
    "            try { $s.timezone = [TimeZoneInfo]::Local.Id } catch { }",
    "            try {",
    "                $up = [int]((Get-Date) - $os.LastBootUpTime).TotalSeconds",
    "                if ($up -lt 0) { $up = 0 }",
    "                $s.uptimeSeconds = $up",
    "            } catch { }",
    "            try {",
    "                $ids = @(Get-CimInstance -Query \"SELECT LogonId FROM Win32_LogonSession WHERE LogonType = 2 OR LogonType = 10\" | Select-Object -ExpandProperty LogonId -Unique)",
    "                if ($ids.Count -gt 0) { $s.users = $ids.Count }",
    "            } catch { }",
    "            $out.system = To-Obj $s",
    "        }",
    "    } catch { Add-Warn ('system module failed: ' + $_.Exception.Message) }",
    "}",
    "",
    "# -- cpu -----------------------------------------------------------------------",
    "if ($want.ContainsKey('cpu')) {",
    "    try {",
    "        $cpus = @(Get-CimInstance Win32_Processor)",
    "        $perf = @(Get-CimInstance Win32_PerfFormattedData_PerfOS_Processor)",
    "        if ($cpus.Count -gt 0 -or $perf.Count -gt 0) {",
    "            $c = [ordered]@{}",
    "            $c.usage = [double]0",
    "            $cores = New-Object System.Collections.Generic.List[object]",
    "            foreach ($p in $perf) {",
    "                if ($p.Name -eq '_Total') {",
    "                    $c.usage = [double]$p.PercentProcessorTime",
    "                    continue",
    "                }",
    "                $idx = $cores.Count",
    "                $parsed = 0",
    "                if ([int]::TryParse([string]$p.Name, [ref]$parsed)) { $idx = $parsed }",
    "                $cores.Add((To-Obj ([ordered]@{ index = $idx; usage = [double]$p.PercentProcessorTime })))",
    "            }",
    "            $coresArr = @($cores.ToArray() | Sort-Object -Property index)",
    "            if ($coresArr.Count -gt 0) { $c.cores = $coresArr }",
    "            elseif ($cpus.Count -gt 0 -and [double]$cpus[0].LoadPercentage -gt 0) {",
    "                $c.usage = [double]$cpus[0].LoadPercentage",
    "            }",
    "            if ($cpus.Count -gt 0) {",
    "                foreach ($cp in $cpus) {",
    "                    if ($cp.Name) { $c.model = ([string]$cp.Name).Trim(); break }",
    "                }",
    "                $logical = ($cpus | Measure-Object -Property NumberOfLogicalProcessors -Sum).Sum",
    "                $physical = ($cpus | Measure-Object -Property NumberOfCores -Sum).Sum",
    "                if ($logical -gt 0) { $c.logicalCount = [int]$logical }",
    "                if ($physical -gt 0) { $c.physicalCount = [int]$physical }",
    "            }",
    "            $out.cpu = To-Obj $c",
    "        }",
    "    } catch { Add-Warn ('cpu module failed: ' + $_.Exception.Message) }",
    "}",
    "",
    "# -- memory (bytes; page file as swap) ------------------------------------------",
    "if ($want.ContainsKey('memory')) {",
    "    try {",
    "        $osm = Get-CimInstance Win32_OperatingSystem",
    "        if ($osm -and [double]$osm.TotalVisibleMemorySize -gt 0) {",
    "            $totalKb = [double]$osm.TotalVisibleMemorySize",
    "            $freeKb = [double]$osm.FreePhysicalMemory",
    "            $usedKb = $totalKb - $freeKb",
    "            if ($usedKb -lt 0) { $usedKb = 0 }",
    "            $mm = [ordered]@{}",
    "            $mm.totalBytes = [long]($totalKb * 1024)",
    "            $mm.usedBytes = [long]($usedKb * 1024)",
    "            $mm.freeBytes = [long]($freeKb * 1024)",
    "            try {",
    "                $pf = @(Get-CimInstance Win32_PageFileUsage)",
    "                $swapTot = ($pf | Measure-Object -Property AllocatedBaseSize -Sum).Sum",
    "                $swapUsed = ($pf | Measure-Object -Property CurrentUsage -Sum).Sum",
    "                if ($swapTot -gt 0) {",
    "                    $mm.swapTotalBytes = [long]($swapTot * 1024 * 1024)",
    "                    $su = [long]($swapUsed * 1024 * 1024)",
    "                    if ($su -lt 0) { $su = 0 }",
    "                    $mm.swapUsedBytes = [Math]::Min($su, $mm.swapTotalBytes)",
    "                }",
    "            } catch { }",
    "            $out.memory = To-Obj $mm",
    "        }",
    "    } catch { Add-Warn ('memory module failed: ' + $_.Exception.Message) }",
    "}",
    "",
    "# -- network (cumulative bytes + rates from Tcpip perf classes, exact name join) -",
    "if ($want.ContainsKey('network')) {",
    "    try {",
    "        $exclude = 'Loopback|Teredo|ISATAP'",
    "        # raw BULK_COUNT counters = cumulative bytes since boot; formatted = rates.",
    "        # Get-NetAdapterStatistics / MSFT_NetAdapterStatisticsSettingData is missing on",
    "        # some systems (observed on Win11 over SSH), so it is deliberately not used.",
    "        $raw = @{}",
    "        try {",
    "            foreach ($rn in @(Get-CimInstance Win32_PerfRawData_Tcpip_NetworkInterface)) {",
    "                if ($rn.Name -and $rn.Name -notmatch $exclude) { $raw[[string]$rn.Name] = $rn }",
    "            }",
    "        } catch { }",
    "        $fmt = @{}",
    "        foreach ($np in @(Get-CimInstance Win32_PerfFormattedData_Tcpip_NetworkInterface)) {",
    "            if ($np.Name -and $np.Name -notmatch $exclude) { $fmt[[string]$np.Name] = $np }",
    "        }",
    "        $names = @()",
    "        foreach ($k in $fmt.Keys) { $names += $k }",
    "        foreach ($k in $raw.Keys) { if (-not $fmt.ContainsKey($k)) { $names += $k } }",
    "        $ifaces = New-Object System.Collections.Generic.List[object]",
    "        $rxTot = [long]0; $txTot = [long]0; $rxSpd = [double]0; $txSpd = [double]0",
    "        foreach ($name in $names) {",
    "            $rn = $raw[$name]",
    "            $np = $fmt[$name]",
    "            $rxB = [long]0; $txB = [long]0",
    "            if ($rn) {",
    "                $rxB = [long]$rn.BytesReceivedPersec",
    "                $txB = [long]$rn.BytesSentPersec",
    "            }",
    "            $rxP = [double]0; $txP = [double]0",
    "            if ($np) {",
    "                $rxP = [double]$np.BytesReceivedPersec",
    "                $txP = [double]$np.BytesSentPersec",
    "            }",
    "            $ifaces.Add((To-Obj ([ordered]@{ name = $name; rxBytes = $rxB; txBytes = $txB; rxSpeed = $rxP; txSpeed = $txP })))",
    "            $rxTot += $rxB; $txTot += $txB; $rxSpd += $rxP; $txSpd += $txP",
    "        }",
    "        if ($ifaces.Count -gt 0) {",
    "            $out.network = To-Obj ([ordered]@{ interfaces = @($ifaces.ToArray()); rxTotalBytes = $rxTot; txTotalBytes = $txTot; rxSpeed = $rxSpd; txSpeed = $txSpd })",
    "        }",
    "    } catch { Add-Warn ('network module failed: ' + $_.Exception.Message) }",
    "}",
    "# -- disk (DriveType=3 partitions + physical disk _Total throughput) -------------",
    "if ($want.ContainsKey('disk')) {",
    "    try {",
    "        $lds = @(Get-CimInstance Win32_LogicalDisk -Filter 'DriveType = 3')",
    "        if ($lds.Count -gt 0) {",
    "            $rd = [double]0; $wr = [double]0",
    "            try {",
    "                $pd = @(Get-CimInstance Win32_PerfFormattedData_PerfDisk_PhysicalDisk | Where-Object { $_.Name -eq '_Total' } | Select-Object -First 1)",
    "                if ($pd.Count -gt 0) {",
    "                    $rd = [double]$pd[0].DiskReadBytesPersec",
    "                    $wr = [double]$pd[0].DiskWriteBytesPersec",
    "                }",
    "            } catch { }",
    "            $parts = New-Object System.Collections.Generic.List[object]",
    "            foreach ($d in $lds) {",
    "                $tot = [double]$d.Size",
    "                if ($tot -le 0) { continue }",
    "                $free = [double]$d.FreeSpace",
    "                $used = $tot - $free",
    "                if ($used -lt 0) { $used = 0 }",
    "                $pct = [Math]::Round($used * 100 / $tot, 1)",
    "                $parts.Add((To-Obj ([ordered]@{ mount = [string]$d.DeviceID; device = [string]$d.DeviceID; fsType = [string]$d.FileSystem; totalBytes = [long]$tot; usedBytes = [long]$used; availableBytes = [long]$free; usedPercent = $pct })))",
    "            }",
    "            if ($parts.Count -gt 0) {",
    "                $out.disk = To-Obj ([ordered]@{ partitions = @($parts.ToArray()); readSpeed = $rd; writeSpeed = $wr })",
    "            }",
    "        }",
    "    } catch { Add-Warn ('disk module failed: ' + $_.Exception.Message) }",
    "}",
    "",
    "# -- process (top N by CPU; command line from Win32_Process) ---------------------",
    "if ($want.ContainsKey('process')) {",
    "    try {",
    "        $memTot = [double]0",
    "        try {",
    "            $osmem = Get-CimInstance Win32_OperatingSystem",
    "            if ($osmem) { $memTot = [double]$osmem.TotalVisibleMemorySize * 1024 }",
    "        } catch { }",
    "        $ppers = @(Get-CimInstance Win32_PerfFormattedData_PerfProc_Process | Where-Object { $_.Name -ne '_Total' -and $_.Name -ne 'Idle' -and $_.IDProcess -gt 0 })",
    "        if ($ppers.Count -gt 0) {",
    "            $top = @($ppers | Sort-Object -Property PercentProcessorTime -Descending | Select-Object -First $limit)",
    "            $cmdMap = @{}",
    "            try {",
    "                $pids = @($top | ForEach-Object { [int]$_.IDProcess } | Select-Object -Unique)",
    "                $filter = ($pids | ForEach-Object { \"ProcessId = $_\" }) -join ' OR '",
    "                if ($filter) {",
    "                    foreach ($wp in @(Get-CimInstance Win32_Process -Filter $filter)) { $cmdMap[[int]$wp.ProcessId] = $wp }",
    "                }",
    "            } catch { }",
    "            $plist = New-Object System.Collections.Generic.List[object]",
    "            foreach ($pp in $top) {",
    "                $procId = [int]$pp.IDProcess",
    "                $wsb = [double]0",
    "                if ($null -ne $pp.WorkingSetPrivate) { $wsb = [double]$pp.WorkingSetPrivate }",
    "                elseif ($null -ne $pp.WorkingSet) { $wsb = [double]$pp.WorkingSet }",
    "                $memPct = [double]0",
    "                if ($memTot -gt 0 -and $wsb -gt 0) {",
    "                    $memPct = [Math]::Round($wsb * 100 / $memTot, 1)",
    "                    if ($memPct -gt 100) { $memPct = 100 }",
    "                }",
    "                $cmd = ''",
    "                $wp2 = $cmdMap[$procId]",
    "                if ($wp2 -and $wp2.CommandLine) { $cmd = [string]$wp2.CommandLine }",
    "                elseif ($pp.Name) { $cmd = [string]$pp.Name }",
    "                if ($cmd.Length -gt 160) { $cmd = $cmd.Substring(0, 160) }",
    "                $plist.Add((To-Obj ([ordered]@{ pid = $procId; cpu = [double]$pp.PercentProcessorTime; memory = $memPct; command = $cmd })))",
    "            }",
    "            if ($plist.Count -gt 0) { $out.process = @($plist.ToArray()) }",
    "        }",
    "    } catch { Add-Warn ('process module failed: ' + $_.Exception.Message) }",
    "}",
    "",
    "# -- gpu (Win32_VideoController; absent => module omitted) -----------------------",
    "if ($want.ContainsKey('gpu')) {",
    "    try {",
    "        $vs = @(Get-CimInstance Win32_VideoController)",
    "        if ($vs.Count -gt 0) {",
    "            $gpus = New-Object System.Collections.Generic.List[object]",
    "            $gi = 0",
    "            foreach ($g in $vs) {",
    "                $gname = [string]$g.Name",
    "                if (-not $gname) { $gname = 'GPU ' + $gi }",
    "                $gitem = [ordered]@{ index = $gi; name = $gname }",
    "                if ($g.AdapterRAM -and [double]$g.AdapterRAM -gt 0) { $gitem.memoryTotalBytes = [long]$g.AdapterRAM }",
    "                $gpus.Add((To-Obj $gitem))",
    "                $gi++",
    "            }",
    "            if ($gpus.Count -gt 0) { $out.gpu = @($gpus.ToArray()) }",
    "        }",
    "    } catch { Add-Warn ('gpu module failed: ' + $_.Exception.Message) }",
    "}",
    "",
    "# -- output (one JSON object; PS 5.1 serializes empty arrays as \"\" so none are emitted) --",
    "if ($warnings.Count -gt 0) { $out.warnings = @($warnings.ToArray()) }",
    "",
    "$obj = To-Obj $out",
    "try {",
    "    $json = ConvertTo-Json -InputObject $obj -Compress -Depth 6",
    "} catch {",
    "    $json = '{}'",
    "}",
    "Write-Output $json",
    "exit 0",
  ]
}
