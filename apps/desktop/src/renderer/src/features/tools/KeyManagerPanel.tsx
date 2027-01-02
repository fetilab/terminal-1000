// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 terminal-1000 contributors

/**
 * 工具 → SSH 密钥与已知主机。
 *
 * 四块能力：
 * 1. 已保存凭证（store.listCredentials / deleteCredential）
 * 2. 生成 SSH 密钥（ssh.generateKeyPair）并保存为凭证（store.saveCredential）
 * 3. 粘贴私钥文本导入为凭证
 * 4. 已知主机指纹（ssh.listKnownHosts / forgetKnownHost）
 *
 * 主进程负责真正的密钥生成、加解密与持久化，这里只做展示与交互。
 */

import { useCallback, useEffect, useState } from 'react'
import type { Credential } from '@t1000/shared'
import { Button, IconButton, Section } from '../../components/Button'
import { Badge, Banner, EmptyState, Loading } from '../../components/Feedback'
import { Field, Select, Switch, TextArea, TextInput } from '../../components/Form'
import { toast } from '../../components/Toast'
import { copyText } from '../../lib/clipboard'
import { errorText } from '../../lib/format'
import { invoke } from '../../lib/ipc'
import './keys.css'

interface GeneratedKeyPair {
  type: 'ed25519' | 'rsa'
  publicKey: string
  privateKey: string
  fingerprint: string
}

interface KnownHostEntry {
  host: string
  port: number
  fingerprint: string
}

const RSA_BITS_OPTIONS = [
  { value: '2048', label: '2048 位' },
  { value: '3072', label: '3072 位（推荐）' },
  { value: '4096', label: '4096 位' },
] as const

const PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/

/**
 * 构造 saveCredential 的 payload。
 *
 * - id 用 crypto.randomUUID()，createdAt/updatedAt 用 ISO 字符串；
 * - 只有私钥、没有口令时**省略** passphrase 字段（不要传空串，避免下游把它当成“已加密但口令为空”）；
 * - 本面板只保存密钥凭证，不使用 password 字段。
 */
function buildKeyCredential(input: {
  name: string
  username: string
  privateKey: string
  passphrase?: string
  note?: string
}): Record<string, unknown> {
  const now = new Date().toISOString()
  const payload: Record<string, unknown> = {
    id: crypto.randomUUID(),
    name: input.name.trim(),
    username: input.username.trim(),
    privateKey: input.privateKey,
    createdAt: now,
    updatedAt: now,
  }
  const passphrase = input.passphrase?.trim()
  if (passphrase) payload.passphrase = passphrase
  const note = input.note?.trim()
  if (note) payload.note = note
  return payload
}

export interface KeyManagerPanelProps {
  /** 保存/删除凭证后通知外层刷新（例如连接表单里的凭证下拉） */
  onChanged?: (() => void) | undefined
}

