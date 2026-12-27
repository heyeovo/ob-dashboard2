'use client'
import type { CcMcpConfig, CcBuiltInMcpServer } from '@/app/lib/ccMcpTypes'
import { effectiveMcp } from '@/app/lib/windowMcp'
import BodyPortal from '@/app/components/BodyPortal'
import Link from 'next/link'
import { WorkGrants } from './WorkGrants'
import { useEffect, useState } from 'react'
import type { RecallMode } from '@/app/lib/recallMode'
import type { CcEngine, CcProUsage, CcSessionStats } from './types'
import { MODE_HINT, MODE_LABEL, type CcMode } from '@/app/lib/ccModes'
import { seg, windowHint } from './windowChoices'
import {
  EFFORT_OPTIONS,
  modelLabel,
  modelsFor,
  type CcUpstreamConfig,
  type CcUpstreamPick,
} from './upstream'
import type { CcWebSettings } from './webSettings'
import CcContextAnalysis from './CcContextAnalysis'
import CcContextGc from './CcContextGc'
import CcAgentWakeSettings from './CcAgentWakeSettings'
import CcRollingContext from './CcRollingContext'
import { gptConnectionErrorNote, gptConnectionLabel } from './gptConnectionUi'
import type { useGptConnection } from './useGptConnection'

// 「本窗口设置」弹窗（5.2）。只管**这一个对话**。
//
// 壳跟协作者设置同一套（cc-modal-scrim + cc-modal），居中弹出。里面的样式用 Tailwind
// 直接写 —— 不新造 class，省得 globals.css 没重编译时整个散架。
//
// 三档待遇，界面上必须写清楚，不然用户会以为点了就生效：
//   · 模型 / 力度 / 深度思考 —— 当场生效（换模型会把 prompt cache 清掉）
//   · cc 的订阅 / 中转站 —— 同一 Dashboard 窗口内切换独立 Claude session
//   · selfhost 的中转站 —— 每轮重新直连，保存到 Haven 后下一句生效
//
// ⚠️ 中转站的 token 不下发到浏览器，这里只显示名字。要改去「上游模型」页。

function fmtCost(usd: number) {
  if (!usd) return '$0'
  if (usd < 0.01) return `$${usd.toFixed(4)}`
  return `$${usd.toFixed(2)}`
}

type Props = {
  sessionId: string
  /** 只读显示；改名在对话列表 */
  sessionTitle?: string
  personaId: string
  stats: CcSessionStats
  /** 界面上这一窗的总字数（消息正文加起来） */
  totalChars: number
  conversationText: string
  /** 当前协作者实际启用的基础提示词、定位、模块与固定事实。 */
  systemPromptText: string
  /** 最后一轮实际使用的上游；没有已完成轮次时由页面回退到当前选择。 */
  activeProvider: string
  activeModel: string
  /** 最后一轮实际上下文；cc 没有历史元数据时由页面回退到进程 stats。 */
  contextTokens: number
  contextMaxTokens: number
  upstream: CcUpstreamConfig
  pick: CcUpstreamPick
  proUsage: CcProUsage | null
  onRefreshProUsage: () => void
  onPick: (next: Partial<CcUpstreamPick>) => void
  web: CcWebSettings
  onWebChange: (next: Partial<CcWebSettings>) => void
  onSaveWebDefaults: () => void
  webSaving: boolean
  engine: CcEngine
  onEngineChange: (engine: CcEngine) => void
  engineDisabled: boolean
  isRemote: boolean | null
  gptModel: string
  gptEffort?: string
  gptContextEstimated?: boolean
  gptModelSaving: boolean
  gptAccount: ReturnType<typeof useGptConnection>
  onGptModelSave: (model: string) => void
  onGptEffortSave?: (effort: string) => void
  mode: CcMode
  onModeChange: (next: CcMode) => void
  modeLocked: boolean
  providerLocked: boolean
  webLocked: boolean
  note: string
  onCompact: () => Promise<{ ok: boolean; compacted: boolean; error: string }>
  onHandoff: () => void
  onClose: () => void
}

