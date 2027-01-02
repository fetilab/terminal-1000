// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

/**
 * 设置面板（接真实 settings 域）。
 *
 * 三个要点：
 * 1. 写入用 `settings.set({ path, value })` —— 主进程做**深合并**，
 *    只传一个字段不会把整棵设置树覆盖掉。所以这里可以放心「改哪个字段就发哪个字段」。
 * 2. 文本/数字输入**防抖**后再提交，避免每敲一个字符一次 IPC + 一次落盘。
 * 3. 所有分区都可写（含补全/AI/传输/同步），靠声明式字段表 + 一个通用渲染器实现，
 *    不是只读展示。
 */

import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { AppPaths, Settings } from '@t1000/shared'
import { Button, IconButton, Section } from '../../components/Button'
import { Badge, Banner, Loading } from '../../components/Feedback'
import { Field, Select, Switch, TextInput } from '../../components/Form'
import { Icon, type IconName } from '../../components/Icon'
import { toast } from '../../components/Toast'
import { invoke } from '../../lib/ipc'
import { errorText } from '../../lib/format'
import { applyAppearance } from '../../theme/appearance'
import {
  actions,
  applyAiAssistantName,
  applyHighlightRules,
  applyReopenBehavior,
  applyTerminalSettings,
  applyTheme,
  useStoreShallow,
} from '../../lib/store'
import {
  SECTION_META,
  SETTINGS_FIELDS,
  readPath,
  summarizeAi,
  type FieldDef,
  type SettingsSection,
} from './settingsFields'
import { HighlightsEditor } from './HighlightsEditor'
import { HotkeysEditor } from './HotkeysEditor'
import { ServerIdentityPanel } from './ServerIdentityPanel'
import { VaultSettings } from './VaultSettings'
import { KeyManagerPanel } from './KeyManagerPanel'
import { SettingsMaintenancePanel } from './SettingsMaintenancePanel'
import './settings.css'

export const SETTINGS_SECTIONS: SettingsSection[] = [
  'app',
  'terminal',
  'termStyle',
  'highlights',
  'hotkeys',
  'completion',
  'ai',
  'transfer',
  'sync',
  'vault',
  'keys',
]

/* ── 数据 ──────────────────────────────────────── */

function useSettings(): {
  settings: Settings | null
  error: string | null
  loading: boolean
  update: (path: string, value: unknown) => Promise<void>
  resetSection: (section: SettingsSection) => Promise<void>
  reload: () => Promise<void>
} {
  const [settings, setSettings] = useState<Settings | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)

  const reload = useCallback(async () => {
    setLoading(true)
    try {
      const all = await invoke<'settings', 'getAll', Record<string, never>, Settings>(
        'settings',
        'getAll',
        {},
      )
      setSettings(all)
      setError(null)
      applyTheme(all.app.theme)
      applyReopenBehavior(all.app.reopenBehavior)
      applyAppearance(all)
    } catch (err) {
      setError(errorText(err))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void reload()
  }, [reload])

  const update = useCallback(
    async (path: string, value: unknown) => {
      try {
        // 主进程返回写入后的**完整设置文档**，直接整体替换，
        // 不在渲染层自己拼合并逻辑（避免与主进程的深合并规则产生两套语义）
        const next = await invoke<'settings', 'set', { path: string; value: unknown }, Settings>(
          'settings',
          'set',
          { path, value },
        )
        setSettings(next)
        if (path === 'app.theme') applyTheme(next.app.theme)
        if (path === 'app.reopenBehavior') applyReopenBehavior(next.app.reopenBehavior)
        // 外观分组任一字段变化即整套重放（幂等）：预设/背景图/透明度/缩放立即生效
        if (path.startsWith('app.appearance.')) applyAppearance(next)
        // 终端相关改一项就推一次，已打开的 xterm 立刻跟着变（热更新）
        if (path.startsWith('terminal.')) applyTerminalSettings(next.terminal)
        // 助手称呼热更新（终端右键菜单等处）
        if (path === 'ai.assistantName') applyAiAssistantName(next.ai.assistantName)
      } catch (err) {
        toast.error(`设置保存失败：${errorText(err)}`)
        void reload()
      }
    },
    [reload],
  )

  const resetSection = useCallback(async (section: SettingsSection) => {
    try {
      const next = await invoke<'settings', 'reset', { section: string }, Settings>(
        'settings',
        'reset',
        { section },
      )
      setSettings(next)
      applyTheme(next.app.theme)
      applyReopenBehavior(next.app.reopenBehavior)
      applyAppearance(next)
      applyTerminalSettings(next.terminal)
      applyAiAssistantName(next.ai.assistantName)
      toast.ok(`「${SECTION_META[section].label}」已恢复默认值`)
    } catch (err) {
      toast.error(`重置失败：${errorText(err)}`)
    }
  }, [])

  return { settings, error, loading, update, resetSection, reload }
}

