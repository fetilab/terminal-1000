// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

import { app, BrowserWindow, ipcMain } from 'electron'
import { join } from 'node:path'
import { IPC_CHANNEL } from '@t1000/shared'
import { createIpcContext, dispatch, type IpcContext } from './ipc/router'
import { registerAllHandlers } from './ipc'
import { createLogger } from './logger'
import { dirname } from 'node:path'
import { getAppPaths, prepareDataDir } from './paths'
import { getStoreService } from './services/store'
import { importLegacyReferenceStores } from './services/store/legacy-import'
import { broadcast, createWindow, getMainWindow, setWindowBoundsFile } from './window'
import { destroyTray, hasTray, markQuitting, syncTray } from './tray'
import { registerFromSettings, shutdownHotkeys } from './services/hotkey'
import { configureAi, suggestCommands } from './services/ai'
import { configureCompletionAi, configureCompletionSettings } from './services/completion'
import { createAiSuggestionProvider } from './services/completion/engine'
import { getSettings, updateSettings } from './services/settings'
import {
  createShellIntegrationEmitter,
  installCwdTracking,
  setShellIntegrationEmitter,
} from './services/session-cwd'
import { scheduleStartupCheck } from './services/update'
import {
  applyEarlySettings,
  applyRuntimeSettings,
  shutdownSystem,
  startAutoLock,
  startDailyBackup,
} from './services/system'
import { subscribeSessionClosed } from './services/session-registry'

const log = createLogger('bootstrap')

// ⚠️ 数据目录必须在**一切**之前钉住：`userData` 一旦被 Electron/Chromium 用过就改不动了，
// 而单实例锁、日志、设置、库全都依赖它。名字钉死 + 旧目录迁移见 dataDir.ts。
const dataDir = prepareDataDir()
log.info(`数据目录: ${dataDir.dir}`)
if (dataDir.previous !== dataDir.dir) {
  log.info(`已从 Electron 默认目录切换: ${dataDir.previous}`)
}
if (dataDir.relocatedFrom) {
  // 数据原本落在安装目录里 —— 这正是「覆盖安装后设置全丢」的根因
  log.warn(`数据目录不能位于安装目录内，已改到 ${dataDir.dir}（原 ${dataDir.relocatedFrom}）`)
}
if (dataDir.migration.from) {
  const names = dataDir.migration.items.map((i) => i.name).join(', ')
  log.info(`已迁移旧数据: ${dataDir.migration.from} → ${dataDir.dir}（${names || '无内容'}）`)
  if (dataDir.migration.failed.length > 0) {
    log.warn(`迁移中以下项失败（原目录保留）: ${dataDir.migration.failed.join(', ')}`)
  }
}

// ── store 单例必须在**任何 IPC 触发前**注入 ──
// settings / notes 服务用无参 getStoreService() 拿单例；如果不在这里显式注入，
// 单例会以 ':memory:' 被抢先创建，之后所有连接/设置读写全部落到内存库上 ——
// 重启即丢，用户看到的就是「配置全部丢失」。这是真实发生过的线上故障。
const paths0 = getAppPaths()
importLegacyReferenceStores(getStoreService(paths0.dbFile).db, dirname(paths0.userData))

// 硬件加速**只能在 ready 之前**设置（ready 之后再调是空操作，用户会以为设置没生效）。
// 这里读过一次设置；读失败会退回默认（开启），绝不让一个显示设置阻止启动。
applyEarlySettings()

/** 单实例：第二次启动时聚焦已有窗口 */
const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    const win = getMainWindow()
    if (win) {
      if (win.isMinimized()) win.restore()
      win.focus()
    }
  })
}

function installIpcBridge(ctx: IpcContext): void {
  ipcMain.handle(IPC_CHANNEL, async (_event, raw: unknown) => {
    const res = await dispatch(raw, ctx)

    // 设置写操作之后同步依赖设置的宿主行为（托盘）。
    // 在这里挂钩而不是给 settings 服务加订阅回调：一是改动最小，
    // 二是 settings 服务当前正被队友修改，避免并行编辑同一文件。
    if (isSettingsWrite(raw) && !(res as { error?: unknown })?.error) {
      applyTraySettings()
      // 开机自启等运行期系统项也要立刻跟上（否则用户改了要重启才生效，而它本可立即生效）
      applyRuntimeSettings()
    }
    return res
  })
  log.info(`IPC 通道就绪: ${IPC_CHANNEL}`)
}