/** 23400 → 23.4k */
function fmtK(n: number) {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1)}M`
  if (n >= 1000) return `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}k`
  return String(n)
}

function fmtCache(ms: number) {
  if (ms <= 0) return ''
  const minutes = Math.ceil(ms / 60_000)
  return minutes >= 60 ? `${Math.ceil(minutes / 60)}h` : `${minutes}m`
}

const ROW = 'flex items-center justify-between gap-3 py-1.5 text-meta'
const KEY = 'shrink-0 text-[var(--color-text-tertiary)]'
const VAL = 'truncate text-right text-[var(--color-text-secondary)]'
const LABEL = 'mb-1.5 text-meta text-[var(--color-text-disabled)]'
const HINT = 'mb-2 text-2xs leading-relaxed text-[var(--color-text-disabled)]'
const SELECT =
  'w-full rounded-[var(--radius-md)] border border-[var(--color-border)] bg-[var(--color-surface)] px-2.5 py-1.5 text-meta text-[var(--color-text-secondary)]'

export default function CcWindowSettings({
  sessionId,
  sessionTitle,
  personaId,
  stats,
  totalChars,
  conversationText,
  systemPromptText,
  activeProvider,
  activeModel,
  contextTokens,
  contextMaxTokens,
  upstream,
  pick,
  proUsage,
  onRefreshProUsage,
  onPick,
  web,
  onWebChange,
  onSaveWebDefaults,
  webSaving,
  engine,
  onEngineChange,
  engineDisabled,
  isRemote,
  gptModel,
  gptEffort = '',
  gptContextEstimated = true,
  gptModelSaving,
  gptAccount,
  onGptModelSave,
  onGptEffortSave,
  mode,
  onModeChange,
  modeLocked,
  providerLocked,
  webLocked,
  note,
  onCompact,
  onHandoff,
  onClose,
}: Props) {
  const [mcpConfig, setMcpConfig] = useState<CcMcpConfig | null>(null)
  const [mcpBuiltIns, setMcpBuiltIns] = useState<CcBuiltInMcpServer[]>([])
  const [mcpOverrides, setMcpOverrides] = useState<Record<string, boolean>>({})
  const [mcpVersion, setMcpVersion] = useState<number>()
  const [mcpSaving, setMcpSaving] = useState(false)
  const [mcpNote, setMcpNote] = useState('')
  useEffect(() => {
    let live = true
    setMcpConfig(null)
    void Promise.all([
      fetch('/api/cc-mcp', { cache: 'no-store' }).then(response => response.json()),
      fetch(`/api/cc-turns?session_id=${encodeURIComponent(sessionId)}&limit=1`, { cache: 'no-store' }).then(response => response.json()),
    ]).then(([global, window]) => {
      if (!live) return
      if (!global.ok || !window.ok) throw new Error(global.error || window.error || '读取 MCP 设置失败')
      setMcpConfig(global.config)
      setMcpBuiltIns(global.builtIn || [])
      setMcpOverrides(window.session?.mcp_overrides || {})
      setMcpVersion(window.session?.state_version)
    }).catch(error => { if (live) setMcpNote(error.message) })
    return () => { live = false }
  }, [sessionId])
  const saveMcpOverrides = async (next: Record<string, boolean>) => {
    if (mcpSaving) return
    setMcpSaving(true)
    setMcpNote('')
    try {
      const response = await fetch('/api/cc-turns', {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ session_id: sessionId, persona_id: personaId, mcp_overrides: next, expected_state_version: mcpVersion }),
      })
      const payload = await response.json()
      if (!response.ok || !payload.ok) {
        // A concurrent settings edit must not overwrite a newer window snapshot.
        const fresh = await fetch(`/api/cc-turns?session_id=${encodeURIComponent(sessionId)}&limit=1`, { cache: 'no-store' }).then(response => response.json())
        if (fresh.ok) { setMcpOverrides(fresh.session?.mcp_overrides || {}); setMcpVersion(fresh.session?.state_version) }
        throw new Error(payload.error || '保存失败，请重试')
      }
      setMcpOverrides(payload.session.mcp_overrides || {})
      setMcpVersion(payload.session.state_version)
      setMcpNote('已保存，下一轮生效')
    } catch (error) { setMcpNote(error instanceof Error ? error.message : '保存失败') }
    finally { setMcpSaving(false) }
  }
  const [compactNote, setCompactNote] = useState('')
  const [recallMode, setRecallMode] = useState<RecallMode>('')
  const [recallLoading, setRecallLoading] = useState(true)
  const [recallSaving, setRecallSaving] = useState(false)
  const [recallNote, setRecallNote] = useState('')
  const [activeTab, setActiveTab] = useState<'session' | 'rolling' | 'context' | 'gc' | 'wake' | 'mcp'>('session')
  useEffect(() => {
    if (!sessionId) return
    let live = true
    void fetch(`/api/cc-turns?session_id=${encodeURIComponent(sessionId)}&limit=1`, { cache: 'no-store' })
      .then(response => response.json())
      .then(payload => {
        if (!live) return
        if (payload?.ok !== true) throw new Error(String(payload?.error || '读取失败'))
        const value = payload?.session?.recall_mode
        setRecallMode(value === 'on' || value === 'off' ? value : '')
      })
      .catch(() => { if (live) setRecallNote('读取注入记忆设置失败') })
      .finally(() => { if (live) setRecallLoading(false) })
    return () => { live = false }
  }, [sessionId])
  const saveRecallMode = async (next: RecallMode) => {
    if (recallLoading || recallSaving || !sessionId || !personaId || next === recallMode) return
    setRecallSaving(true)
    setRecallNote('')
    try {
      const response = await fetch('/api/cc-turns', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ session_id: sessionId, persona_id: personaId, recall_mode: next }),
      })
      const payload = await response.json()
      if (!response.ok || payload?.ok !== true) throw new Error(String(payload?.error || '保存失败'))
      setRecallMode(next)
      setRecallNote('下一轮生效')
    } catch (error) {
      setRecallNote(error instanceof Error ? error.message : '保存失败')
    } finally {
      setRecallSaving(false)
    }
  }
  const models = modelsFor(upstream, pick.kind, pick.providerId)
  const isGpt = engine === 'gpt_subscription'
  const gptModels = gptAccount.models?.ok ? gptAccount.models.models : []
  const gptConnection = gptAccount.connection?.ok ? gptAccount.connection : null
  const gptConnectionError = gptAccount.connection && (!gptAccount.connection.ok || gptAccount.connection.error)
    ? gptAccount.connection.error : null
  useEffect(() => { if (isGpt) void gptAccount.reload() }, [isGpt, gptAccount.reload])
  const shownActiveModel = modelLabel(activeModel, models, pick.kind)
  const activeUpstream = [activeProvider, shownActiveModel].filter(Boolean).join(' · ')
  const recent = stats.recentCostUsd || []
  const recentSum = recent.reduce((a, b) => a + b, 0)
  const cacheSystem = fmtCache(stats.cacheSystemRemainingMs)
  const cacheSession = fmtCache(stats.cacheRemainingMs)
  // 订阅侧不按量计费，SDK 报的那个数字对用户没意义 —— 直接显示 $0（用户拍板的）。
  const subscription = pick.kind === 'subscription'
  const usageRows = [
    ['5 小时', proUsage?.fiveHour],
    ['本周', proUsage?.sevenDay],
  ] as const
  const snapshot = stats.contextSnapshot
  const shownContextTokens = snapshot?.totalTokens || contextTokens
  const shownContextMax = snapshot?.maxTokens || contextMaxTokens
  const contextPercent = shownContextMax > 0 ? shownContextTokens / shownContextMax * 100 : 0
  const contextState = contextPercent >= 90
    ? '建议本轮结束后换窗'
    : contextPercent >= 80
      ? '请准备换窗'
      : '正常'
  const contextStale = Boolean(
    snapshot?.model && shownActiveModel && modelLabel(snapshot.model, models, pick.kind) !== shownActiveModel,
  )
  const laneId = pick.kind === 'subscription' ? 'subscription' : `api:${pick.providerId || 'default'}`

  const requestCompact = async () => {
    if (!window.confirm('手动压缩会调用模型生成摘要并消耗一次用量。压缩后原对话仍保存在 Haven，但 CC 当前窗口会改用摘要继续。确定现在压缩吗？')) return
    setCompactNote('正在压缩…')
    const result = await onCompact()
    setCompactNote(result.ok && result.compacted ? '压缩完成' : result.error || '没有发生压缩')
  }

  return (
    <BodyPortal><div className="cc-modal-scrim fixed inset-0 z-50 flex items-center justify-center p-4">
      <button type="button" aria-label="关闭" onClick={onClose} className="absolute inset-0" />
      <div
        className="cc-modal relative flex h-[86vh] w-full max-w-sm flex-col"
        role="dialog"
        aria-label="本窗口设置"
      >
        {/* 头 */}
        <div className="flex items-center gap-3 border-b border-[var(--color-border-light)] px-5 py-3.5">
          <div className="min-w-0">
            <div className="text-note font-medium text-[var(--color-text-heading)]">本窗口设置</div>
            <div className="mt-0.5 text-meta text-[var(--color-text-disabled)]">{activeTab === 'wake' ? '唤醒安排仅本窗口生效，提示词按引擎共享' : '只影响这一个对话'}</div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="ml-auto text-meta text-[var(--color-text-tertiary)] hover:text-[var(--color-text-secondary)]"
          >
            关闭
          </button>
        </div>

        <div className="no-scrollbar flex gap-2 overflow-x-auto border-b border-[var(--color-border-light)] px-5 py-2">
          {([
            ['session', '会话信息'],
            ['rolling', '上下文拼接'],
            ['context', 'Context 分析'],
            ['gc', '窗口减负'],
            ['wake', '主动唤醒'],
            ['mcp', 'MCP'],
          ] as const).map(([tab, label]) => (
            <button
              key={tab}
              type="button"
              onClick={() => setActiveTab(tab)}
              className={`shrink-0 rounded-full px-3 py-1.5 text-meta transition-colors ${
                activeTab === tab
                  ? 'bg-[var(--color-primary-muted)] text-[var(--color-primary)]'
                  : 'text-[var(--color-text-tertiary)] hover:text-[var(--color-text-secondary)]'
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="no-scrollbar flex-1 overflow-y-auto px-5 py-4">
          {engine === 'gpt_subscription' && activeTab !== 'session' && activeTab !== 'rolling' && activeTab !== 'mcp' && activeTab !== 'wake' ? (
            <p className={HINT}>GPT 首版不支持此项 CC 能力。原设置保留，切回 CC 后可查看。</p>
          ) : activeTab === 'mcp' ? (
            <div className="space-y-3">
              <p className={HINT}>只列出全局已开启的 MCP。未单独设置时跟随「默认带上」。</p>
              {mcpConfig ? [
                ...mcpConfig.servers.filter(server => server.enabled).map(server => ({ ...server, defaultValue: server.defaultInWindows !== false })),
                ...mcpBuiltIns.filter(server => server.enabled && server.name !== 'ombre_agent_wake').map(server => ({ ...server, defaultValue: mcpConfig.builtInDefaults?.[server.name] !== false })),
              ].map(server => (
                <div key={server.name} className="border-b border-[var(--color-border-light)] pb-3">
                  <label className="flex min-h-11 items-center justify-between gap-3 text-sm text-[var(--color-text-secondary)]">
                    {server.label}
                    <input type="checkbox" checked={effectiveMcp(true, server.defaultValue, mcpOverrides[server.name])} disabled={mcpSaving} onChange={event => void saveMcpOverrides({ ...mcpOverrides, [server.name]: event.target.checked })} aria-label={`${server.label} 本窗口开启`} />
                  </label>
                  <div className="flex items-center justify-between gap-3 text-xs text-[var(--color-text-tertiary)]">
                    <span>{mcpOverrides[server.name] === undefined ? '跟随默认' : '本窗口已单独设置'}</span>
                    {mcpOverrides[server.name] !== undefined && <button type="button" disabled={mcpSaving} className="min-h-11 text-[var(--color-primary)]" onClick={() => { const next = { ...mcpOverrides }; delete next[server.name]; void saveMcpOverrides(next) }}>恢复默认</button>}
                  </div>
                </div>
              )) : <p className={HINT}>{mcpNote || '读取中…'}</p>}
              <button type="button" className="min-h-11 text-xs text-[var(--color-primary)]" disabled={!mcpConfig || mcpSaving || !Object.keys(mcpOverrides).length} onClick={() => void saveMcpOverrides({})}>恢复全部跟随默认</button>
              <p className={HINT} role="status">{mcpNote}</p>
              <p className={HINT}>切换后本窗口下一轮会整段重写一次缓存</p>
            </div>
          ) : isGpt && mode === 'work' && activeTab === 'rolling' ? (
            <p className={HINT}>工作上下文与工具历史由独立运行时持久保存；退出页面后可接回原工作。</p>
          ) : activeTab === 'rolling' ? (
            <CcRollingContext sessionId={sessionId} personaId={personaId} busy={stats.busy} />
          ) : activeTab === 'context' ? (
            <CcContextAnalysis
              sessionId={sessionId}
              systemPromptText={systemPromptText}
              conversationText={conversationText}
              actualTokens={shownContextTokens}
              maxTokens={shownContextMax}
              web={web}
              cred={pick.kind}
              providerId={pick.providerId}
              live={stats.live}
              busy={stats.busy}
            />
          ) : activeTab === 'gc' ? (
            <CcContextGc sessionId={sessionId} laneId={laneId} busy={stats.busy} />
          ) : activeTab === 'wake' ? (
            isGpt && mode === 'work' ? <p className={HINT}>GPT 工作窗口只在前台执行，不启用主动唤醒。</p> : <CcAgentWakeSettings key={isGpt ? 'gpt_subscription' : laneId} sessionId={sessionId}
              laneId={isGpt ? 'gpt_subscription' : laneId} busy={stats.busy} isGpt={isGpt} />
          ) : (
          <>
          {/* ── 只读信息 ── */}
          {isGpt && mode === 'work' && sessionId ? <WorkGrants key={sessionId} sessionId={sessionId} /> : null}
          <div className="mb-1">
            <div className={ROW}>
              <span className={KEY}>窗口名</span>
              <span className={`${VAL} truncate`}>{sessionTitle || '新对话'}</span>
            </div>
            <div className={ROW}>
              <span className={KEY}>会话 id</span>
              <code className={`${VAL} font-mono text-2xs`}>{sessionId || '—'}</code>
            </div>
            <div className={ROW}>
              <span className={KEY}>轮次 / 字数</span>
              <span className={VAL}>
                {stats.turnCount} 轮 · {totalChars.toLocaleString()} 字
              </span>
            </div>
            {/* 下面这两行手机端顶栏放不下，只在这里看得到 */}
            {activeUpstream ? (
              <div className={ROW}>
                <span className={KEY}>正在用</span>
                <span className={`${VAL} font-mono text-2xs`} title={activeUpstream}>
                  {activeUpstream}
                </span>
              </div>
            ) : null}
            {engine !== 'gpt_subscription' ? <><div className={ROW}>
              <span className={KEY}>{shownContextTokens > 0 ? (stats.live ? '当前窗口 Context' : '上次模型调用 Context') : 'Context'}</span>
              <span className={VAL}>
                {shownContextTokens > 0 ? (
                  <>
                    {fmtK(shownContextTokens)}
                    {shownContextMax > 0 ? ` / ${fmtK(shownContextMax)} · ${contextPercent.toFixed(0)}%` : ''}
                  </>
                ) : '待确认'}
              </span>
            </div>
            {shownContextTokens > 0 ? (
                <div className={`${HINT} text-right`}>
                  {contextStale ? '刚换模型，等待下一次模型调用确认' : contextState}
                  {shownContextMax > 0 ? ` · 约剩 ${fmtK(Math.max(0, shownContextMax - shownContextTokens))}` : ''}
                </div>
            ) : null}
            {stats.lastCompaction ? (
              <div className={ROW}>
                <span className={KEY}>压缩状态</span>
                <span className={VAL}>
                  {stats.lastCompaction.trigger === 'manual' ? '上次手动' : '上次自动'} · {fmtK(stats.lastCompaction.preTokens)} → {stats.lastCompaction.postTokens == null ? '未知' : fmtK(stats.lastCompaction.postTokens)}
                  {stats.compactionCount > 1 ? ` · 共 ${stats.compactionCount} 次` : ''}
                </span>
              </div>
            ) : null}
            <div className={ROW}>
              <span className={KEY}>Prompt cache</span>
              <span className={VAL}>
                {stats.cacheRefreshedAt
                  ? cacheSystem
                  ? `系统约 ${cacheSystem} · ${cacheSession ? `会话约 ${cacheSession}` : '会话已过期'}`
                  : '已过期'
                  : '待确认'}
              </span>
            </div>
            <div className={ROW}>
              <span className={KEY}>本轮花费</span>
              <span className={VAL}>
                {subscription ? '$0（订阅）' : fmtCost(recent[recent.length - 1] || 0)}
              </span>
            </div>
            <div className={ROW}>
              <span className={KEY}>近 {recent.length} 轮累计</span>
              <span className={VAL}>{subscription ? '$0（订阅）' : fmtCost(recentSum)}</span>
            </div>
            </> : <>
              <div className={ROW}>
                <span className={KEY}>上次模型调用 Context{shownContextTokens > 0 && gptContextEstimated ? '（估算）' : ''}</span>
                <span className={VAL}>{shownContextTokens > 0 ? <>
                  {fmtK(shownContextTokens)}{shownContextMax > 0 ? ` / ${fmtK(shownContextMax)} · ${contextPercent.toFixed(0)}%` : ''}
                </> : '等待模型调用确认'}</span>
              </div>
              <div className={`${HINT} text-right`}>
                {shownContextMax > 0 ? `${contextState} · 约剩 ${fmtK(Math.max(0, shownContextMax - shownContextTokens))}` : '模型容量尚未取得，不估造占比'}
              </div>
              <p className={HINT}>容量包含输入与回复，请提前换窗；不会自动裁剪或压缩历史。缓存 token 也计入上下文。</p>
            </>}
          </div>

          {engine === 'cc' || isGpt ? (
            <>
              <div className="my-3.5 h-px bg-[var(--color-border-light)]" />
              <div className={LABEL}>模式</div>
              <div className="mb-2 flex gap-1.5">
                {(['chat', 'work'] as const).map(nextMode => (
                  <button
                    key={nextMode}
                    type="button"
                    disabled={modeLocked}
                    className={seg(mode === nextMode)}
                    onClick={() => onModeChange(nextMode)}
                  >
                    {MODE_LABEL[nextMode]}
                  </button>
                ))}
              </div>
              <div className={HINT}>
                {modeLocked ? '这个窗口已开始对话；如需换模式，请新建窗口。' : isGpt ? windowHint(engine, mode) : MODE_HINT[mode]}
              </div>
            </>
          ) : null}

          <div className="my-3.5 h-px bg-[var(--color-border-light)]" />
          <div className={LABEL}>注入 OB 记忆</div>
          <div className="mb-2 flex gap-1.5">
            {([['', `跟随模式（现在：${mode === 'chat' ? '开' : '关'}）`], ['on', '开'], ['off', '关']] as const).map(([value, label]) => (
              <button key={value} type="button" disabled={recallLoading || recallSaving} className={seg(recallMode === value)} onClick={() => void saveRecallMode(value)}>{label}</button>
            ))}
          </div>
          <div className={HINT}>{recallNote || '修改后下一轮生效'}</div>

          <div className="my-3.5 h-px bg-[var(--color-border-light)]" />
          <div className={LABEL}>引擎</div>
          <div className="mb-3 flex gap-1.5">
            {(['cc', 'selfhost', 'gpt_subscription'] as const).map(nextEngine => (
              <button key={nextEngine} type="button" disabled={engineDisabled || (isRemote === true && nextEngine === 'cc')}
                onClick={() => onEngineChange(nextEngine)} className={seg(engine === nextEngine)}>
                {nextEngine === 'cc' ? 'cc' : nextEngine === 'selfhost' ? '自建' : 'GPT'}
              </button>
            ))}
          </div>

          {isGpt ? <div className={HINT}>
            <div className="flex flex-wrap items-center justify-between gap-x-3">
              <span role="status">{gptConnectionLabel(gptAccount.connection, gptAccount.loading)} · 额度未知</span>
              <button type="button" disabled={gptAccount.loading} onClick={() => void gptAccount.reload()}
                className="min-h-11 text-xs text-[var(--color-primary)] disabled:opacity-50">刷新</button>
            </div>
            {gptConnectionError ? <p role="alert">{gptConnectionErrorNote(gptConnectionError)}</p>
              : gptConnection && !gptConnection.configured ? <p>请先由管理员完成服务器授权配置。</p>
                : gptConnection?.status === 'disconnected' || gptConnection?.status === 'reauth_required'
                  ? <p>请在电脑专用管理工具登录，再通过 SSH 安全交接；完成后回到这里刷新。手机不能直接完成授权。</p>
                  : gptConnection && !gptConnection.sharing ? <p>请到 ChatGPT 设置开启订阅共享，再刷新。</p> : null}
            {gptAccount.models && !gptAccount.models.ok ? <p role="alert">{gptConnectionErrorNote(gptAccount.models.error)}</p> : null}
          </div> : null}

          {!isGpt ? <>

          {engine === 'cc' && mode === 'work' ? (
            <div className="mb-3 rounded-[var(--radius-md)] border border-[var(--color-pending-border)] bg-[var(--color-pending-bg)]/60 p-2.5">
              <div className="mb-1.5 flex items-center justify-between gap-3">
                <span className={KEY}>手动压缩 Context</span>
                <button
                  type="button"
                  disabled={!stats.live || stats.busy || stats.compacting}
                  onClick={() => void requestCompact()}
                  className="rounded-full border border-[var(--color-pending-border)] bg-[var(--color-surface)] px-2.5 py-1 text-2xs text-[var(--color-pending)] disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {stats.compacting ? '压缩中…' : '立即压缩'}
                </button>
              </div>
              <div className="text-2xs leading-relaxed text-[var(--color-pending)]/70">
                仅复用当前在线且空闲的 CC 工作会话；不会唤醒已回收会话。会额外调用一次模型生成摘要。
              </div>
              {compactNote ? <div className="mt-1 text-2xs text-[var(--color-pending)]">{compactNote}</div> : null}
            </div>
          ) : null}

          {/* ── 供应商：左订阅 / 右 api 中转站 ── */}
          <div className="my-3.5 h-px bg-[var(--color-border-light)]" />
          <div className={LABEL}>供应商</div>
          <div className="mb-2 flex gap-1.5">
            <button
              type="button"
              disabled={providerLocked || engine === 'selfhost'}
              className={seg(pick.kind === 'subscription')}
              onClick={() => onPick({ kind: 'subscription', providerId: '' })}
            >
              订阅
            </button>
            <button
              type="button"
              disabled={providerLocked}
              className={seg(pick.kind === 'api')}
              onClick={() =>
                onPick({ kind: 'api', providerId: pick.providerId || upstream.providers[0]?.id || '' })
              }
            >
              api 中转站
            </button>
          </div>

          {pick.kind === 'api' ? (
            upstream.providers.length === 0 ? (
              <div className={HINT}>
                还没配中转站，去{' '}
                <Link href="/settings/upstream" className="underline">
                  上游模型
                </Link>{' '}
                加一个
              </div>
            ) : (
              <select
                className={`${SELECT} mb-2`}
                disabled={providerLocked}
                value={pick.providerId}
                onChange={e => onPick({ providerId: e.target.value })}
              >
                {upstream.providers.map(p => (
                  <option key={p.id} value={p.id}>
                    {p.label}
                  </option>
                ))}
              </select>
            )
          ) : null}

          {providerLocked ? (
            <div className={HINT}>正在回复，结束后才能切换线路。</div>
          ) : engine === 'selfhost' ? (
            <div className={HINT}>自建引擎每轮重新连接；切换中转站后，下一句话立即使用新选择。</div>
          ) : (
            <div className={HINT}>可在同一窗口切换 Pro / API；目标线路会恢复自己的 Claude 会话，并补入中间文字对话。</div>
          )}

          {engine === 'cc' && subscription ? (
            <div className="mb-3 rounded-[var(--radius-md)] border border-[var(--color-border-light)] bg-[var(--color-surface-secondary)] p-2.5">
              <div className="mb-2 flex items-center justify-between gap-2">
                <span className={KEY}>Pro 额度</span>
                <button type="button" onClick={onRefreshProUsage} className="text-2xs text-[var(--color-primary)]">
                  刷新
                </button>
              </div>
              {proUsage?.available ? usageRows.map(([label, window]) => {
                if (!window || window.utilization == null) {
                  return <div key={label} className={HINT}>{label}额度暂不可用</div>
                }
                const used = Math.max(0, Math.min(100, Number(window?.utilization || 0)))
                const remaining = Math.max(0, 100 - used)
                const reset = window?.resetsAt
                  ? new Date(window.resetsAt).toLocaleString('zh-HK', {
                      timeZone: 'Asia/Hong_Kong', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit',
                    })
                  : '未知'
                return (
                  <div key={label} className="mb-2 last:mb-0">
                    <div className="mb-1 flex justify-between text-2xs text-[var(--color-text-secondary)]">
                      <span>{label}</span><span>剩余 {remaining.toFixed(0)}% · {reset} 重置</span>
                    </div>
                    <div className="h-1.5 overflow-hidden rounded-full bg-[var(--color-border-light)]">
                      <div className="h-full rounded-full bg-[var(--color-primary)]" style={{ width: `${remaining}%` }} />
                    </div>
                  </div>
                )
              }) : (
                <div className={HINT}>{proUsage?.note || '使用 Pro 线路完成一轮后可读取额度'}</div>
              )}
              <div className="mt-1 text-3xs text-[var(--color-text-disabled)]">
                {proUsage?.stale ? '上次读取值 · ' : ''}
                {proUsage?.updatedAt
                  ? `${new Date(proUsage.updatedAt).toLocaleString('zh-HK', { hour12: false })} · `
                  : ''}
                Agent SDK 实验性数据，接口变化时会自动显示不可用
              </div>
            </div>
          ) : null}

          </> : null}

          {/* 复用现有模型入口；GPT 选择后直接保存到 Haven。 */}
          <div className="my-3.5 h-px bg-[var(--color-border-light)]" />
          <div className={LABEL}>模型</div>
          {!isGpt && models.length === 0 ? (
            <div className={HINT}>
              这一侧还没填模型名，去{' '}
              <Link href="/settings/upstream" className="underline">
                上游模型
              </Link>{' '}
              填。现在用默认那个
            </div>
          ) : (
            <select
              aria-label="模型"
              className={`${SELECT} mb-3${isGpt ? ' min-h-11 text-base' : ''}`}
              value={isGpt ? gptModel : pick.model}
              disabled={isGpt ? engineDisabled || gptModelSaving || !gptAccount.ready || !gptModels.length : undefined}
              onChange={e => isGpt ? onGptModelSave(e.target.value) : onPick({ model: e.target.value })}
            >
              {isGpt ? <>
                <option value="" disabled>请选择模型</option>
                {gptModel && !gptModels.some(item => item.slug === gptModel)
                  ? <option value={gptModel} disabled>{gptModel}（当前列表不可用）</option> : null}
                {gptModels.map(item => <option key={item.slug} value={item.slug}>{item.displayName || item.slug}</option>)}
              </> : models.map(m => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </select>
          )}
          {isGpt && gptAccount.models?.ok && !gptModels.length
            ? <p className={HINT}>账号没有返回可用模型，请刷新或检查账号模型权限。</p> : null}
          {isGpt ? <>
            <div className={LABEL}>力度</div>
            <div className="mb-3 flex flex-wrap gap-1">
              {[{ id: '', label: '上游默认' }, ...(gptModels.find(item => item.slug === gptModel)?.reasoningEfforts || [])
                .map(id => ({ id, label: id === 'xhigh' ? 'XHigh' : id[0].toUpperCase() + id.slice(1) }))].map(option => (
                <button key={option.id} type="button" disabled={engineDisabled || gptModelSaving || !gptAccount.ready}
                  className={`${seg(gptEffort === option.id)} px-1 text-meta`}
                  onClick={() => onGptEffortSave?.(option.id)}>{option.label}</button>
              ))}
            </div>
          </> : null}

          {!isGpt ? <>
          <div className={LABEL}>力度</div>
          <div className="mb-3 flex gap-1">
            {EFFORT_OPTIONS.map(o => (
              <button
                key={o.id}
                type="button"
                className={`${seg(pick.effort === o.id)} px-1 text-meta`}
                onClick={() => onPick({ effort: o.id })}
              >
                {o.label}
              </button>
            ))}
          </div>

          <button
            type="button"
            className={`${ROW} w-full`}
            onClick={() => onPick({ thinking: !pick.thinking })}
          >
            <span className={KEY}>深度思考</span>
            <span
              className={`rounded-full px-2 py-0.5 text-2xs ${
                pick.thinking
                  ? 'bg-[var(--color-primary-muted)] text-[var(--color-primary)]'
                  : 'bg-[var(--color-surface-secondary)] text-[var(--color-text-disabled)]'
              }`}
            >
              {pick.thinking ? '开' : '关'}
            </span>
          </button>

          {/* ── 联网工具：首句后锁定；默认值由 Haven 保存 ── */}
          <div className="my-3.5 h-px bg-[var(--color-border-light)]" />
          <div className={LABEL}>联网工具</div>
          <div className="mb-2 grid grid-cols-2 gap-1.5">
            <button
              type="button"
              disabled={webLocked}
              className={seg(web.searchEnabled)}
              onClick={() => onWebChange({ searchEnabled: !web.searchEnabled })}
            >
              Web Search · {web.searchEnabled ? '开' : '关'}
            </button>
            <button
              type="button"
              disabled={webLocked}
              className={seg(web.fetchEnabled)}
              onClick={() => onWebChange({ fetchEnabled: !web.fetchEnabled })}
            >
              Web Fetch · {web.fetchEnabled ? '开' : '关'}
            </button>
          </div>
          {webLocked ? (
            <div className={HINT}>联网工具在会话启动时确定；这一窗已经开口，只能新建或换窗后调整</div>
          ) : null}

          <details className="rounded-[var(--radius-md)] border border-[var(--color-border-light)] px-3 py-2.5">
            <summary className="cursor-pointer text-meta text-[var(--color-text-secondary)]">
              高级选项
            </summary>
            <div className="mt-3 space-y-3">
              <label className="block">
                <span className={LABEL}>每轮最多 Search 次数</span>
                <select
                  className={SELECT}
                  disabled={webLocked || !web.searchEnabled}
                  value={web.maxSearchesPerTurn}
                  onChange={e => onWebChange({ maxSearchesPerTurn: Number(e.target.value) })}
                >
                  {[1, 2, 3, 5, 8, 10].map(value => (
                    <option key={value} value={value}>{value} 次</option>
                  ))}
                </select>
              </label>

              <label className="block">
                <span className={LABEL}>每轮最多 Fetch 网页数</span>
                <select
                  className={SELECT}
                  disabled={webLocked || !web.fetchEnabled}
                  value={web.maxFetchesPerTurn}
                  onChange={e => onWebChange({ maxFetchesPerTurn: Number(e.target.value) })}
                >
                  {[1, 2, 3, 5, 8, 10].map(value => (
                    <option key={value} value={value}>{value} 个</option>
                  ))}
                </select>
              </label>

              <label className="block">
                <span className={LABEL}>单页内容目标上限</span>
                <select
                  className={SELECT}
                  disabled={webLocked || !web.fetchEnabled}
                  value={web.fetchTargetTokens}
                  onChange={e => onWebChange({ fetchTargetTokens: Number(e.target.value) })}
                >
                  {[1000, 2000, 4000, 8000, 16000].map(value => (
                    <option key={value} value={value}>约 {fmtK(value)} tokens</option>
                  ))}
                </select>
                <span className="mt-1 block text-2xs leading-relaxed text-[var(--color-text-disabled)]">
                  这是附加给 Web Fetch 的目标说明，不是 SDK 硬上限；历史保存会另外硬截断。
                </span>
              </label>

              <label className="block">
                <span className={LABEL}>最多展示来源数</span>
                <select
                  className={SELECT}
                  disabled={webLocked || !web.searchEnabled}
                  value={web.maxDisplayedSources}
                  onChange={e => onWebChange({ maxDisplayedSources: Number(e.target.value) })}
                >
                  {[1, 3, 5, 10, 20].map(value => (
                    <option key={value} value={value}>{value} 条</option>
                  ))}
                </select>
              </label>

              <label className="block">
                <span className={LABEL}>域名范围</span>
                <select
                  className={`${SELECT} mb-2`}
                  disabled={webLocked}
                  value={web.domainMode}
                  onChange={e =>
                    onWebChange({
                      domainMode: e.target.value as CcWebSettings['domainMode'],
                    })
                  }
                >
                  <option value="all">不限制</option>
                  <option value="allow">只允许以下域名</option>
                  <option value="block">禁止以下域名</option>
                </select>
                {web.domainMode !== 'all' ? (
                  <textarea
                    className={`${SELECT} min-h-20 resize-y font-mono text-2xs`}
                    disabled={webLocked}
                    value={web.domains.join('\n')}
                    placeholder={'example.com\ndocs.example.org'}
                    onChange={e =>
                      onWebChange({
                        domains: e.target.value.split(/[\n,]+/).map(item => item.trim()),
                      })
                    }
                  />
                ) : null}
                <span className="mt-1 block text-2xs leading-relaxed text-[var(--color-text-disabled)]">
                  只填域名，不填 https://；同时约束 Search 和 Fetch。
                </span>
              </label>
            </div>
          </details>

          <button
            type="button"
            disabled={webSaving}
            onClick={onSaveWebDefaults}
            className="mt-2 w-full rounded-[var(--radius-md)] border border-[var(--color-border)] py-2 text-meta text-[var(--color-text-secondary)] transition-colors hover:border-[var(--color-primary)]/40 disabled:opacity-50"
          >
            {webSaving ? '保存中…' : '保存为新窗口默认'}
          </button>

          </> : null}
          {note ? <div role="status" className="mt-2 text-2xs leading-relaxed text-[var(--color-primary)]">{note}</div> : null}
          {/* ── 换窗 ── */}
          <div className="my-3.5 h-px bg-[var(--color-border-light)]" />
          <button
            type="button"
            onClick={onHandoff}
            className="w-full rounded-[var(--radius-md)] border border-[var(--color-border)] py-2 text-meta text-[var(--color-text-secondary)] transition-colors hover:border-[var(--color-primary)]/40 hover:text-[var(--color-text-heading)]"
          >
            换窗
          </button>
          </>
          )}
        </div>
      </div>
    </div></BodyPortal>
  )
}