/* ── 防抖输入 ──────────────────────────────────── */

function useDebounced<T>(value: T, commit: (v: T) => void, delay = 450): [T, (v: T) => void] {
  const [draft, setDraft] = useState(value)
  const dirty = useRef(false)
  const timer = useRef<number | undefined>(undefined)

  useEffect(() => {
    if (!dirty.current) setDraft(value)
  }, [value])

  useEffect(() => () => window.clearTimeout(timer.current), [])

  const onChange = useCallback(
    (v: T) => {
      setDraft(v)
      dirty.current = true
      window.clearTimeout(timer.current)
      timer.current = window.setTimeout(() => {
        dirty.current = false
        commit(v)
      }, delay)
    },
    [commit, delay],
  )

  return [draft, onChange]
}

/* ── 通用字段渲染 ──────────────────────────────── */

/** kind=path 的文件过滤器 */
const PICK_FILTERS: Record<NonNullable<FieldDef['pick']>, { name: string; extensions: string[] }> = {
  image: { name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'avif'] },
  video: { name: '视频', extensions: ['mp4', 'webm', 'mkv', 'mov', 'avi'] },
  script: { name: '背景脚本', extensions: ['ts'] },
}

/**
 * 滑杆读数：比率类字段（0~1）显示成百分比、模糊类显示成 px。
 *
 * 存的是 0.72 这种比率（CSS/Lua 侧都按比率算），但用户读的应该是 72%。
 * 只做显示换算，回写仍是原值 —— 所以不引入第二套单位。
 */
function sliderText(def: FieldDef, value: number): string {
  const scale = def.displayScale ?? 1
  const n = value * scale
  // 缩放后去掉浮点毛刺（0.35×100 = 35.000000000000004）
  const shown = Math.abs(n - Math.round(n)) < 1e-6 ? String(Math.round(n)) : n.toFixed(1)
  return `${shown}${def.unit ?? ''}`
}

function FieldControl({
  def,
  value,
  onChange,
}: {
  def: FieldDef
  value: unknown
  onChange: (v: unknown) => void
}): React.JSX.Element {
  const str = value === undefined || value === null ? '' : String(value)
  const [text, setText] = useDebounced(str, (v) => {
    if (def.kind === 'number') {
      const n = Number(v)
      onChange(Number.isFinite(n) && v.trim() !== '' ? n : 0)
    } else {
      onChange(v)
    }
  })
  const num = Number(text)

  switch (def.kind) {
    case 'switch':
      return <Switch checked={value === true} onChange={(v) => onChange(v)} label={def.label} />
    case 'select':
      return <Select value={str} options={def.options ?? []} onChange={(e) => onChange(e.target.value)} />
    case 'number':
      // 有上下限的数字 = 滑动条（用户要求：可调数字且有上限的条目一律滑动设置）
      if (def.min !== undefined && def.max !== undefined && Number.isFinite(num)) {
        return (
          <div className="settings-slider">
            <input
              type="range"
              className="settings-slider__track"
              min={def.min}
              max={def.max}
              step={def.step ?? 1}
              value={num}
              onChange={(e) => {
                setText(e.target.value)
              }}
              aria-label={def.label}
            />
            <span className="settings-slider__value">{sliderText(def, num)}</span>
          </div>
        )
      }
      return (
        <TextInput
          type="number"
          mono
          value={text}
          min={def.min}
          max={def.max}
          step={def.step}
          onChange={(e) => setText(e.target.value)}
        />
      )
    case 'path':
      return (
        <div className="settings-path">
          <TextInput
            mono
            value={text}
            placeholder={def.pick === 'script' ? '内置脚本名（matrix / donut / snow）或 .ts 路径' : '本地文件路径'}
            onChange={(e) => setText(e.target.value)}
          />
          <IconButton
            icon="folder-open"
            label="选择文件"
            onClick={() => {
              void invoke<
                'app',
                'pickLocalPath',
                { mode: 'file'; title: string; filters: Array<{ name: string; extensions: string[] }> },
                { canceled: boolean; paths: string[] }
              >('app', 'pickLocalPath', {
                mode: 'file',
                title: `选择${def.pick === 'video' ? '视频' : def.pick === 'script' ? '背景脚本' : '图片'}`,
                filters: [PICK_FILTERS[def.pick ?? 'image']],
              })
                .then((res) => {
                  const picked = res.paths[0] ?? ''
                  if (picked) setText(picked)
                })
                .catch(() => toast.error('无法打开文件对话框'))
            }}
          />
        </div>
      )
    default:
      return <TextInput value={text} mono={def.path.includes('font')} onChange={(e) => setText(e.target.value)} />
  }
}