/** 判断这次 IPC 是否写了设置 */
function isSettingsWrite(raw: unknown): boolean {
  const req = raw as { domain?: unknown; action?: unknown } | null
  return (
    req?.domain === 'settings' &&
    (req.action === 'set' || req.action === 'reset')
  )
}

async function bootstrap(): Promise<void> {
  // 数据目录已在模块加载时钉住（见文件顶部的 prepareDataDir），这里只是取结果
  const paths = getAppPaths()

  // 窗口位置记忆：用独立小文件，避免窗口创建期依赖设置服务与数据库
  setWindowBoundsFile(join(paths.userData, 'window-bounds.json'))

  // 上下文建成一份，IPC 与需要主动广播的服务（如快捷键）共用
  const ctx = createIpcContext(broadcast)
  installIpcBridge(ctx)
  registerAllHandlers()

  // ready 之后才能用的系统项：开机自启
  applyRuntimeSettings()

  const mainWindow = createWindow()

  // ⚠️ 必须注入 AI 的运行时依赖。此前 `configureAi()` **只在测试里被调用过**，
  // 于是 `settings()` 永远回退到 providers 为空的 SAFE_SETTINGS ——
  // **用户无论怎么填 API Key 与模型，AI 助手都必然报"未配置 AI 供应商"**，
  // 这个功能在真实应用里完全不可用。而它一直没被发现，是因为从没拿真实 key 测过。
  // 其余依赖（fetch / exec / listSessions / readRemoteFile）服务内已有生产实现，这里只补设置来源。
  // 补全里的 `??` AI 通道：把 AI 侧的实现**显式注入**给 completion
  // （跨服务调用不互相 import，与 configureAi 同一套规矩）。
  // 设置来源也一并注入 —— 否则用户在设置面板关掉「AI 建议」对引擎毫无影响（实测过这个断点）。
  configureCompletionAi(
    createAiSuggestionProvider({
      suggestCommands: (input, limit) => suggestCommands({ query: input.query }, limit),
    }),
  )
  configureCompletionSettings(() => getSettings().completion)

  configureAi({
    getSettings: () => getSettings().ai,
    // 选中的供应商要**落库**，否则重启后又回到第一个
    setActiveProvider: (providerId) => {
      updateSettings({ ai: { activeProviderId: providerId } })
    },
  })

  // 全局跟踪各会话的当前目录（解析 OSC 7）。**必须在会话产生输出之前装好**，
  // 否则早期输出里的 OSC 7 会因为"无人订阅"而丢失，消费方要等下一次提示符才有值。
  installCwdTracking()
  // 命令块事件出口（不注入也有状态，只是渲染层收不到 SHELL_COMMAND_START/END）
  setShellIntegrationEmitter(createShellIntegrationEmitter(ctx.emit))

  // 启动后检查更新（按设置；未配置更新源时会如实返回"未配置"，不假装检查过）
  scheduleStartupCheck()

  // 自动锁屏（系统级空闲计时）与每日自动备份
  startAutoLock(ctx)
  startDailyBackup(ctx, paths.backupDir)

  // 托盘：按设置启用（原先 app.showTrayIcon / app.minimizeToTray 没有任何消费者）
  applyTraySettings()

  // 会话关闭时把它从所有广播组里摘掉（否则会留下幽灵成员，
  // 广播时表现为"某台机器写不进去"）
  subscribeSessionClosed((sessionId) => {
    // 动态 import：广播域是懒加载的。若它从未被使用过，这里会真正加载一次
    // （代价很小）；若已加载则走模块缓存，瞬时完成。
    void import('./services/broadcast')
      .then((m) => m.onSessionClosed(sessionId))
      .catch((err: unknown) => log.warn('清理广播组成员时出错', err))
  })

  // 窗口就绪后按设置注册快捷键。
  // 放在窗口之后：应用内快捷键要挂到窗口的 before-input-event 上。
  try {
    registerFromSettings(ctx)
  } catch (err) {
    // 快捷键注册失败不应阻止应用启动
    log.warn('快捷键初始化失败', err)
  }

  // 关闭窗口 → 按设置决定"最小化到托盘"还是退出。
  //
  // 这里**先无条件拦截，再异步决策**：设置是懒加载的、读取要走异步路径，
  // 而 `close` 的 preventDefault 必须同步决定。若改成"同步读设置"，就只能
  // 在启动路径上把 settings 拉回来，破坏懒加载。
  let allowClose = false
  mainWindow.on('close', (event) => {
    if (allowClose) return
    event.preventDefault()
    void (async () => {
      try {
        const { getSettings } = await import('./services/settings')
        const appSettings = getSettings().app

        // 「关闭窗口前确认」：先问一句，用户取消就什么都不做。
        // 注意这里已经是异步路径（close 已被 preventDefault 拦下），所以可以放心 await 对话框。
        if (appSettings?.confirmOnClose === true) {
          const { dialog } = await import('electron')
          const { response } = await dialog.showMessageBox(mainWindow, {
            type: 'question',
            buttons: ['关闭', '取消'],
            defaultId: 1, // 默认落在"取消"：避免一个回车就把窗口关了
            cancelId: 1,
            title: '确认关闭',
            message: '确定要关闭 terminal-1000 吗？',
            detail: '正在运行的终端会话会被断开。',
          })
          if (response !== 0) {
            log.info('用户在关闭确认中选择了取消')
            return
          }
        }

        const minimize = appSettings?.minimizeToTray ?? false
        if (minimize && hasTray()) {
          mainWindow.hide()
          log.info('窗口已最小化到托盘')
          return
        }
      } catch (err) {
        log.warn('读取关闭相关设置失败，按直接退出处理', err)
      }
      // 真的退出：放行这次 close
      allowClose = true
      mainWindow.close()
    })()
  })

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      const win = createWindow()
      // 新窗口也要挂上应用内快捷键，否则新建窗口里快捷键失效
      try {
        registerFromSettings(ctx)
      } catch (err) {
        log.warn('新窗口快捷键注册失败', err)
      }
      void win
    }
  })
}

