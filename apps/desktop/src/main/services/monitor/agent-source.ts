// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

/**
 * 远端监控代理的路径与版本约定（代理实现见 `apps/desktop/agent/main.go`，Go 单文件静态二进制）。
 *
 * 远端安装为 `~/.t1000-monitor/t1000-agent`，经 SSH direct-tcpip 访问其回环监听端口，
 * 请求带随机 token，状态文件 `agent-state.json` 权限 0600，空闲 15 分钟自动退出并清理状态文件。
 * 服务器无法提供对应架构的二进制或启动失败时，采集器回退到 shell 脚本模式。
 */

/**
 * 代理版本。**改动远端代理行为时必须递增**：
 * 版本号写在远端 `agent.version` 里，桌面端据此判断要不要重新上传。
 */
export const AGENT_VERSION = '3.0.0'

/** 远端目录（用 $HOME 而不是 ~：命令可能被非交互 shell 执行） */
export const AGENT_DIR = '$HOME/.t1000-monitor'
export const AGENT_STATE_PATH = `${AGENT_DIR}/agent-state.json`
/**
 * ⚠️ 版本文件名**不能**叫 `VERSION`：脚本模式（scripts.ts 的 `REMOTE_VERSION_PATH`）
 * 用的是同一个目录下的 `VERSION`，两边共用一个文件会互相覆写 ——
 * 脚本模式看到代理写的 `2` 会判定自己过期、每次采集都重装并写回 `1`，
 * 于是代理的版本号永远是旧的，弹窗提示升级、升级完还是提示。名字分开最省事。
 */
export const AGENT_VERSION_PATH = `${AGENT_DIR}/agent.version`
export const AGENT_LOG_PATH = `${AGENT_DIR}/agent.log`

/** 空闲多少秒后退出（秒） */
export const AGENT_IDLE_SECONDS = 900
