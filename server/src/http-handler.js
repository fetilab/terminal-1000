// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

/**
 * HTTP 请求处理（与传输层解耦）。
 *
 * HTTP（8787）与 TLS（默认 8788）共用这一份逻辑：读 body、安全响应头、调用
 * 同一套 `dispatch`（路由/鉴权/限流都在 index.js 的 dispatch 内），错误映射与
 * 访问日志也在这里，避免两条链路长出两套行为。
 *
 * TLS 监听器在调用前会删除代理头（x-forwarded-for / x-real-ip / forwarded），
 * 因此即使设置了 T1000_TRUST_PROXY=1，TLS 端仍按真实 socket 地址计 IP。
 */

import { HttpError, readBody, sendError, sendJson } from './util.js'

/** 默认请求体上限（测试在 import 前用 T1000_MAX_BODY_BYTES 覆盖） */
const MAX_BODY_BYTES = Number(process.env.T1000_MAX_BODY_BYTES ?? 256 * 1024 * 1024)

function defaultLog(...args) {
  console.log(`[${new Date().toISOString()}]`, ...args)
}

/** 安全响应头（每个响应都发） */
function applySecurityHeaders(res) {
  res.setHeader('x-content-type-options', 'nosniff')
  res.setHeader('x-frame-options', 'DENY')
  res.setHeader('referrer-policy', 'no-referrer')
  res.setHeader('cache-control', 'no-store')
  if (process.env.T1000_TRUST_PROXY === '1') {
    res.setHeader('strict-transport-security', 'max-age=31536000; includeSubDomains')
  }
}

/**
 * 处理一个已到达的 HTTP/HTTPS 请求。
 *
 * @param req node IncomingMessage
 * @param res node ServerResponse
 * @param opts.dispatch 路由分发函数（index.js 的 dispatch）
 * @param opts.log      日志函数（默认带时间戳的 console.log）
 */
export async function handleRequest(req, res, opts = {}) {
  const { dispatch } = opts
  if (typeof dispatch !== 'function') {
    throw new TypeError('handleRequest 需要 dispatch 函数')
  }
  const log = opts.log ?? defaultLog

  const started = Date.now()
  const method = req.method ?? 'GET'
  const path = (req.url ?? '/').split('?')[0]

  try {
    const url = new URL(req.url ?? '/', 'http://[::1]')
    const urlPath = url.pathname

    applySecurityHeaders(res)

    // 非读操作才需要 body
    const needsBody = req.method === 'POST' || req.method === 'PUT'
    const body = needsBody ? await readBody(req, MAX_BODY_BYTES) : undefined

    const result = await dispatch({ method: req.method, path: urlPath, body, req, res })
    sendJson(res, 200, result)

    // 只记录方法/路径/状态/耗时 —— 绝不记录请求体
    if (path !== '/api/v1/health') {
      log(`${method} ${path} ${res.statusCode} ${Date.now() - started}ms`)
    }
  } catch (err) {
    const status = err instanceof HttpError ? err.status : 500
    if (status >= 500) {
      log(`ERROR ${method} ${path}`, err instanceof Error ? err.message : String(err))
    }
    if (status === 429 && err && typeof err.retryAfterSec === 'number') {
      res.setHeader('retry-after', String(err.retryAfterSec))
    }
    if (!res.headersSent) sendError(res, err)
    else res.end()
  }
}