/**
 * 只有拿到单实例锁才启动。
 *
 * 之前这里漏了判断：拿不到锁时虽然调了 app.quit()，但 whenReady 仍会触发 bootstrap，
 * 于是又建了一个窗口、随即被 quit 关掉 —— 表现为"进程还活着、窗口却不见了"，
 * 排查时非常迷惑（会误以为是渲染层或显示环境的问题）。
 */
if (gotLock) {
  app.whenReady().then(bootstrap).catch((err) => {
    log.error('启动失败', err)
    app.exit(1)
  })
} else {
  log.info('已有实例在运行，本次启动退出并聚焦既有窗口')
}

/**
 * 退出前释放外部资源。
 *
 * **全部走动态 import**，理由：这些服务模块是懒加载的（见 ipc/index.ts）。
 * 若在这里静态 import，等于把它们全部拉回启动路径，懒加载就白做了。
 *
 * 动态 import 在这里是安全的：**模块已加载时它是瞬时的（走模块缓存）；
 * 而模块没被加载过，说明这次会话根本没建立过对应资源，也就没有什么要清理的。**
 *
 * 顺序很重要：先关隧道（释放本地监听端口，否则下次启动会 EADDRINUSE），
 * 再断 SSH 会话（隧道依赖会话）。
 */
/**
 * 按设置同步托盘。
 *
 * 用动态 import 读设置：settings 域是懒加载的，这里不为了两个布尔值
 * 把它拉进启动路径（托盘本身也只在窗口创建后才需要）。
 */