export function KeyManagerPanel({ onChanged }: KeyManagerPanelProps = {}): React.JSX.Element {
  // ── 已保存凭证 ──
  const [credentials, setCredentials] = useState<Credential[] | null>(null)
  const [credError, setCredError] = useState<string | null>(null)
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)
  const [deletingId, setDeletingId] = useState<string | null>(null)

  // ── 生成密钥 ──
  const [keyType, setKeyType] = useState<'ed25519' | 'rsa'>('ed25519')
  const [rsaBits, setRsaBits] = useState(3072)
  const [comment, setComment] = useState('')
  const [genUsername, setGenUsername] = useState('')
  const [genName, setGenName] = useState('')
  const [generated, setGenerated] = useState<GeneratedKeyPair | null>(null)
  const [showPrivate, setShowPrivate] = useState(false)
  const [generating, setGenerating] = useState(false)
  const [savingGenerated, setSavingGenerated] = useState(false)
  const [genError, setGenError] = useState<string | null>(null)
  const [savedFingerprint, setSavedFingerprint] = useState<string | null>(null)

  // ── 导入私钥 ──
  const [importKey, setImportKey] = useState('')
  const [importName, setImportName] = useState('')
  const [importUsername, setImportUsername] = useState('')
  const [importPassphrase, setImportPassphrase] = useState('')
  const [importing, setImporting] = useState(false)
  const [importError, setImportError] = useState<string | null>(null)

  // ── 已知主机 ──
  const [hosts, setHosts] = useState<KnownHostEntry[] | null>(null)
  const [hostError, setHostError] = useState<string | null>(null)
  const [forgetting, setForgetting] = useState<string | null>(null)

  const loadCredentials = useCallback(async (): Promise<void> => {
    try {
      const list = await invoke<'store', 'listCredentials', Record<string, never>, Credential[]>(
        'store',
        'listCredentials',
        {},
      )
      setCredentials(Array.isArray(list) ? list : [])
      setCredError(null)
    } catch (err) {
      setCredError(errorText(err))
    }
  }, [])

  const loadKnownHosts = useCallback(async (): Promise<void> => {
    try {
      const res = await invoke<'ssh', 'listKnownHosts', Record<string, never>, { hosts: KnownHostEntry[] }>(
        'ssh',
        'listKnownHosts',
        {},
      )
      setHosts(Array.isArray(res?.hosts) ? res.hosts : [])
      setHostError(null)
    } catch (err) {
      setHostError(errorText(err))
    }
  }, [])

  useEffect(() => {
    void loadCredentials()
    void loadKnownHosts()
  }, [loadCredentials, loadKnownHosts])

  const copy = async (text: string, okMessage: string): Promise<void> => {
    try {
      await copyText(text)
      toast.ok(okMessage)
    } catch (err) {
      toast.error(`复制失败：${errorText(err)}`)
    }
  }

  const deleteCredential = async (id: string): Promise<void> => {
    setDeletingId(id)
    try {
      await invoke<'store', 'deleteCredential', { id: string }, { deleted: boolean }>(
        'store',
        'deleteCredential',
        { id },
      )
      setConfirmDeleteId(null)
      toast.ok('凭证已删除')
      await loadCredentials()
      onChanged?.()
    } catch (err) {
      toast.error(`删除凭证失败：${errorText(err)}`)
    } finally {
      setDeletingId(null)
    }
  }

  const generate = async (): Promise<void> => {
    setGenError(null)
    setGenerating(true)
    try {
      const payload: { type: 'ed25519' | 'rsa'; bits?: number; comment?: string } = {
        type: keyType,
      }
      if (keyType === 'rsa') payload.bits = rsaBits
      const trimmedComment = comment.trim()
      if (trimmedComment) payload.comment = trimmedComment
      const pair = await invoke<'ssh', 'generateKeyPair', typeof payload, GeneratedKeyPair>(
        'ssh',
        'generateKeyPair',
        payload,
      )
      setGenerated(pair)
      setShowPrivate(false)
      setSavedFingerprint(null)
      toast.ok('SSH 密钥已生成')
    } catch (err) {
      setGenError(errorText(err))
    } finally {
      setGenerating(false)
    }
  }

  const saveGenerated = async (): Promise<void> => {
    if (!generated) return
    const name = genName.trim()
    if (!name) {
      setGenError('请填写凭证名称')
      return
    }
    setGenError(null)
    setSavingGenerated(true)
    try {
      const payload = buildKeyCredential({
        name,
        username: genUsername,
        privateKey: generated.privateKey,
        note: `由 terminal-1000 生成的 ${generated.type.toUpperCase()} 密钥（${generated.fingerprint}）`,
      })
      await invoke<'store', 'saveCredential', Record<string, unknown>, Credential>(
        'store',
        'saveCredential',
        payload,
      )
      setSavedFingerprint(generated.fingerprint)
      toast.ok(`已保存为 SSH 凭证「${name}」`)
      await loadCredentials()
      onChanged?.()
    } catch (err) {
      setGenError(errorText(err))
    } finally {
      setSavingGenerated(false)
    }
  }

  const saveImported = async (): Promise<void> => {
    setImportError(null)
    const name = importName.trim()
    const key = importKey.trim()
    if (!name) {
      setImportError('请填写凭证名称')
      return
    }
    if (!key) {
      setImportError('请粘贴私钥内容')
      return
    }
    if (!PRIVATE_KEY_RE.test(key)) {
      setImportError('私钥格式不正确：请粘贴 PEM 或 OpenSSH 私钥文本（以 -----BEGIN ... PRIVATE KEY----- 开头）')
      return
    }
    setImporting(true)
    try {
      const payload = buildKeyCredential({
        name,
        username: importUsername,
        privateKey: key,
        passphrase: importPassphrase,
        note: '从文本导入的 SSH 私钥',
      })
      await invoke<'store', 'saveCredential', Record<string, unknown>, Credential>(
        'store',
        'saveCredential',
        payload,
      )
      toast.ok(`已保存为 SSH 凭证「${name}」`)
      setImportName('')
      setImportUsername('')
      setImportKey('')
      setImportPassphrase('')
      await loadCredentials()
      onChanged?.()
    } catch (err) {
      setImportError(errorText(err))
    } finally {
      setImporting(false)
    }
  }

  const forgetHost = async (entry: KnownHostEntry): Promise<void> => {
    const rowKey = `${entry.host}:${entry.port}`
    setForgetting(rowKey)
    try {
      const res = await invoke<
        'ssh',
        'forgetKnownHost',
        { host: string; port: number },
        { forgotten: boolean }
      >('ssh', 'forgetKnownHost', { host: entry.host, port: entry.port })
      if (res?.forgotten) toast.ok(`已忘记 ${entry.host}:${entry.port} 的主机指纹`)
      else toast.warn(`没有找到 ${entry.host}:${entry.port} 的指纹记录`)
      await loadKnownHosts()
    } catch (err) {
      toast.error(`忘记主机指纹失败：${errorText(err)}`)
    } finally {
      setForgetting(null)
    }
  }

  const resetGenerated = (): void => {
    setGenerated(null)
    setShowPrivate(false)
    setSavedFingerprint(null)
    setGenError(null)
  }

  return (
    <div className="keys-panel">
      {/* ── 已保存凭证 ─────────────────────────────── */}
      <div className="keys-section">
        <Section
          right={
            <>
              <Badge tone={credentials && credentials.length > 0 ? 'accent' : 'outline'}>
                {credentials ? `${credentials.length} 个` : '…'}
              </Badge>
              <IconButton
                icon="refresh"
                label="刷新凭证列表"
                onClick={() => void loadCredentials()}
              />
            </>
          }
        >
          已保存的凭证
        </Section>

        {credError ? (
          <Banner
            tone="error"
            actions={
              <Button
                size="sm"
                variant="outline"
                icon="refresh"
                onClick={() => void loadCredentials()}
              >
                重试
              </Button>
            }
          >
            读取凭证失败：{credError}
          </Banner>
        ) : null}

        {credentials === null ? (
          credError ? null : <Loading text="读取凭证…" />
        ) : credentials.length === 0 ? (
          <EmptyState
            icon="key"
            title="还没有保存的凭证"
            text="生成或导入 SSH 密钥后，可以保存为凭证供连接使用。"
          />
        ) : (
          <div className="keys-list">
            {credentials.map((cred) => (
              <div className="keys-row" key={cred.id}>
                <div className="keys-row__body">
                  <div className="keys-row__title">
                    <span className="keys-row__name">{cred.name}</span>
                    {cred.privateKey ? (
                      <Badge tone="accent">含私钥</Badge>
                    ) : (
                      <Badge tone="default">无 — 密码凭证</Badge>
                    )}
                  </div>
                  <div className="keys-row__meta">
                    用户名：{cred.username ? cred.username : '（未设置）'}
                  </div>
                </div>
                {confirmDeleteId === cred.id ? (
                  <div className="keys-row__actions">
                    <Button
                      size="sm"
                      variant="danger"
                      loading={deletingId === cred.id}
                      onClick={() => void deleteCredential(cred.id)}
                    >
                      确认删除
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={deletingId === cred.id}
                      onClick={() => setConfirmDeleteId(null)}
                    >
                      取消
                    </Button>
                  </div>
                ) : (
                  <IconButton
                    icon="trash"
                    label={`删除凭证 ${cred.name}`}
                    tone="danger"
                    onClick={() => setConfirmDeleteId(cred.id)}
                  />
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* ── 生成 SSH 密钥 ───────────────────────────── */}
      <div className="keys-section">
        <Section>生成 SSH 密钥</Section>
        <p className="keys-hint">
          私钥只在内存中生成并展示，不会自动落盘；保存后会进入本机凭据库（由主密码加密）。
        </p>
        <div className="keys-grid">
          <Field label="密钥类型">
            <Select
              value={keyType}
              onChange={(e) => {
                setKeyType(e.target.value === 'rsa' ? 'rsa' : 'ed25519')
                resetGenerated()
              }}
              options={[
                { value: 'ed25519', label: 'Ed25519（推荐）' },
                { value: 'rsa', label: 'RSA' },
              ]}
            />
          </Field>
          {keyType === 'rsa' ? (
            <Field label="RSA 位数">
              <Select
                value={String(rsaBits)}
                onChange={(e) => {
                  setRsaBits(Number(e.target.value))
                  resetGenerated()
                }}
                options={RSA_BITS_OPTIONS}
              />
            </Field>
          ) : null}
          <Field label="注释" hint="写入公钥行末尾，通常用 user@host 标识">
            <TextInput
              value={comment}
              placeholder="例如：alice@laptop"
              onChange={(e) => setComment(e.target.value)}
            />
          </Field>
          <Field label="用户名" hint="使用该密钥登录远端时的用户名（可留空）">
            <TextInput
              value={genUsername}
              placeholder="例如：root / deploy"
              onChange={(e) => setGenUsername(e.target.value)}
            />
          </Field>
          <Field label="凭证名称" hint="保存为凭证时显示的名称">
            <TextInput
              value={genName}
              placeholder="例如：生产环境部署密钥"
              onChange={(e) => setGenName(e.target.value)}
            />
          </Field>
        </div>

        {genError ? <Banner tone="error">{genError}</Banner> : null}

        <div className="keys-actions">
          <Button
            variant="primary"
            icon="key"
            loading={generating}
            onClick={() => void generate()}
          >
            生成密钥
          </Button>
        </div>

        {generated ? (
          <div className="keys-result">
            <div className="keys-result__head">
              <Badge tone="ok">{generated.type === 'rsa' ? 'RSA' : 'Ed25519'}</Badge>
              <code className="keys-fingerprint">{generated.fingerprint}</code>
            </div>

            <Field label="公钥（可粘贴到远端 ~/.ssh/authorized_keys）">
              <div className="keys-keybox">
                <pre className="keys-pre">{generated.publicKey}</pre>
                <div className="keys-keybox__actions">
                  <IconButton
                    icon="copy"
                    label="复制公钥"
                    onClick={() => void copy(generated.publicKey, '公钥已复制')}
                  />
                </div>
              </div>
            </Field>

            <Field
              label="私钥"
              aside={<Switch checked={showPrivate} onChange={setShowPrivate} label="显示私钥" />}
              hint="妥善保管私钥；保存后本应用不会再次展示其明文。"
            >
              <div className="keys-keybox">
                <pre className="keys-pre">
                  {showPrivate
                    ? generated.privateKey
                    : '•••••••• 私钥已隐藏，打开「显示私钥」后可见 ••••••••'}
                </pre>
                <div className="keys-keybox__actions">
                  <IconButton
                    icon="copy"
                    label="复制私钥"
                    onClick={() => void copy(generated.privateKey, '私钥已复制')}
                  />
                </div>
              </div>
            </Field>

            <div className="keys-actions">
              <Button
                variant="primary"
                icon="check"
                loading={savingGenerated}
                disabled={!genName.trim() || savedFingerprint === generated.fingerprint}
                onClick={() => void saveGenerated()}
              >
                {savedFingerprint === generated.fingerprint ? '已保存为凭证' : '保存为 SSH 凭证'}
              </Button>
              {savedFingerprint === generated.fingerprint ? <Badge tone="ok">已保存</Badge> : null}
            </div>
          </div>
        ) : null}
      </div>

      {/* ── 导入私钥 ───────────────────────────────── */}
      <div className="keys-section">
        <Section>导入 SSH 私钥</Section>
        <div className="keys-grid">
          <Field label="凭证名称" required>
            <TextInput
              value={importName}
              placeholder="例如：运维跳板机私钥"
              onChange={(e) => {
                setImportName(e.target.value)
                setImportError(null)
              }}
            />
          </Field>
          <Field label="用户名" hint="可留空">
            <TextInput
              value={importUsername}
              placeholder="例如：deploy"
              onChange={(e) => setImportUsername(e.target.value)}
            />
          </Field>
          <Field
            label="私钥口令（可选）"
            hint="私钥未加密时留空；这里不是远端登录密码"
            className="keys-grid__full"
          >
            <TextInput
              type="password"
              autoComplete="off"
              value={importPassphrase}
              placeholder="解密私钥的口令"
              onChange={(e) => setImportPassphrase(e.target.value)}
            />
          </Field>
        </div>
        <Field label="私钥内容" required hint="支持 PEM 与 OpenSSH 格式私钥文本">
          <TextArea
            mono
            rows={7}
            value={importKey}
            placeholder={'-----BEGIN OPENSSH PRIVATE KEY-----\n...\n-----END OPENSSH PRIVATE KEY-----'}
            onChange={(e) => {
              setImportKey(e.target.value)
              setImportError(null)
            }}
          />
        </Field>
        {importError ? <Banner tone="error">{importError}</Banner> : null}
        <div className="keys-actions">
          <Button
            variant="primary"
            icon="upload"
            loading={importing}
            onClick={() => void saveImported()}
          >
            保存为凭证
          </Button>
        </div>
      </div>

      {/* ── 已知主机指纹 ───────────────────────────── */}
      <div className="keys-section">
        <Section
          right={
            <IconButton
              icon="refresh"
              label="刷新已知主机"
              onClick={() => void loadKnownHosts()}
            />
          }
        >
          已知主机指纹
        </Section>

        {hostError ? (
          <Banner
            tone="error"
            actions={
              <Button
                size="sm"
                variant="outline"
                icon="refresh"
                onClick={() => void loadKnownHosts()}
              >
                重试
              </Button>
            }
          >
            读取已知主机失败：{hostError}
          </Banner>
        ) : null}

        {hosts === null ? (
          hostError ? null : <Loading text="读取已知主机…" />
        ) : hosts.length === 0 ? (
          <EmptyState
            icon="shield"
            title="暂无已记住的主机"
            text="首次连接并确认主机指纹后，会显示在这里。"
          />
        ) : (
          <div className="keys-list">
            {hosts.map((entry) => {
              const rowKey = `${entry.host}:${entry.port}`
              return (
                <div className="keys-row" key={rowKey}>
                  <div className="keys-row__body">
                    <div className="keys-row__title">
                      <span className="keys-row__name keys-mono">
                        {entry.host}:{entry.port}
                      </span>
                    </div>
                    <div className="keys-row__meta keys-mono">{entry.fingerprint}</div>
                  </div>
                  <Button
                    size="sm"
                    variant="outline"
                    icon="trash"
                    loading={forgetting === rowKey}
                    onClick={() => void forgetHost(entry)}
                  >
                    忘记
                  </Button>
                </div>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}

export default KeyManagerPanel