function FieldsGrid({
  defs,
  settings,
  update,
}: {
  defs: readonly FieldDef[]
  settings: Settings
  update: (path: string, value: unknown) => void
}): React.JSX.Element {
  return (
    <div className="t-grid t-grid--2 settings-grid">
      {defs.map((def, i) => {
        const value = readPath(settings, def.path)
        // 分组标题：与上一个字段的 group 不同就插一行（参考成熟终端的设置面板）
        const showGroup = Boolean(def.group) && def.group !== defs[i - 1]?.group
        if (def.kind === 'switch') {
          return (
            <Fragment key={def.path}>
              {showGroup ? <GroupTitle title={def.group as string} /> : null}
              <div className="settings-switch-row">
                <FieldControl def={def} value={value} onChange={(v) => update(def.path, v)} />
                <div className="t-field__hint">
                  {def.hint ?? def.path}
                  {def.caution ? <Badge tone="warn">谨慎</Badge> : null}
                </div>
              </div>
            </Fragment>
          )
        }
        return (
          <Fragment key={def.path}>
            {showGroup ? <GroupTitle title={def.group as string} /> : null}
            <Field
              label={def.label}
              hint={def.hint}
              className={def.wide ? 't-grid__span2' : undefined}
              aside={def.caution ? <Badge tone="warn">谨慎</Badge> : undefined}
            >
              <FieldControl def={def} value={value} onChange={(v) => update(def.path, v)} />
            </Field>
          </Fragment>
        )
      })}
    </div>
  )
}

function GroupTitle({ title }: { title: string }): React.JSX.Element {
  return <div className="settings-group-title">{title}</div>
}

function ReadonlyRows({ rows }: { rows: Array<[string, React.ReactNode]> }): React.JSX.Element {
  return (
    <div className="kv" style={{ gridTemplateColumns: '160px minmax(0, 1fr)' }}>
      {rows.map(([k, v]) => (
        <div key={k} style={{ display: 'contents' }}>
          <span className="kv__k">{k}</span>
          <span className="kv__v">{v}</span>
        </div>
      ))}
    </div>
  )
}

/* ── 存储位置 ──────────────────────────────────── */

/**
 * 数据目录展示。
 *
 * 为什么要在设置里露出来：用户的库、笔记、备份、日志全在这个目录，
 * 升级丢设置时第一件要确认的事就是「新旧版本是不是在写同一个目录」。
 * 只读展示 + 一键打开，不做「自定义目录」—— 自定义路径是丢数据的第二大人为原因。
 */
function DataLocationPanel(): React.JSX.Element {
  const [paths, setPaths] = useState<AppPaths | null>(null)
  // 路径很长，窄窗口下必须允许任意位置换行，否则会把整行撑开
  const pathStyle: React.CSSProperties = { wordBreak: 'break-all', userSelect: 'text' }

  useEffect(() => {
    void (async () => {
      try {
        const p = await invoke<'app', 'getPaths', Record<string, never>, AppPaths>('app', 'getPaths', {})
        setPaths(p)
      } catch {
        /* 取不到就不显示，不打断设置页 */
      }
    })()
  }, [])

  return (
    <>
      <Section>存储位置</Section>
      <ReadonlyRows
        rows={[
          ['数据目录', <code key="dir" style={pathStyle}>{paths?.userData ?? '读取中…'}</code>],
          ['数据库', <code key="db" style={pathStyle}>{paths?.dbFile ?? '—'}</code>],
          ['备份', <code key="bak" style={pathStyle}>{paths?.backupDir ?? '—'}</code>],
        ]}
      />
      <div className="settings-actions">
        <Button
          size="sm"
          variant="ghost"
          icon="folder"
          disabled={!paths}
          onClick={() => {
            if (!paths) return
            void invoke<'app', 'openPath', { path: string }, { opened: boolean }>('app', 'openPath', {
              path: paths.userData,
            }).catch(() => toast.error('无法打开数据目录'))
          }}
        >
          打开数据目录
        </Button>
      </div>
      <p className="t-field__hint">
        升级只会替换程序文件，不会动这个目录；库、笔记与备份都在这里，卸载时也不会自动删除。
      </p>
    </>
  )
}

/* ── 侧栏 ──────────────────────────────────────── */