function applyTraySettings(): void {
  void (async () => {
    try {
      const { getSettings } = await import('./services/settings')
      const appSettings = getSettings().app
      syncTray(appSettings?.showTrayIcon ?? false, {
        showWindow: () => {
          const w = getMainWindow()
          if (!w) return
          if (w.isMinimized()) w.restore()
          w.show()
          w.focus()
        },
        quit: () => {
          // 必须先标记"正在退出"，否则 close 处理器会把退出拦成"最小化到托盘"
          markQuitting()
          app.quit()
        },
        newWindow: () => {
          createWindow()
        },
      },
      // 「检查更新」由调用方注入：托盘只放菜单项，业务与设置面板共用同一服务
      () => {
        // 与设置面板的"检查更新"走**同一个服务**，结果也共用同一份缓存
        void (async () => {
          try {
            const [{ checkForUpdate }, { getSettings }] = await Promise.all([
              import('./services/update'),
              import('./services/settings'),
            ])
            const channel = (getSettings().app?.updateChannel ?? 'stable') as
              | 'stable'
              | 'beta'
              | 'dev'
            const r = await checkForUpdate(channel)
            const { dialog } = await import('electron')
            const w = getMainWindow()
            const body = r.hasUpdate
              ? `发现新版本 ${r.latest}（当前 ${r.current}）${r.notes ? `\n\n${r.notes}` : ''}`
              : (r.reason ?? `已是最新版本（当前 ${r.current}）`)
            const opts = {
              type: r.hasUpdate ? ('info' as const) : ('info' as const),
              title: '检查更新',
              message: r.hasUpdate ? '有可用更新' : '检查更新',
              detail: body,
              buttons: r.hasUpdate && r.downloadUrl ? ['打开发布页', '关闭'] : ['关闭'],
              defaultId: 0,
              cancelId: r.hasUpdate && r.downloadUrl ? 1 : 0,
            }
            const { response } = w
              ? await dialog.showMessageBox(w, opts)
              : await dialog.showMessageBox(opts)
            if (response === 0 && r.downloadUrl) {
              void (await import('electron')).shell.openExternal(r.downloadUrl)
            }
          } catch (err) {
            log.warn('托盘检查更新失败', err)
          }
        })()
      },
      )
    } catch (err) {
      log.warn('同步托盘设置失败', err)
    }
  })()
}

async function shutdownServices(): Promise<void> {
  markQuitting()
  destroyTray()
  shutdownSystem()

  type Cleanup = { label: string; run: () => void | Promise<void> }

  const tasks: Cleanup[] = [
    {
      // 全局热键会占用系统级按键，不注销会留给下一个进程一个"死键"
      label: '注销快捷键',
      run: () => shutdownHotkeys(),
    },
    {
      // Telnet 是裸 socket，不主动销毁会留下半开连接
      label: '关闭 Telnet 会话',
      run: async () => (await import('./services/telnet')).shutdownTelnet(),
    },
    {
      label: '关闭串口会话',
      run: async () => (await import('./services/serial')).shutdownSerial(),
    },
    {
      label: '关闭 VNC 会话',
      run: async () => (await import('./services/vnc')).shutdownVnc(),
    },
    {
      // RDP 要 SIGTERM 掉外部查看器进程，否则会留下无人管理的窗口
      label: '关闭 RDP 查看器',
      run: async () => (await import('./services/rdp')).shutdownRdp(),
    },
    {
      label: '清理广播组',
      run: async () => (await import('./services/broadcast')).shutdownBroadcast(),
    },
    {
      label: '关闭隧道',
      run: async () => (await import('./services/forward')).shutdownForwards(),
    },
    {
      label: '断开 SSH 会话',
      run: async () => (await import('./services/ssh')).shutdownSsh(),
    },
  ]

  for (const task of tasks) {
    try {
      await task.run()
    } catch (err) {
      log.warn(`${task.label}时出错`, err)
    }
  }
}

let cleanupDone = false
app.on('before-quit', (event) => {
  if (cleanupDone) return
  // 清理是异步的（动态 import），必须先拦下这次退出，清完再退
  event.preventDefault()
  void shutdownServices().finally(() => {
    cleanupDone = true
    app.quit()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

// 未捕获异常不要静默吞掉
process.on('uncaughtException', (err) => {
  log.error('uncaughtException', err)
})
process.on('unhandledRejection', (reason) => {
  log.error('unhandledRejection', reason)
})