export function SettingsSidebar(): React.JSX.Element {
  const section = useStoreShallow((s) => ({ section: s.settingsSection })).section
  return (
    <aside className="panel" aria-label="设置">
      <header className="panel-header">
        <span className="panel-title">设置</span>
      </header>
      <div className="panel-body">
        <nav className="settings-nav-list">
          {SETTINGS_SECTIONS.map((id) => (
            <button
              key={id}
              type="button"
              className={`settings-nav${id === section ? ' settings-nav--active' : ''}`}
              aria-current={id === section || undefined}
              onClick={() => actions.setSettingsSection(id)}
            >
              <Icon name={SECTION_META[id].icon as IconName} size={14} />
              <span className="settings-nav__body">
                <span className="settings-nav__title">{SECTION_META[id].label}</span>
                <span className="settings-nav__desc">{SECTION_META[id].blurb}</span>
              </span>
            </button>
          ))}
        </nav>
      </div>
    </aside>
  )
}

/* ── 主视图 ────────────────────────────────────── */

export default function SettingsView(): React.JSX.Element {
  const section = useStoreShallow((s) => ({ section: s.settingsSection })).section
  const { settings, error, loading, update, resetSection, reload } = useSettings()
  const backend = useStoreShallow((s) => ({ ready: s.backendReady, message: s.backendError }))

  const meta = SECTION_META[section]
  const defs = useMemo(
    () =>
    section === 'highlights' || section === 'hotkeys' || section === 'vault' || section === 'keys'
        ? []
        : SETTINGS_FIELDS[section],
    [section],
  )

  if (loading && !settings) {
    return (
      <main className="content" aria-label="设置">
        <Loading text="正在读取设置…" />
      </main>
    )
  }

  if (error && !settings) {
    return (
      <main className="content" aria-label="设置">
        <div className="content-scroll" style={{ padding: 18 }}>
          <Banner
            tone="error"
            actions={
              <Button size="sm" onClick={() => void reload()}>
                重试
              </Button>
            }
          >
            无法读取设置：{error}
          </Banner>
        </div>
      </main>
    )
  }

  if (!settings) return <main className="content" />

  return (
    <main className="content" aria-label="设置">
      <div className="t-toolbar">
        <Icon name={meta.icon as IconName} size={15} />
        <span className="panel-title">{meta.label}</span>
        <span className="term-toolbar__meta">{meta.blurb}</span>
        <div className="t-toolbar__spacer" />
        <Badge tone={backend.ready ? 'ok' : 'warn'}>{backend.ready ? '已持久化' : '存储不可用'}</Badge>
        <IconButton icon="refresh" label="重新读取" onClick={() => void reload()} />
        <Button size="sm" variant="ghost" icon="chevron-left" onClick={() => void resetSection(section)}>
          本页恢复默认
        </Button>
      </div>

      <div className="content-scroll settings-body">
        {section === 'vault' ? (
          <VaultSettings />
        ) : section === 'keys' ? (
          <KeyManagerPanel />
        ) : section === 'highlights' ? (
          <HighlightsEditor
            rules={settings.highlights}
            onChange={(rules) => {
              // 立刻推给 store：已打开的终端无需重连即用新规则
              applyHighlightRules(rules)
              void update('highlights', rules)
            }}
          />
        ) : section === 'hotkeys' ? (
          <HotkeysEditor bindings={settings.hotkeys} onChange={(list) => void update('hotkeys', list)} />
        ) : (
          <FieldsGrid defs={defs} settings={settings} update={(p, v) => void update(p, v)} />
        )}

        {section === 'app' ? (
          <>
            <DataLocationPanel />
            <SettingsMaintenancePanel />
          </>
        ) : null}

        {section === 'ai' ? (
          <>
            <Section>供应商与名单（只读）</Section>
            <ReadonlyRows
              rows={[
                ['供应商', summarizeAi(settings)],
                [
                  '只读白名单',
                  settings.ai.riskPolicy.readOnlyAllowlist.length === 0
                    ? '使用内置默认名单'
                    : `${settings.ai.riskPolicy.readOnlyAllowlist.length} 条`,
                ],
                [
                  '危险黑名单',
                  settings.ai.riskPolicy.dangerousDenylist.length === 0
                    ? '使用内置默认名单'
                    : `${settings.ai.riskPolicy.dangerousDenylist.length} 条`,
                ],
              ]}
            />
            <p className="t-field__hint">
              供应商配置（endpoint / API key / 模型）需要单独表单，且密钥只存本机；这一版先只读展示。
            </p>
          </>
        ) : null}

        {section === 'sync' ? (
          <>
            <Section>零知识说明</Section>
            <p className="t-field__hint">
              服务端只保存密文块，密钥不离开本机。代价是服务端无法索引你的数据、忘记主密码也无法找回——
              这是设计取舍，不是缺陷。
            </p>
            <ReadonlyRows
              rows={[
                ['令牌', settings.sync.token ? '已保存（仅本机）' : '未配置'],
                ['后端', settings.sync.endpoint || '未设置'],
              ]}
            />

            <Section>传输与服务端身份</Section>
            <ServerIdentityPanel />
          </>
        ) : null}
      </div>
    </main>
  )
}
