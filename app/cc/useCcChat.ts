'use client'

import { parseWakeOps } from './wakeDisplay'
import { useGptChat } from './useGptChat'
import { useGptWork } from './useGptWork'
import { readGptModels, useGptConnection } from './useGptConnection'
import { newClaudePick, newGptPick, recentWindowModels, type GptPick } from './windowChoices'
import { gptConnectionLabel } from './gptConnectionUi'
import { loadCcDraftAttachments } from './ccNavMemory'
import { mergeTurnMessages } from './turnRecovery'
import { fetchWithDeploymentRetry, DeploymentRetryTimeout, DEPLOY_RETRY_NOTE, detachedWaitExpired } from './deploymentRetry'
import { useCallback, useEffect, useRef, useState } from 'react'
import type {
  CcAttachment,
  CcCacheSnapshot,
  CcCompactionEvent,
  CcContextSnapshot,
  CcEngine,
  CcMessage,
  CcPermDecided,
  CcPermRequest,
  CcProUsage,
  CcSessionListItem,
  CcSessionStats,
  CcToolEvent,
} from './types'
import { EMPTY_STATS } from './types'
import type { CcMode } from '@/app/lib/ccModes'
import type { CcUpstreamConfig, CcUpstreamPick } from './upstream'
import {
  EMPTY_UPSTREAM,
  modelsFor,
  pickFromConfig,
  providerModelForSdkModel,
  upstreamFromHaven,
} from './upstream'
import type { HandoffPayload } from './CcHandoffDialog'
import { handoffChatTranscript } from '@/app/lib/cc/handoffSnapshot'
import {
  DEFAULT_WEB_SETTINGS,
  normalizeWebSettings,
  type CcWebSettings,
} from './webSettings'
import { loadCcDrafts, saveCcDrafts } from './ccNavMemory'
import {
  ACTIVE_SESSION_KEY,
  closeOpenThinking,
  localId,
  metaOfTurns,
  modeOfTurns,
  newSessionId,
  thinkingDuration,
  turnsToMessages,
  type HavenTurnRow,
} from './ccHistory'
import { consumeSseStream, type SseHandlers } from './ccSseConsumer'
import {
  deliveryFromError,
  effectiveEngine as resolveEffectiveEngine,
  newTurnRequestId,
  normalizeProviderUsage,
  normalizeTurnContext,
  providerSelectionLocked,
} from './engineRouting'
import { buildDisplaySegments, normalizeDisplaySegments } from '@/app/lib/cc/displaySegments'

// /cc 聊天页的状态与 SSE 消费。UI 组件不碰 fetch，全在这里。
//
// ⚠️ session_id 的角色：前端生成、贯穿全程。它同时是
//   · hook 送去 Haven 召回的分组键
//   · 写回 conversation_turns 的分组键
//   · 会话列表里认的那个 id
// claude code 自己的 session id 在服务端另存（做 resume 用），前端不管。
//
// 9.5 拆出来的两部分：
//   · ccHistory.ts    —— Haven 历史行 → 界面消息的纯转换（测试过的那批）
//   · ccSseConsumer.ts —— SSE 流消费（读流 → 切帧 → 按事件名分发）
// 本文件只管「界面状态」：谁在聊、发了什么、等什么批准、上游选了哪套。

type RetryTurn = {
  assistantId: string
  requestId: string
  expectedLastRoundId: number
  engine: CcEngine
  attachmentIds: string[]
}

type SessionHistorySnapshot = {
  cachedAt: number
  messages: CcMessage[]
  handoffTranscript: string
  historyBeforeId: number | null
  hasEarlierHistory: boolean
  historyTurnCount: number
  mode: CcMode
  dailyReviewEnabled: boolean
  localEnginePreference: CcEngine
  pick: CcUpstreamPick
  ccPick: CcUpstreamPick
  ccRoutePicks: CcRoutePicks
  selfhostPick: CcUpstreamPick
  gptModel: string
  gptEffort: string
  webSettings: CcWebSettings
  promptModuleOverrides: Record<string, boolean>
  credChosen: boolean
  resumeHint: string
  resumeHintLaneId: string
  lastRoundId: number
}

type CcRoutePicks = {
  subscription: CcUpstreamPick
  api: CcUpstreamPick
}

function routePicksFromConfig(config: CcUpstreamConfig): CcRoutePicks {
  const base = pickFromConfig(config)
  const provider = config.providers.find(item => item.id === config.defaultProviderId) || config.providers[0]
  const subscriptionModel = config.defaultKind === 'subscription'
    ? config.defaultModel || config.subscriptionModels[0] || ''
    : config.subscriptionModels[0] || ''
  const apiModel = config.defaultKind === 'api'
    ? config.defaultModel || provider?.models[0] || ''
    : provider?.models[0] || ''
  return {
    subscription: { ...base, kind: 'subscription', providerId: '', model: subscriptionModel },
    api: { ...base, kind: 'api', providerId: provider?.id || '', model: apiModel },
  }
}

function laneIdForPick(pick: CcUpstreamPick): string {
  return pick.kind === 'subscription' ? 'subscription' : `api:${pick.providerId || 'default'}`
}

const INITIAL_HISTORY_LIMIT = 50
const SESSION_PAGE_SIZE = 60
const SESSION_HISTORY_CACHE_TTL_MS = 60_000
const MAX_CACHED_SESSIONS = 5
const APPROVAL_RETRY = '审批仍待处理，请重试。'
const APPROVAL_UNCONFIRMED = '暂时无法确认审批状态，请恢复连接后重试。'
// 放在模块里而不是组件 ref：切到别的 Tab 聊天页会卸载，回来时还能先秒显示上次的消息再后台补新。
const sessionHistoryCache = new Map<string, SessionHistorySnapshot>()

function rememberSessionHistory(
  cache: Map<string, SessionHistorySnapshot>,
  sessionId: string,
  snapshot: SessionHistorySnapshot,
) {
  cache.delete(sessionId)
  cache.set(sessionId, snapshot)
  while (cache.size > MAX_CACHED_SESSIONS) {
    const oldestSessionId = cache.keys().next().value
    if (!oldestSessionId) break
    cache.delete(oldestSessionId)
  }
}

export function requestedCcSessionId(search: string): string {
  const value = new URLSearchParams(search).get('session_id')?.trim() || ''
  return value && value.length <= 200 ? value : ''
}

function replaceGptHandoffLink(nextId: string | null, previousId: string) {
  const state = window.history.state
  const url = new URL(window.location.href)
  if (!nextId && (state?.gptHandoffSessionId !== previousId || requestedCcSessionId(url.search) !== previousId)) return
  if (nextId) url.searchParams.set('session_id', nextId)
  else url.searchParams.delete('session_id')
  window.history.replaceState({ ...state, gptHandoffSessionId: nextId }, '', url)
}

export function useCcChat(personaId = '', isRemote: boolean | null = false) {
  const [sessionId, setSessionId] = useState('')
  const [sessions, setSessions] = useState<CcSessionListItem[]>([])
  const [deletedSessions, setDeletedSessions] = useState<CcSessionListItem[]>([])
  const [deletedSessionsTotal, setDeletedSessionsTotal] = useState(0)
  const [sessionsLoading, setSessionsLoading] = useState(true)
  const [deletedSessionsLoadingMore, setDeletedSessionsLoadingMore] = useState(false)
  const [sessionsTotal, setSessionsTotal] = useState(0)
  const [sessionsLoadingMore, setSessionsLoadingMore] = useState(false)
  // 点过「加载更多」后，定时刷新也按已加载的数量拉，列表不会缩回 60 个
  const loadedSessionCountRef = useRef(SESSION_PAGE_SIZE)
  const [messages, setMessages] = useState<CcMessage[]>([])
  const [handoffTranscript, setHandoffTranscript] = useState('')
  const [isRolling, setIsRolling] = useState(false)
  const [wakeFailure, setWakeFailure] = useState<{ session: string; kind: 'quota' | 'failed' } | null>(null)
  const [historyLoading, setHistoryLoading] = useState(false)
  const [earlierHistoryLoading, setEarlierHistoryLoading] = useState(false)
  const [historyBeforeId, setHistoryBeforeId] = useState<number | null>(null)
  const [hasEarlierHistory, setHasEarlierHistory] = useState(false)
  // 月历跳转后，跳到的那天和最新一段之间会空出几天；消息流靠这份日期清单认出缺口、接着往下补
  const [historyDaysBySession, setHistoryDaysBySession] = useState<Record<string, string[]>>({})
  const [gapDayLoading, setGapDayLoading] = useState('')
  const [draft, setDraft] = useState('')
  const [sending, setSending] = useState(false)
  const [stats, setStats] = useState<CcSessionStats>(EMPTY_STATS)
  const [proUsage, setProUsage] = useState<CcProUsage | null>(null)
  // 读历史时数出来的轮数。进程被回收后 stats.turnCount 归零，用它兜底
  const [historyTurnCount, setHistoryTurnCount] = useState(0)
  const [error, setError] = useState('')
  const [sessionActionNote, setSessionActionNote] = useState('')
  const [localEnginePreference, setLocalEnginePreference] = useState<CcEngine>('cc')
  const [engineSaving, setEngineSaving] = useState(false)
  const [gptModel, setGptModel] = useState('')
  const [gptEffort, setGptEffort] = useState('')
  const [gptModelSaving, setGptModelSaving] = useState(false)
  const [promptModuleOverrides, setPromptModuleOverrides] = useState<Record<string, boolean>>({})
  const [promptModulesSaving, setPromptModulesSaving] = useState(false)
  const promptModuleOverridesRef = useRef<Record<string, boolean>>({})
  const effectiveEngine = resolveEffectiveEngine(isRemote, localEnginePreference)
  const effectiveEngineRef = useRef<CcEngine>(effectiveEngine)
  useEffect(() => {
    effectiveEngineRef.current = effectiveEngine
  }, [effectiveEngine])
  // 第 5 步：正在等点批准的操作。
  // ⚠️ 它的权威副本在服务端队列里 —— 刷新页面 / 换设备打开都靠下面那个轮询拉回来，
  // 不是只靠 SSE 推。SSE 只是让它当场出现。
  const [pending, setPending] = useState<CcPermRequest[]>([])
  const [decided, setDecided] = useState<CcPermDecided[]>([])
  const [autoAllowEdits, setAutoAllowEdits] = useState(false)

  /* ── 5.2：模式 + 上游选择 ── */
  // 闲聊 / 工作。**只在这个会话还没开口之前能改** —— systemPrompt 和 tools 是子进程
  // 启动参数，第一句话一发就定死了。
  const [mode, setMode] = useState<CcMode>('chat')
  const [upstream, setUpstream] = useState<CcUpstreamConfig>(EMPTY_UPSTREAM)
  const [upstreamLoaded, setUpstreamLoaded] = useState(false)
  const upstreamRef = useRef<CcUpstreamConfig>(EMPTY_UPSTREAM)
  // cc 的 provider 是子进程启动参数；selfhost 每轮直连，二者不能共用一份选择状态。
  const initialPick = pickFromConfig(EMPTY_UPSTREAM)
  const [pick, setPick] = useState<CcUpstreamPick>(initialPick)
  const ccPickRef = useRef<CcUpstreamPick>(initialPick)
  const ccRoutePicksRef = useRef<CcRoutePicks>(routePicksFromConfig(EMPTY_UPSTREAM))
  const selfhostPickRef = useRef<CcUpstreamPick>(initialPick)
  const [settingsNote, setSettingsNote] = useState('')
  const [webDefaults, setWebDefaults] = useState<CcWebSettings>(DEFAULT_WEB_SETTINGS)
  const [webDefaultsLoaded, setWebDefaultsLoaded] = useState(false)
  const [webSettings, setWebSettings] = useState<CcWebSettings>(DEFAULT_WEB_SETTINGS)
  const [webSaving, setWebSaving] = useState(false)
  /**
   * 订阅还是 api：是「有人真的定过」还是只是我这边的默认值？
   *
   * ⚠️ 没定过就**不往请求里塞 cred** —— 那样服务端会照协作者自己的 engine 走（4.5b 的行为）。
   * 塞了的话，Haven 里还没配上游的时候，所有协作者都会被拽到 api 那边去。
   */
  const [credChosen, setCredChosen] = useState(false)

  const refreshProUsage = useCallback(async () => {
    if (!sessionId) return
    try {
      const res = await fetch(`/api/cc-pro-usage?session_id=${encodeURIComponent(sessionId)}`, {
        cache: 'no-store',
      })
      const data = await res.json()
      if (res.ok && data.ok && data.usage) setProUsage(data.usage as CcProUsage)
    } catch {
      // 额度是辅助信息，读取失败不能影响聊天。
    }
  }, [sessionId])

  useEffect(() => {
    if (effectiveEngine !== 'cc' || pick.kind !== 'subscription') return
    const initialTimer = window.setTimeout(() => void refreshProUsage(), 0)
    const pollTimer = window.setInterval(() => void refreshProUsage(), 60_000)
    return () => {
      window.clearTimeout(initialTimer)
      window.clearInterval(pollTimer)
    }
  }, [effectiveEngine, pick.kind, refreshProUsage])

  // 草稿分会话保存（切走再回来还在），跟 Polaris 一样
  const draftsRef = useRef<Map<string, string>>(new Map())
  const historyCacheRef = useRef(sessionHistoryCache)
  const historyLoadedAtRef = useRef(0)
  const historyAbortRef = useRef<AbortController | null>(null)
  const abortRef = useRef<AbortController | null>(null)
  const currentSessionRef = useRef(sessionId)
  currentSessionRef.current = sessionId
  const messagesRef = useRef(messages)
  messagesRef.current = messages
  const turnSeqRef = useRef(new Map<string, number>())
  const waitingHavenRef = useRef(new Set<string>())
  const recoveringRef = useRef(false)
  const recoveryTickRef = useRef<() => void>(() => {})
  const lastRoundIdRef = useRef(0)
  const activeTurnRef = useRef<{ assistantId: string; engine: CcEngine } | null>(null)
  const incrementalRefreshRef = useRef(false)
  // 停止请求发过就不要再发 —— interrupt 一次就够，重复发没意义。done/error 到达时复位。
  const stoppingRef = useRef(false)
  // 第 5 条 resume：切回旧会话时从历史最后一轮读出的 cc session id。
  // 进程已丢时随下一句带给服务端接回上下文；服务端有活进程会忽略它。
  const resumeHintRef = useRef('')
  const resumeHintLaneIdRef = useRef('')
  // 5.5 换窗 handoff：首条消息带走的数据。发完即清。
  const handoffRef = useRef<{ sessionId: string; snapshot: HandoffPayload['snapshot'] } | null>(null)
  const gptHandoffAttempt = useRef<{ sourceId: string; settings: string; nextId: string } | null>(null)
  const lastChoices = useRef<{ persona: string; cc?: CcUpstreamPick; gpt?: GptPick }>({ persona: personaId })
  const dailyReviewEnabledRef = useRef(false)
  const gptAccount = useGptConnection(effectiveEngine === 'gpt_subscription')
  const gptReady = gptAccount.ready && Boolean(gptAccount.models?.ok
    && gptAccount.models.models.some(model => model.slug === gptModel))
  useEffect(() => {
    if (lastChoices.current.persona !== personaId) lastChoices.current = { persona: personaId }
    if (historyLoading || engineSaving || gptModelSaving) return
    if (effectiveEngine === 'cc' && credChosen && pick.model) lastChoices.current.cc = pick
    if (effectiveEngine === 'gpt_subscription' && gptReady) lastChoices.current.gpt = { model: gptModel, effort: gptEffort }
  }, [personaId, historyLoading, engineSaving, gptModelSaving, effectiveEngine, credChosen, pick, gptReady, gptModel, gptEffort])

  // 上游配置：进页面拉一次。拉不到就用空配置（引擎层会退回 .env.local）
  useEffect(() => {
    let cancelled = false
    ;(async () => {
      try {
        const res = await fetch('/api/cc-upstream', { cache: 'no-store' })
        const data = await res.json()
        if (cancelled || !data.ok) return
        const config = upstreamFromHaven(data.config as Record<string, unknown>)
        upstreamRef.current = config
        setUpstream(config)
        // 上游配置可能比旧会话历史晚返回；已有窗口选择不能被默认模型覆盖。
        const normalizeLoadedPick = (current: CcUpstreamPick) => {
          const providerId = current.kind === 'api'
            ? current.providerId || config.defaultProviderId || config.providers[0]?.id || ''
            : ''
          const candidates = modelsFor(config, current.kind, providerId)
          const model = current.model
            ? providerModelForSdkModel(current.model, candidates, current.kind)
            : candidates[0] || ''
          return { ...current, providerId, model }
        }
        ccRoutePicksRef.current = {
          subscription: normalizeLoadedPick(ccRoutePicksRef.current.subscription),
          api: normalizeLoadedPick(ccRoutePicksRef.current.api),
        }
        ccPickRef.current = ccRoutePicksRef.current[ccPickRef.current.kind]
        selfhostPickRef.current = normalizeLoadedPick(selfhostPickRef.current)
        if (effectiveEngineRef.current !== 'gpt_subscription') setPick(effectiveEngineRef.current === 'selfhost' ? selfhostPickRef.current : ccPickRef.current)
        // 配过东西（有中转站 / 填过订阅模型）才算「定过」，空配置不抢协作者的 engine
        if (config.providers.length > 0 || config.subscriptionModels.length > 0) setCredChosen(true)
      } catch {
        /* 没配置也能聊，走 .env.local 那条老路 */
      } finally {
        if (!cancelled) setUpstreamLoaded(true)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [])

  // 联网工具默认值单独存 Haven。窗口内修改只改副本，用户明确点保存才覆盖默认值。
  useEffect(() => {
    let cancelled = false
    ;(async () => {
      try {
        const res = await fetch('/api/cc-web-settings', { cache: 'no-store' })
        const data = await res.json()
        if (cancelled || !data.ok) return
        const settings = normalizeWebSettings(data.settings as Record<string, unknown>)
        setWebDefaults(settings)
        setWebSettings(settings)
      } catch {
        /* Haven 暂时不可用时沿用安全默认值，不阻断聊天 */
      } finally {
        if (!cancelled) setWebDefaultsLoaded(true)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [])

  // 首次进页面：开一个新会话 id + 拉会话列表
  // URL 带 session_id（Bark 通知、底栏回到上次的对话）时，不能直接把它设成 sessionId ——
  // 那样历史和本窗配置都不会加载，看起来像个空的新窗口。先占一个新 id，
  // 等上游配置和联网默认值拉回来，再走跟点列表一样的 switchSession（见下方 deepLink effect）。
  // 草稿同时从 localStorage 读回来，sessionId 和 draft 必须同一次提交，
  // 否则下面的持久化 effect 会先拿空草稿把存着的那份覆盖掉。
  const deepLinkSessionRef = useRef('')
  useEffect(() => {
    const requested = requestedCcSessionId(window.location.search)
    const initialSessionId = newSessionId()
    const timer = window.setTimeout(() => {
      draftsRef.current = loadCcDrafts(window.localStorage)
      deepLinkSessionRef.current = requested
      if (requested) setHistoryLoading(true)
      setSessionId(initialSessionId)
      setDraft('')
    }, 0)
    return () => window.clearTimeout(timer)
  }, [])

  // 草稿写进 localStorage：切 Tab、关掉重开都还在；发出去 draft 变空就删掉
  useEffect(() => {
    if (!sessionId) return
    const drafts = draftsRef.current
    drafts.delete(sessionId)
    if (draft) drafts.set(sessionId, draft)
    saveCcDrafts(window.localStorage, drafts)
  }, [sessionId, draft])

  // 工作台靠这个知道现在在聊哪个会话
  useEffect(() => {
    if (!sessionId) return
    try {
      window.localStorage.setItem(ACTIVE_SESSION_KEY, sessionId)
    } catch {
      /* 隐私模式下写不了，工作台会退回「先去聊天页」的空态 */
    }
  }, [sessionId])

  // 会话列表按协作者隔离：只显示属于当前这个的。
  // 4.5b 之前的老对话没归属，服务端一律算给第一个协作者（ombre），用户拍板的。
  const refreshSessions = useCallback(async () => {
    try {
      const qs = personaId ? `&persona_id=${encodeURIComponent(personaId)}` : ''
      const [activeResponse, deletedResponse] = await Promise.all([
        fetch(`/api/cc-turns?limit=${Math.max(SESSION_PAGE_SIZE, loadedSessionCountRef.current)}${qs}`, { cache: 'no-store' }),
        fetch(`/api/cc-turns?limit=60&deleted=1${qs}`, { cache: 'no-store' }),
      ])
      const [activeData, deletedData] = await Promise.all([
        activeResponse.json(),
        deletedResponse.json(),
      ])
      if (activeData.ok && Array.isArray(activeData.sessions)) {
        setSessions(activeData.sessions)
        setSessionsTotal(Number.isFinite(Number(activeData.total)) ? Number(activeData.total) : activeData.sessions.length)
      }
      if (deletedData.ok && Array.isArray(deletedData.sessions)) {
        setDeletedSessions(deletedData.sessions)
        setDeletedSessionsTotal(Number.isFinite(Number(deletedData.total)) ? Number(deletedData.total) : deletedData.sessions.length)
      }
    } catch {
      /* 会话列表拉不到不影响聊天 */
    } finally {
      setSessionsLoading(false)
    }
  }, [personaId])

  const loadMoreSessions = useCallback(async () => {
    if (sessionsLoadingMore || sessions.length >= sessionsTotal) return
    setSessionsLoadingMore(true)
    try {
      const qs = personaId ? `&persona_id=${encodeURIComponent(personaId)}` : ''
      const response = await fetch(
        `/api/cc-turns?limit=${SESSION_PAGE_SIZE}&offset=${sessions.length}${qs}`,
        { cache: 'no-store' },
      )
      const data = await response.json()
      if (!response.ok || !data.ok || !Array.isArray(data.sessions)) {
        throw new Error(String(data.error || '读取更多窗口失败'))
      }
      setSessions(previous => {
        const next = [
          ...previous,
          ...data.sessions.filter((item: CcSessionListItem) => !previous.some(existing => existing.session_id === item.session_id)),
        ]
        loadedSessionCountRef.current = next.length
        return next
      })
      setSessionsTotal(Number.isFinite(Number(data.total)) ? Number(data.total) : sessionsTotal)
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : '读取更多窗口失败'
      setError(message)
      setSessionActionNote(message)
    } finally {
      setSessionsLoadingMore(false)
    }
  }, [personaId, sessions.length, sessionsLoadingMore, sessionsTotal])

  const loadMoreDeletedSessions = useCallback(async () => {
    if (deletedSessionsLoadingMore || deletedSessions.length >= deletedSessionsTotal) return
    setDeletedSessionsLoadingMore(true)
    try {
      const qs = personaId ? `&persona_id=${encodeURIComponent(personaId)}` : ''
      const response = await fetch(
        `/api/cc-turns?limit=60&deleted=1&offset=${deletedSessions.length}${qs}`,
        { cache: 'no-store' },
      )
      const data = await response.json()
      if (!response.ok || !data.ok || !Array.isArray(data.sessions)) {
        throw new Error(String(data.error || '读取更多已删除窗口失败'))
      }
      setDeletedSessions(previous => [
        ...previous,
        ...data.sessions.filter((item: CcSessionListItem) => !previous.some(existing => existing.session_id === item.session_id)),
      ])
      setDeletedSessionsTotal(Number.isFinite(Number(data.total)) ? Number(data.total) : deletedSessionsTotal)
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : '读取更多已删除窗口失败'
      setError(message)
      setSessionActionNote(message)
    } finally {
      setDeletedSessionsLoadingMore(false)
    }
  }, [deletedSessions.length, deletedSessionsLoadingMore, deletedSessionsTotal, personaId])

  const renameSession = useCallback(async (targetSessionId: string, title: string) => {
    const cleanedTitle = title.trim().replace(/\s+/g, ' ').slice(0, 120)
    if (!targetSessionId || !cleanedTitle) return false
    try {
      const res = await fetch('/api/cc-turns', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          session_id: targetSessionId,
          title: cleanedTitle,
          persona_id: personaId,
          local_engine_preference: localEnginePreference,
        }),
      })
      const data = await res.json()
      if (!res.ok || !data.ok) throw new Error(String(data.error || '重命名失败'))
      setSessions(previous => previous.map(session => (
        session.session_id === targetSessionId ? { ...session, title: cleanedTitle } : session
      )))
      setSessionActionNote('窗口名称已保存')
      return true
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '重命名失败')
      return false
    }
  }, [localEnginePreference, personaId])

  const pinSession = useCallback(async (targetSessionId: string, pinned: boolean) => {
    if (!targetSessionId) return false
    setSessionActionNote('')
    try {
      const res = await fetch('/api/cc-turns', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          session_id: targetSessionId,
          persona_id: personaId,
          pinned,
        }),
      })
      const data = await res.json()
      if (!res.ok || !data.ok) throw new Error(String(data.error || '置顶设置失败'))
      await refreshSessions()
      setSessionActionNote(pinned ? '已设为主窗' : '已取消置顶')
      return true
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : '置顶设置失败'
      setError(message)
      setSessionActionNote(message)
      return false
    }
  }, [personaId, refreshSessions])

  useEffect(() => {
    const timer = window.setTimeout(() => void refreshSessions(), 0)
    return () => window.clearTimeout(timer)
  }, [refreshSessions])

  const refreshBackgroundTurns = useCallback(async () => {
    if (!sessionId || sending || historyLoading || document.visibilityState !== 'visible') return
    if (incrementalRefreshRef.current) return
    incrementalRefreshRef.current = true
    try {
      const response = await fetch(
        `/api/cc-turns?session_id=${encodeURIComponent(sessionId)}&after_round_id=${lastRoundIdRef.current}&limit=100&raw=1`,
        { cache: 'no-store' },
      )
      const payload = await response.json()
      if (!response.ok || !payload.ok || !Array.isArray(payload.turns) || currentSessionRef.current !== sessionId) return
      const kind = payload.session?.gpt_wake_failure
      setWakeFailure(previous => kind === 'quota' || kind === 'failed'
        ? previous?.session === sessionId && previous.kind === kind ? previous : { session: sessionId, kind }
        : null)
      if (payload.turns.length === 0) return
      const turns = payload.turns as HavenTurnRow[]
      const incoming = turnsToMessages(turns).map(message => (
        message.role === 'assistant' && (message.displaySegments?.length || 0) > 1
          && !(mode === 'work' && message.engine === 'gpt_subscription')
          ? { ...message, revealDisplaySegments: true }
          : message
      ))
      setMessages(previous => {
        return mergeTurnMessages(previous, incoming)
      })
      lastRoundIdRef.current = turns.reduce(
        (largest, turn) => Math.max(largest, Number(turn.round_id || 0)),
        lastRoundIdRef.current,
      )
      setHistoryTurnCount(previous => previous + turns.length)
      historyLoadedAtRef.current = Date.now()
      void refreshSessions()
    } catch {
      // 后台增量刷新失败不打断当前聊天；下次可见/轮询时继续。
    } finally {
      incrementalRefreshRef.current = false
    }
  }, [historyLoading, mode, refreshSessions, sending, sessionId])

  useEffect(() => {
    const tick = () => void refreshBackgroundTurns()
    const onVisibility = () => { if (document.visibilityState === 'visible') tick() }
    window.addEventListener('focus', tick)
    document.addEventListener('visibilitychange', onVisibility)
    const timer = window.setInterval(tick, 15_000)
    return () => {
      window.removeEventListener('focus', tick)
      document.removeEventListener('visibilitychange', onVisibility)
      window.clearInterval(timer)
    }
  }, [refreshBackgroundTurns])

  // 顶部的费用 / 缓存剩余时间：每 20 秒问一次服务端
  //
  // ⚠️ 这份 stats 只反映「当前活着的那个进程」。进程被回收后轮数和花费都归零 ——
  // 它们不在 Haven 里，只活在内存。轮数下面用历史行数补齐；
  // 花费补不了（要按中转站 + 模型的价格表算），见 HANDOFF 待办。
  useEffect(() => {
    if (!sessionId) return
    let cancelled = false
    const tick = async () => {
      try {
        const res = await fetch(`/api/cc-chat?session_id=${encodeURIComponent(sessionId)}`, {
          cache: 'no-store',
        })
        const data = await res.json()
        if (!cancelled && data.ok) setStats(data.stats as CcSessionStats)
      } catch {
        /* 忽略 */
      }
    }
    void tick()
    const timer = setInterval(tick, 20_000)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [sessionId])

  /**
   * 把「现在等着谁点」拉回来。
   *
   * 为什么要轮询而不只靠 SSE：那一轮停在服务端等答复，SSE 流可能早断了
   *（手机切走、页面刷新、发送请求本身被 abort）。5 秒一次，够用又不吵。
   * 有东西挂着时才轮 —— 没挂着的时候页面是安静的。
   */
  const approvalRevision = useRef(0)
  const answeringNative = useRef(new Set<string>())
  const unconfirmedNative = useRef(new Set<string>())
  const refreshPending = useCallback(async () => {
    if (!sessionId || currentSessionRef.current !== sessionId) return
    const revision = approvalRevision.current
    const nativeWork = effectiveEngine === 'gpt_subscription' && mode === 'work'
    try {
      const res = await fetch(`${nativeWork ? '/api/cc-chat-gpt-work' : '/api/cc-permission'}?session_id=${encodeURIComponent(sessionId)}`, {
        cache: 'no-store',
        ...(nativeWork ? { signal: AbortSignal.timeout(10000) } : {}),
      })
      const data = await res.json()
      if (!res.ok || !data.ok || currentSessionRef.current !== sessionId || revision !== approvalRevision.current) return
      if (nativeWork && !Array.isArray(data.pending)) return
      const requests = (data.pending || []) as CcPermRequest[]
      if (nativeWork && !requests.some(item => item.id.startsWith('codex:'))) {
        setError(previous => previous === APPROVAL_RETRY || previous === APPROVAL_UNCONFIRMED ? '' : previous)
      }
      setPending(requests)
      setDecided((data.decided || []) as CcPermDecided[])
      setAutoAllowEdits(data.auto_allow_edits === true)
      return requests
    } catch {
      /* 拉不到就等下一次 */
    }
  }, [sessionId, effectiveEngine, mode])

  useEffect(() => {
    if (!sessionId) return
    const initialTimer = window.setTimeout(() => void refreshPending(), 0)
    const timer = setInterval(refreshPending, 5_000)
    return () => {
      window.clearTimeout(initialTimer)
      clearInterval(timer)
    }
  }, [sessionId, refreshPending])

  /** 点批准 / 拒绝。Bash / WebFetch 可按 SDK 的具体建议选择会话级或永久规则。 */
  const answerPermission = useCallback(
    async (
      id: string,
      allow: boolean,
      opts?: {
        remember?: boolean
        reason?: string
        scope?: 'once' | 'session' | 'always'
      },
    ) => {
      if (id.startsWith('codex:')) {
        if (currentSessionRef.current !== sessionId || effectiveEngine !== 'gpt_subscription' || mode !== 'work') return false
        const key = JSON.stringify([sessionId, id])
        if (answeringNative.current.has(key)) return false
        answeringNative.current.add(key)
        const [, requestId, encoded] = id.split(':')
        const clearNotice = () => setError(previous =>
          previous === APPROVAL_RETRY || previous === APPROVAL_UNCONFIRMED ? '' : previous)
        try {
          if (unconfirmedNative.current.has(key)) {
            const requests = await refreshPending()
            if (currentSessionRef.current !== sessionId) return
            if (!requests) { setError(APPROVAL_UNCONFIRMED); return false }
            unconfirmedNative.current.delete(key)
            if (!requests.some(item => item.id === id)) { clearNotice(); return true }
          }
          const response = await fetch('/api/cc-chat-gpt-work', { method: 'POST', headers: { 'Content-Type': 'application/json' },
            signal: AbortSignal.timeout(15000),
            body: JSON.stringify({ action: 'reply', session_id: sessionId, request_id: requestId, rpc_id: JSON.parse(decodeURIComponent(encoded)), decision: allow ? 'accept' : 'decline', ...(allow && opts?.scope && opts.scope !== 'once' ? { scope: opts.scope } : {}) }) })
          const data = await response.json()
          if (currentSessionRef.current !== sessionId) return
          if (!response.ok || !data.ok || data.state === 'missing') throw new Error('approval_not_confirmed')
          // Discard stale reads that still contain the just-answered RPC.
          approvalRevision.current++
          setPending(previous => previous.filter(item => item.id !== id))
          clearNotice()
          void refreshPending()
          return true
        } catch {
          if (currentSessionRef.current !== sessionId) return
          // The POST may have succeeded even if its response was lost. Never replay it automatically.
          approvalRevision.current++
          const requests = await refreshPending()
          if (currentSessionRef.current !== sessionId) return
          if (requests && !requests.some(item => item.id === id)) {
            clearNotice()
            return true
          }
          if (!requests) unconfirmedNative.current.add(key)
          setError(requests ? APPROVAL_RETRY : APPROVAL_UNCONFIRMED)
          return false
        } finally {
          answeringNative.current.delete(key)
        }
      }
      // 先本地摘掉，按钮点下去立刻有反应（服务端 409 时下一次轮询会把它拉回来）
      setPending(prev => prev.filter(p => p.id !== id))
      try {
        const res = await fetch('/api/cc-permission', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            session_id: sessionId,
            id,
            decision: allow ? 'allow' : 'deny',
            remember: opts?.remember === true,
            scope: opts?.scope || 'once',
            reason: opts?.reason,
          }),
        })
        const data = await res.json()
        if (!data.ok) {
          setError(String(data.error || '这条批准没送到'))
          void refreshPending()
          return
        }
        setPending((data.pending || []) as CcPermRequest[])
        setDecided((data.decided || []) as CcPermDecided[])
        setAutoAllowEdits(data.auto_allow_edits === true)
      } catch (e) {
        setError((e as Error).message || '这条批准没送到')
        void refreshPending()
      }
    },
    [sessionId, refreshPending, effectiveEngine, mode],
  )

  /** 关掉「本会话 Edit / Write 都放行」。 */
  const stopAutoAllow = useCallback(async () => {
    setAutoAllowEdits(false)
    try {
      await fetch(`/api/cc-permission?session_id=${encodeURIComponent(sessionId)}`, {
        method: 'DELETE',
      })
    } catch {
      /* 关不掉下次轮询会显示真实状态 */
    }
  }, [sessionId])

  // 当前会话写进缓存：切换会话和离开聊天页（卸载）都走这里。每次渲染后更新，拿到的总是最新状态。
  const snapshotCurrentSessionRef = useRef<() => void>(() => undefined)
  useEffect(() => {
    snapshotCurrentSessionRef.current = () => {
      if (sessionId && !sending) {
        rememberSessionHistory(historyCacheRef.current, sessionId, {
          cachedAt: historyLoadedAtRef.current,
          messages,
          handoffTranscript,
          historyBeforeId,
          hasEarlierHistory,
          historyTurnCount,
          mode,
          dailyReviewEnabled: dailyReviewEnabledRef.current,
          localEnginePreference,
          pick,
          ccPick: ccPickRef.current,
          ccRoutePicks: ccRoutePicksRef.current,
          selfhostPick: selfhostPickRef.current,
          gptModel,
          gptEffort,
          webSettings,
          promptModuleOverrides,
          credChosen,
          resumeHint: resumeHintRef.current,
          resumeHintLaneId: resumeHintLaneIdRef.current,
          lastRoundId: lastRoundIdRef.current,
        })
      } else if (sessionId) {
        // 正在生成时的消息可能只是尚未落库的半截，不能覆盖已验证快照。
        historyCacheRef.current.delete(sessionId)
      }
    }
  })
  useEffect(() => {
    const snapshot = snapshotCurrentSessionRef
    return () => snapshot.current()
  }, [])

  const switchSession = useCallback(
    async (nextId: string) => {
      if (nextId === sessionId) return
      replaceGptHandoffLink(null, sessionId)
      // 存草稿
      draftsRef.current.set(sessionId, draft)
      snapshotCurrentSessionRef.current()
      abortRef.current?.abort()
      abortRef.current = null
      historyAbortRef.current?.abort()
      historyAbortRef.current = null
      setSending(false)
      currentSessionRef.current = nextId
      setSessionId(nextId)
      setDraft(draftsRef.current.get(nextId) || '')
      setError('')
      setStats(EMPTY_STATS)
      // 待批准是按会话分的，切走先清空，轮询会把新会话那份拉回来
      setPending([])
      setDecided([])
      setAutoAllowEdits(false)
      const defaultPick = pickFromConfig(upstreamRef.current)
      const cached = historyCacheRef.current.get(nextId)
      if (cached) {
        setMessages(cached.messages.map(message => message.revealDisplaySegments
          ? { ...message, revealDisplaySegments: false } : message))
        setHandoffTranscript(cached.handoffTranscript || '')
        setHistoryTurnCount(cached.historyTurnCount)
        setHistoryBeforeId(cached.historyBeforeId)
        setHasEarlierHistory(cached.hasEarlierHistory)
        setMode(cached.mode)
        dailyReviewEnabledRef.current = cached.dailyReviewEnabled
        setLocalEnginePreference(cached.localEnginePreference)
        setPick(cached.pick)
        ccPickRef.current = cached.ccPick
        ccRoutePicksRef.current = cached.ccRoutePicks || routePicksFromConfig(upstreamRef.current)
        selfhostPickRef.current = cached.selfhostPick
        setGptModel(cached.gptModel || '')
        setGptEffort(cached.gptEffort || '')
        setWebSettings(cached.webSettings)
        const cachedPromptOverrides = cached.promptModuleOverrides || {}
        setPromptModuleOverrides(cachedPromptOverrides)
        promptModuleOverridesRef.current = cachedPromptOverrides
        setCredChosen(cached.credChosen)
        resumeHintRef.current = cached.resumeHint
        resumeHintLaneIdRef.current = cached.resumeHintLaneId
        lastRoundIdRef.current = cached.lastRoundId
        historyLoadedAtRef.current = cached.cachedAt
      } else {
        setMessages([])
        setHandoffTranscript('')
        setHistoryTurnCount(0)
        setHistoryBeforeId(null)
        setHasEarlierHistory(false)
        setLocalEnginePreference('cc')
        setGptModel(''); setGptEffort('')
        setPromptModuleOverrides({})
        promptModuleOverridesRef.current = {}
        setMode('chat')
        dailyReviewEnabledRef.current = false
        setWebSettings(webDefaults)
        setCredChosen(false)
        const defaultRoutes = routePicksFromConfig(upstreamRef.current)
        ccRoutePicksRef.current = defaultRoutes
        ccPickRef.current = defaultRoutes[defaultPick.kind]
        selfhostPickRef.current = defaultPick
        setPick(defaultPick)
        resumeHintRef.current = ''
        resumeHintLaneIdRef.current = ''
        lastRoundIdRef.current = 0
        historyLoadedAtRef.current = 0
      }

      const cacheIsFresh = cached && cached.localEnginePreference !== 'gpt_subscription'
        && Date.now() - cached.cachedAt < SESSION_HISTORY_CACHE_TTL_MS
      if (cacheIsFresh) {
        setHistoryLoading(false)
        return
      }

      setHistoryLoading(!cached || cached.localEnginePreference === 'gpt_subscription')
      const historyController = new AbortController()
      historyAbortRef.current = historyController
      try {
        // raw=1：thinking 和工具调用都在 raw_json 里，不要它历史就只剩正文。
        // 体积可控 —— 存的是工具的调用参数（文件路径、搜索词），不是返回结果。
        const res = await fetch(
          `/api/cc-turns?session_id=${encodeURIComponent(nextId)}&limit=${INITIAL_HISTORY_LIMIT}&raw=1`,
          { cache: 'no-store', signal: historyController.signal },
        )
        const data = await res.json()
        if (data.ok && Array.isArray(data.turns)) {
          const turns = data.turns as HavenTurnRow[]
          const restoredMessages = turnsToMessages(turns)
          const restoredHistoryBeforeId = turns[0]?.id ?? null
          const restoredHasEarlierHistory = turns.length === INITIAL_HISTORY_LIMIT
          const restoredLastRoundId = turns.reduce(
            (largest, turn) => Math.max(largest, Number(turn.round_id || 0)),
            0,
          )
          const sessionState = data.session as {
            local_engine_preference?: string
            selfhost_overrides?: { provider_id?: unknown; model?: unknown }
            gpt_subscription_overrides?: { model?: unknown; effort?: unknown }
            cc_overrides?: {
              active_cred?: unknown
              subscription?: { model?: unknown; effort?: unknown; thinking?: unknown }
              api?: { provider_id?: unknown; model?: unknown; effort?: unknown; thinking?: unknown }
            }
            prompt_module_overrides?: Record<string, boolean>
            mode?: string
            daily_review_enabled?: boolean
            handoff_snapshot?: unknown
            rolling_context?: { strategy?: string }
          } | null
          const restoredHandoffTranscript = handoffChatTranscript(sessionState?.handoff_snapshot)
          setIsRolling(sessionState?.rolling_context?.strategy === 'daily_rolling')
          const restoredEngine = sessionState?.local_engine_preference === 'gpt_subscription' ? 'gpt_subscription'
            : sessionState?.local_engine_preference === 'selfhost' ? 'selfhost' : 'cc'
          const restoredGptModel = String(sessionState?.gpt_subscription_overrides?.model || '').trim()
          const restoredGptEffort = String(sessionState?.gpt_subscription_overrides?.effort || '').trim()
          const selfhostProviderId = String(sessionState?.selfhost_overrides?.provider_id || '').trim()
          const selfhostModel = String(sessionState?.selfhost_overrides?.model || '').trim()
          const restoredPromptModuleOverrides = sessionState?.prompt_module_overrides
            && typeof sessionState.prompt_module_overrides === 'object'
            ? sessionState.prompt_module_overrides
            : {}
          // 进程没了内存里的轮数就归零，用库里的行数补上。
          // 花费补不了（要价格表），保持 0。
          const knownTurnCount = sessions.find(session => session.session_id === nextId)?.turn_count || 0
          const restoredHistoryTurnCount = Math.max(turns.length, knownTurnCount)
          // 老会话是什么模式就照它显示，别让它看起来能改
          const restoredMode = sessionState?.mode === 'chat' || sessionState?.mode === 'work'
            ? sessionState.mode
            : modeOfTurns(turns)
          const restoredDailyReviewEnabled = sessionState?.daily_review_enabled !== false
          // 第 4 + 5 条：从最后一轮读回本窗配置和 resume 接回点
          const meta = metaOfTurns(turns)
          let restoredCcRoutePicks = routePicksFromConfig(upstreamRef.current)
          let restoredCcKind: CcUpstreamPick['kind'] = defaultPick.kind
          let restoredCcPick = restoredCcRoutePicks[restoredCcKind]
          let restoredSelfhostPick = { ...defaultPick }
          let restoredWebSettings = webDefaults
          let restoredCredChosen = false
          if (meta.settings) {
            const s = meta.settings
            const nextKind =
              s.cred === 'subscription' ? 'subscription' : s.cred === 'api' ? 'api' : undefined
            const nextProviderId = s.providerId ?? ''
            const candidates = modelsFor(upstreamRef.current, nextKind || 'api', nextProviderId)
            restoredCcPick = {
              ...restoredCcPick,
              kind: s.cred === 'subscription' ? 'subscription' : s.cred === 'api' ? 'api' : restoredCcPick.kind,
              providerId: s.providerId ?? restoredCcPick.providerId,
              model: s.model
                ? providerModelForSdkModel(s.model, candidates, nextKind || 'api')
                : restoredCcPick.model,
              effort: (s.effort as CcUpstreamPick['effort']) ?? restoredCcPick.effort,
              thinking: s.thinkingOn ?? restoredCcPick.thinking,
            }
            restoredCcKind = restoredCcPick.kind
            restoredCcRoutePicks = { ...restoredCcRoutePicks, [restoredCcKind]: restoredCcPick }
            // 存过 cred 就当「有人定过」，右上角照它显示订阅 / api
            if (s.cred === 'subscription' || s.cred === 'api') restoredCredChosen = true
            if (s.web) restoredWebSettings = s.web
          }
          const storedCc = sessionState?.cc_overrides
          const applyStoredCcPick = (
            kind: CcUpstreamPick['kind'],
            raw: { provider_id?: unknown; model?: unknown; effort?: unknown; thinking?: unknown } | undefined,
          ) => {
            if (!raw) return
            const current = restoredCcRoutePicks[kind]
            const providerId = kind === 'api'
              ? String(raw.provider_id || current.providerId).trim()
              : ''
            const candidates = modelsFor(upstreamRef.current, kind, providerId)
            restoredCcRoutePicks = {
              ...restoredCcRoutePicks,
              [kind]: {
                ...current,
                providerId,
                model: raw.model
                  ? providerModelForSdkModel(String(raw.model), candidates, kind)
                  : current.model,
                effort: (raw.effort as CcUpstreamPick['effort']) || current.effort,
                thinking: typeof raw.thinking === 'boolean' ? raw.thinking : current.thinking,
              },
            }
          }
          applyStoredCcPick('subscription', storedCc?.subscription)
          applyStoredCcPick('api', storedCc?.api)
          if (storedCc?.active_cred === 'subscription' || storedCc?.active_cred === 'api') {
            restoredCcKind = storedCc.active_cred
            restoredCredChosen = true
          }
          restoredCcPick = restoredCcRoutePicks[restoredCcKind]
          // selfhost 的事实源是 Haven 窗口覆盖，优先于最后一轮 cc 的运行时元数据。
          if (selfhostProviderId || selfhostModel) {
            restoredSelfhostPick = {
              ...restoredSelfhostPick,
              kind: 'api',
              providerId: selfhostProviderId || restoredSelfhostPick.providerId,
              model: selfhostModel || restoredSelfhostPick.model,
            }
            restoredCredChosen = true
          }
          // Vercel 必须保留本地首选（通常是 cc），但当前实际执行器固定为 selfhost。
          // 设置卡也要跟实际执行器走，不能因此显示 cc / 全局默认的 provider 和模型。
          const restoredEffectiveEngine = resolveEffectiveEngine(isRemote, restoredEngine)
          const restoredPick = restoredEffectiveEngine === 'selfhost' ? restoredSelfhostPick : restoredCcPick
          const restoredAt = Date.now()

          const kind = data.session?.gpt_wake_failure
          setWakeFailure(kind === 'quota' || kind === 'failed' ? { session: nextId, kind } : null)
          setMessages(restoredMessages)
          setHandoffTranscript(restoredHandoffTranscript)
          setHistoryBeforeId(restoredHistoryBeforeId)
          setHasEarlierHistory(restoredHasEarlierHistory)
          setHistoryTurnCount(restoredHistoryTurnCount)
          setMode(restoredMode)
          dailyReviewEnabledRef.current = restoredDailyReviewEnabled
          setWebSettings(restoredWebSettings)
          setCredChosen(restoredCredChosen)
          ccPickRef.current = restoredCcPick
          ccRoutePicksRef.current = restoredCcRoutePicks
          selfhostPickRef.current = restoredSelfhostPick
          setPick(restoredPick)
          setLocalEnginePreference(restoredEngine)
          setGptModel(restoredGptModel)
          setGptEffort(restoredGptEffort)
          setPromptModuleOverrides(restoredPromptModuleOverrides)
          promptModuleOverridesRef.current = restoredPromptModuleOverrides
          resumeHintRef.current = meta.ccSessionId
          const legacyMetaKind = meta.settings?.cred === 'subscription'
            ? 'subscription'
            : meta.settings?.cred === 'api'
              ? 'api'
              : null
          resumeHintLaneIdRef.current = legacyMetaKind
            ? laneIdForPick({ ...restoredCcPick, kind: legacyMetaKind, providerId: meta.settings?.providerId || '' })
            : ''
          lastRoundIdRef.current = restoredLastRoundId
          historyLoadedAtRef.current = restoredAt
          rememberSessionHistory(historyCacheRef.current, nextId, {
            cachedAt: restoredAt,
            messages: restoredMessages,
            handoffTranscript: restoredHandoffTranscript,
            historyBeforeId: restoredHistoryBeforeId,
            hasEarlierHistory: restoredHasEarlierHistory,
            historyTurnCount: restoredHistoryTurnCount,
            mode: restoredMode,
            dailyReviewEnabled: restoredDailyReviewEnabled,
            localEnginePreference: restoredEngine,
            pick: restoredPick,
            ccPick: restoredCcPick,
            ccRoutePicks: restoredCcRoutePicks,
            selfhostPick: restoredSelfhostPick,
            gptModel: restoredGptModel,
            gptEffort: restoredGptEffort,
            webSettings: restoredWebSettings,
            promptModuleOverrides: restoredPromptModuleOverrides,
            credChosen: restoredCredChosen,
            resumeHint: meta.ccSessionId,
            resumeHintLaneId: resumeHintLaneIdRef.current,
            lastRoundId: restoredLastRoundId,
          })
        }
      } catch (cause) {
        if (!(cause instanceof DOMException && cause.name === 'AbortError') && !cached) {
          setError('历史消息读取失败')
        }
      } finally {
        if (historyAbortRef.current === historyController) {
          historyAbortRef.current = null
          setHistoryLoading(false)
        }
      }
    },
    [sessionId, draft, webDefaults, sessions, isRemote],
  )

  // URL 指定的对话：配置到齐后按点列表的方式打开，历史、本窗模型和设置才会一起恢复
  useEffect(() => {
    const target = deepLinkSessionRef.current
    if (!target || !sessionId || !upstreamLoaded || !webDefaultsLoaded) return
    deepLinkSessionRef.current = ''
    void switchSession(target)
  }, [sessionId, upstreamLoaded, webDefaultsLoaded, switchSession])

  const loadEarlierHistory = useCallback(async () => {
    if (!sessionId || !hasEarlierHistory || historyBeforeId == null || earlierHistoryLoading) return
    setEarlierHistoryLoading(true)
    try {
      const res = await fetch(
        `/api/cc-turns?session_id=${encodeURIComponent(sessionId)}&limit=100&before_id=${historyBeforeId}&raw=1`,
        { cache: 'no-store' },
      )
      const data = await res.json()
      if (!data.ok || !Array.isArray(data.turns)) throw new Error('历史消息读取失败')
      const turns = data.turns as HavenTurnRow[]
      if (turns.length > 0) {
        setMessages(previous => [...turnsToMessages(turns), ...previous])
        setHistoryBeforeId(turns[0].id)
      }
      setHasEarlierHistory(turns.length === 100)
    } catch {
      setError('更早的历史消息读取失败')
    } finally {
      setEarlierHistoryLoading(false)
    }
  }, [sessionId, hasEarlierHistory, historyBeforeId, earlierHistoryLoading])

  const historyDays = historyDaysBySession[sessionId] || null

  const ensureHistoryDays = useCallback(async (id: string) => {
    const known = historyDaysBySession[id]
    if (known) return known
    const res = await fetch(`/api/cc-turns?session_id=${encodeURIComponent(id)}&days=1`, { cache: 'no-store' })
    const data = await res.json() as { ok?: boolean; days?: { day: string }[] }
    if (!res.ok || !data.ok || !Array.isArray(data.days)) throw new Error('日期读取失败')
    const days = data.days.map(entry => entry.day).filter(Boolean).sort()
    setHistoryDaysBySession(previous => ({ ...previous, [id]: days }))
    return days
  }, [historyDaysBySession])

  /** 整天整天地读进来，按 id 去重后和已有消息合在一起 */
  const mergeHistoryDays = useCallback(async (id: string, chatDays: string[]) => {
    const res = await fetch(
      `/api/cc-turns?session_id=${encodeURIComponent(id)}&all=1&chat_days=${encodeURIComponent(chatDays.join(','))}&raw=1`,
      { cache: 'no-store' },
    )
    const data = await res.json()
    if (!res.ok || !data.ok || !Array.isArray(data.turns)) throw new Error('历史消息读取失败')
    const turns = data.turns as HavenTurnRow[]
    if (turns.length === 0 || currentSessionRef.current !== id) return turns.length > 0
    setMessages(previous => {
      const combined = [...previous, ...turnsToMessages(turns)]
      const unique = [...new Map(combined.map(message => [message.id, message])).values()]
      return unique.sort((a, b) => a.createdAt - b.createdAt)
    })
    setHistoryBeforeId(previous => {
      const earliest = turns.reduce((value, turn) => Math.min(value, turn.id), Number.POSITIVE_INFINITY)
      return Number.isFinite(earliest) ? Math.min(previous ?? earliest, earliest) : previous
    })
    return true
  }, [])

  const loadHistoryDay = useCallback(async (chatDay: string) => {
    if (!sessionId || !/^\d{4}-\d{2}-\d{2}$/.test(chatDay)) return false
    try {
      // 连下一天一起读：最新一段可能从那天中间开始，只读一半会在两天交界处漏掉前半天
      const days = await ensureHistoryDays(sessionId).catch(() => [] as string[])
      const nextDay = days.find(day => day > chatDay)
      return await mergeHistoryDays(sessionId, nextDay ? [chatDay, nextDay] : [chatDay])
    } catch {
      setError('这一天的历史消息读取失败')
      return false
    }
  }, [sessionId, ensureHistoryDays, mergeHistoryDays])

  /** 补上 afterDay 和 beforeDay 之间空出来的下一天；补到最后一天时把 beforeDay 也整天读一遍 */
  const loadGapDay = useCallback(async (afterDay: string, beforeDay: string) => {
    if (!sessionId || gapDayLoading) return
    const days = historyDaysBySession[sessionId] || []
    const missing = days.filter(day => day > afterDay && day < beforeDay)
    if (missing.length === 0) return
    setGapDayLoading(missing[0])
    try {
      await mergeHistoryDays(sessionId, missing.length === 1 ? [missing[0], beforeDay] : [missing[0]])
    } catch {
      setError('这一天的历史消息读取失败')
    } finally {
      setGapDayLoading('')
    }
  }, [sessionId, gapDayLoading, historyDaysBySession, mergeHistoryDays])

  const startNewSession = useCallback(() => {
    replaceGptHandoffLink(null, sessionId)
    draftsRef.current.set(sessionId, draft)
    abortRef.current?.abort()
    abortRef.current = null
    setSending(false)
    const nextId = newSessionId()
    currentSessionRef.current = nextId
    setSessionId(nextId)
    setMessages([])
    setHandoffTranscript('')
    setDraft('')
    setError('')
    setStats(EMPTY_STATS)
    setHistoryTurnCount(0)
    setHistoryBeforeId(null)
    setHasEarlierHistory(false)
    setPending([])
    setDecided([])
    setAutoAllowEdits(false)
    setSettingsNote('')
    setLocalEnginePreference('cc')
    setGptModel(''); setGptEffort('')
    setPromptModuleOverrides({})
    promptModuleOverridesRef.current = {}
    lastRoundIdRef.current = 0
    setWebSettings(webDefaults)
    // 新对话没有接回点
    resumeHintRef.current = ''
    resumeHintLaneIdRef.current = ''
    dailyReviewEnabledRef.current = false
    // 新对话回到配置里的默认上游。模式不重置 —— 用户刚点的那个模式就是他要的
    const defaultPick = pickFromConfig(upstream)
    ccRoutePicksRef.current = routePicksFromConfig(upstream)
    ccPickRef.current = ccRoutePicksRef.current[defaultPick.kind]
    selfhostPickRef.current = defaultPick
    setPick(defaultPick)
  }, [sessionId, draft, upstream, webDefaults])

  const deleteSession = useCallback(async (targetSessionId: string) => {
    if (!targetSessionId) return false
    setSessionActionNote('')
    try {
      const res = await fetch('/api/cc-turns', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ session_id: targetSessionId }),
      })
      const data = await res.json()
      if (!res.ok || !data.ok) throw new Error(String(data.error || '删除窗口失败'))
      void fetch(`/api/cc-chat?session_id=${encodeURIComponent(targetSessionId)}`, {
        method: 'DELETE',
      }).catch(() => undefined)
      draftsRef.current.delete(targetSessionId)
      if (targetSessionId === sessionId) startNewSession()
      await refreshSessions()
      setSessionActionNote('窗口已移入“已删除窗口”')
      return true
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : '删除窗口失败'
      setError(message)
      setSessionActionNote(message)
      return false
    }
  }, [refreshSessions, sessionId, startNewSession])

  const permanentlyDeleteSession = useCallback(async (targetSessionId: string) => {
    if (!targetSessionId) return false
    try {
      const res = await fetch('/api/cc-turns', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          session_id: targetSessionId,
          permanent: true,
          confirm_session_id: targetSessionId,
        }),
      })
      const data = await res.json()
      if (!res.ok || !data.ok) throw new Error(String(data.error || '永久删除失败'))
      draftsRef.current.delete(targetSessionId)
      await refreshSessions()
      setSessionActionNote('窗口已永久删除')
      return true
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '永久删除失败')
      return false
    }
  }, [refreshSessions])

  const changeEngine = useCallback(async (next: CcEngine) => {
    if (!sessionId || !personaId || engineSaving || gptModelSaving || next === localEnginePreference) return
    if (sending || messagesRef.current.some(message => message.role === 'assistant'
      && ['detached', 'persistence_unknown', 'not_saved'].includes(message.deliveryState || ''))) {
      setError('请先结束当前回复或核对保存状态，再切换线路。')
      return
    }
    if (isRemote === true && next === 'cc') {
      setError('远程环境不能运行 CC，请选择自建或 GPT 订阅。')
      return
    }
    if (next === 'gpt_subscription') {
      if (pending.length) { setError('CC 还有待处理的工具批准，请先结束这轮操作，再切换到 GPT。'); return }
      if (mode === 'work' && messagesRef.current.length) { setError('请新建独立的 GPT 工作窗口。'); return }
      if ((loadCcDraftAttachments(window.localStorage).get(sessionId) || []).length) {
        setError('草稿中还有附件，请先移除附件，再切换到 GPT。'); return
      }
      if (mode !== 'work' && !window.confirm('切换到 GPT 仅支持文字闲聊。已有工具、房间、联网与主动唤醒设置会保留，但不会在 GPT 线路执行。是否继续？')) return
    }
    const previous = localEnginePreference
    const previousPick = pick
    const nextPick = next === 'selfhost' ? selfhostPickRef.current : ccPickRef.current
    setPick(nextPick)
    setLocalEnginePreference(next)
    setEngineSaving(true)
    setError('')
    try {
      const res = await fetch('/api/cc-turns', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          session_id: sessionId,
          persona_id: personaId,
          local_engine_preference: next,
        }),
      })
      const data = await res.json()
      if (!res.ok || !data.ok) throw new Error(String(data.error || '引擎首选保存失败'))
      historyCacheRef.current.delete(sessionId)
    } catch (reason) {
      if (currentSessionRef.current !== sessionId) return
      setPick(previousPick)
      setLocalEnginePreference(previous)
      setError(reason instanceof Error ? reason.message : '引擎首选保存失败')
    } finally {
      setEngineSaving(false)
    }
  }, [isRemote, localEnginePreference, personaId, pick, sessionId, mode, sending, engineSaving, gptModelSaving, pending.length])

  const saveGptModel = useCallback(async (value: string, nextEffort?: string) => {
    const model = value.trim()
    const effort = nextEffort ?? (model === gptModel ? gptEffort : '')
    if (!model || !sessionId || !personaId || gptModelSaving || sending) return
    if (!gptAccount.ready || !gptAccount.models?.ok || !gptAccount.models.models.some(item => item.slug === model)) {
      setSettingsNote('请先刷新连接状态，并从当前账号的模型列表中选择。'); return
    }
    if (messagesRef.current.some(message => message.engine === 'gpt_subscription'
      && message.role === 'assistant' && ['detached', 'persistence_unknown', 'not_saved'].includes(message.deliveryState || ''))) {
      setSettingsNote('请先核对上一条 GPT 请求的保存状态'); return
    }
    setGptModelSaving(true)
    setSettingsNote('正在保存 GPT 模型…')
    try {
      const response = await fetch('/api/cc-session-settings', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ session_id: sessionId, persona_id: personaId, engine: 'gpt_subscription', model, effort, mode }) })
      const data = await response.json()
      if (!response.ok || !data.ok) throw new Error(String(data.error || 'GPT 模型保存失败'))
      if (currentSessionRef.current !== sessionId) return
      setGptModel(String(data.session?.gpt_subscription_overrides?.model || model))
      setGptEffort(String(data.session?.gpt_subscription_overrides?.effort || ''))
      historyCacheRef.current.delete(sessionId)
      setSettingsNote('GPT 模型已保存到 Haven，下一轮生效')
    } catch (reason) {
      if (currentSessionRef.current === sessionId) setSettingsNote((reason as Error).message || '模型保存失败，请重试')
    } finally { setGptModelSaving(false) }
  }, [sessionId, personaId, gptModel, gptEffort, gptModelSaving, sending, gptAccount.ready, gptAccount.models, mode])

  const setPromptModuleEnabled = useCallback(async (
    moduleId: string,
    defaultEnabled: boolean,
    enabled: boolean,
  ): Promise<boolean> => {
    const id = moduleId.trim()
    if (!sessionId || !personaId || !id || promptModulesSaving) return false
    const previous = promptModuleOverridesRef.current
    const next = { ...previous }
    if (enabled === defaultEnabled) delete next[id]
    else next[id] = enabled
    promptModuleOverridesRef.current = next
    setPromptModuleOverrides(next)
    setPromptModulesSaving(true)
    setError('')
    try {
      const response = await fetch('/api/cc-turns', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          session_id: sessionId,
          persona_id: personaId,
          prompt_module_overrides: next,
        }),
      })
      const payload = await response.json().catch(() => ({})) as Record<string, unknown>
      if (!response.ok || payload.ok !== true) {
        throw new Error(String(payload.error || '提示词模块状态保存失败'))
      }
      return true
    } catch (reason) {
      promptModuleOverridesRef.current = previous
      setPromptModuleOverrides(previous)
      setError(reason instanceof Error ? reason.message : '提示词模块状态保存失败')
      return false
    } finally {
      setPromptModulesSaving(false)
    }
  }, [personaId, promptModulesSaving, sessionId])

  const startWithHandoff = useCallback(
    async (payload: HandoffPayload) => {
      const creating = payload.fromSessionId === null
      const target = creating ? payload.engine : effectiveEngine === 'gpt_subscription' ? 'gpt_subscription' : 'cc'
      const useGpt = target === 'gpt_subscription'
      if (creating && (historyLoading || engineSaving || gptModelSaving)) throw new Error('请等当前窗口设置载入后再新建对话')
      const last = lastChoices.current.persona === personaId ? lastChoices.current : undefined
      let choice = { model: gptModel, effort: gptEffort }
      let nextId = newSessionId()
      if (useGpt) {
        if (!creating && payload.mode !== 'chat') throw new Error('GPT 换窗只新建闲聊窗口，请从新对话选择工作模式。')
        if (!personaId || (!creating && !gptModel)) throw new Error('请先在本窗设置中选择 GPT 模型')
        if (sending || historyLoading || gptModelSaving || engineSaving) throw new Error('请等当前操作结束后再换窗')
        if (creating) {
          const catalogue = effectiveEngine === 'gpt_subscription' && gptAccount.ready && gptAccount.models?.ok
            ? gptAccount.models : await readGptModels(AbortSignal.timeout(15000))
          if (currentSessionRef.current !== sessionId) return false
          choice = newGptPick(catalogue, effectiveEngine === 'gpt_subscription' && gptModel ? choice : last?.gpt,
            recentWindowModels(sessions, personaId, 'gpt_subscription'))
        }
        const settings = { persona_id: personaId, engine: 'gpt_subscription', model: choice.model,
          ...(choice.effort ? { effort: choice.effort } : {}),
          ...(creating ? { mode: payload.mode, background_snapshot: payload.snapshot } : { handoff_snapshot: payload.snapshot }) }
        const key = JSON.stringify(settings)
        const previous = gptHandoffAttempt.current
        if (previous?.sourceId === sessionId && previous.settings === key) nextId = previous.nextId
        gptHandoffAttempt.current = { sourceId: sessionId, settings: key, nextId }
        const response = await fetch('/api/cc-session-settings', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ session_id: nextId, ...settings }),
        })
        const result = await response.json().catch(() => null)
        if (!response.ok || !result?.ok) throw new Error(result?.error || '新窗口资料未能确认保存，请重试')
        gptHandoffAttempt.current = null
        if (currentSessionRef.current !== sessionId) return false
        replaceGptHandoffLink(nextId, sessionId)
      } else {
        replaceGptHandoffLink(null, sessionId)
      }
      // 先做 startNewSession 同款重置
      historyAbortRef.current?.abort()
      historyAbortRef.current = null
      setHistoryLoading(false)
      draftsRef.current.set(sessionId, draft)
      abortRef.current?.abort()
      abortRef.current = null
      setSending(false)
      currentSessionRef.current = nextId
      setSessionId(nextId)
      setMessages([])
      setHandoffTranscript(handoffChatTranscript(payload.snapshot))
      setDraft('')
      setError('')
      setStats(EMPTY_STATS)
      setHistoryTurnCount(0)
      setHistoryBeforeId(null)
      setHasEarlierHistory(false)
      setLocalEnginePreference(target)
      setGptModel(useGpt ? choice.model : '')
      setGptEffort(useGpt ? choice.effort : '')
      setPromptModuleOverrides({})
      promptModuleOverridesRef.current = {}
      lastRoundIdRef.current = 0
      setPending([])
      setDecided([])
      setAutoAllowEdits(false)
      setSettingsNote('')
      setWebSettings(webDefaults)
      resumeHintRef.current = ''
      resumeHintLaneIdRef.current = ''
      const defaultPick = creating && target === 'cc'
        ? newClaudePick(upstream, last?.cc, recentWindowModels(sessions, personaId, 'cc'))
        : pickFromConfig(upstream)
      ccRoutePicksRef.current = routePicksFromConfig(upstream)
      ccRoutePicksRef.current[defaultPick.kind] = defaultPick
      ccPickRef.current = defaultPick
      selfhostPickRef.current = pickFromConfig(upstream)
      if (creating) setCredChosen(Boolean(upstream.providers.length || upstream.subscriptionModels.length))
      setPick(defaultPick)
      setMode(payload.mode)
      setIsRolling(false)
      // 日回顾现在与其他 handoff 条目一样逐项选择并进入同一份固定快照，
      // 不再额外初始化「默认最近三天」以免重复注入。
      dailyReviewEnabledRef.current = false

      // 存 handoff 数据，首条 send 时带走
      handoffRef.current = useGpt ? null : { sessionId: nextId, snapshot: payload.snapshot }
      if (useGpt && !choice.model) return 'configure-gpt'
      return true
    },
    [sessionId, draft, upstream, webDefaults, effectiveEngine, personaId, gptModel, gptEffort, sending, historyLoading,
      gptModelSaving, engineSaving, gptAccount.ready, gptAccount.models, sessions],
  )

  /**
   * 改本窗口设置。
   *
   * 三档待遇，界面上要说清楚：
   *   · model / effort / thinking → 打 /api/cc-session-settings，当场生效（换模型会清缓存）
   *   · cc 的 kind / providerId 切换独立 Claude session，并从 Haven 补中间轮次
   *   · selfhost 每轮重新直连，providerId / model 保存到 Haven 后下一轮立即生效
   */
  // 换窗带来的消息只是新会话的上下文，不代表这一窗已经开口。
  // 旧会话从 Haven 读回时 historyTurnCount > 0；本窗发言后会出现非历史消息。
  const sessionStarted =
    historyTurnCount > 0 || messages.some(message => !message.fromHistory)
  // 自建轮次不能锁住 cc 的启动模式；只有 cc 真正开口后才锁。
  const ccSessionStarted = messages.some(
    message => message.role === 'assistant' && message.engine !== 'selfhost' && message.engine !== 'gpt_subscription' && !message.handoff,
  )

  const applyPick = useCallback(
    async (next: Partial<CcUpstreamPick>) => {
      if (effectiveEngine === 'gpt_subscription') return
      if (sending) {
        setSettingsNote('正在回复，结束后才能切换线路')
        return
      }
      const requestedKind = next.kind || pick.kind
      const base = effectiveEngine === 'cc' && requestedKind !== pick.kind
        ? ccRoutePicksRef.current[requestedKind]
        : pick
      const merged: CcUpstreamPick = { ...base, ...next, kind: requestedKind }
      const switchedUpstream = merged.kind !== pick.kind || merged.providerId !== pick.providerId

      if (switchedUpstream) {
        // cc 换站会改变子进程环境变量；selfhost 则只需为下一轮选择新直连目标。
        const models = modelsFor(upstream, merged.kind, merged.providerId)
        if (!models.includes(merged.model)) merged.model = models[0] || ''
        // 用户亲手点过订阅 / api，从这里开始按他选的送
        setCredChosen(true)
      }

      const previousPick = pick
      setPick(merged)
      if (effectiveEngine === 'selfhost') {
        selfhostPickRef.current = merged
        if (merged.kind !== 'api' || !merged.providerId || !merged.model) {
          selfhostPickRef.current = previousPick
          setPick(previousPick)
          setSettingsNote('自建引擎需要选择 api 中转站和模型')
          return
        }
        try {
          const res = await fetch('/api/cc-session-settings', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              session_id: sessionId,
              engine: 'selfhost',
              persona_id: personaId,
              provider_id: merged.providerId,
              model: merged.model,
            }),
          })
          const data = await res.json()
          if (!res.ok || !data.ok) throw new Error(String(data.error || '保存失败'))
          setSettingsNote('已生效')
        } catch (reason) {
          selfhostPickRef.current = previousPick
          setPick(previousPick)
          setSettingsNote(`没有改上：${reason instanceof Error ? reason.message : '保存失败'}`)
        }
        return
      }
      const previousRoutes = ccRoutePicksRef.current
      ccPickRef.current = merged
      ccRoutePicksRef.current = { ...previousRoutes, [merged.kind]: merged }
      setCredChosen(true)

      try {
        const res = await fetch('/api/cc-session-settings', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            session_id: sessionId,
            engine: 'cc',
            persona_id: personaId,
            cred: merged.kind,
            provider_id: merged.providerId,
            model: merged.model,
            effort: merged.effort,
            thinking: merged.thinking,
          }),
        })
        const data = await res.json()
        if (!res.ok || !data.ok) throw new Error(String(data.error || '保存失败'))
        if (data.stats) setStats(data.stats as CcSessionStats)
        else if (switchedUpstream) setStats(EMPTY_STATS)
        setSettingsNote(
          switchedUpstream
            ? '线路已切换；下一句话会恢复目标线路，并补入中间对话'
            : data.applied === false
              ? '已保存，下一句话时生效'
              : '已生效',
        )
      } catch (reason) {
        ccRoutePicksRef.current = previousRoutes
        ccPickRef.current = previousPick
        setPick(previousPick)
        setSettingsNote(`没有改上：${reason instanceof Error ? reason.message : '保存失败'}`)
      }
    },
    [pick, upstream, sessionId, effectiveEngine, personaId, sending],
  )

  const applyWebSettings = useCallback(
    (next: Partial<CcWebSettings>) => {
      if (sessionStarted) {
        setSettingsNote('联网工具配置要新建对话才生效')
        return
      }
      setWebSettings(current =>
        normalizeWebSettings({ ...current, ...next } as Record<string, unknown>),
      )
      setSettingsNote('已应用到这一个窗口；要作为以后默认值，请点“保存为新窗口默认”')
    },
    [sessionStarted],
  )

  const saveWebDefaults = useCallback(async () => {
    setWebSaving(true)
    try {
      const res = await fetch('/api/cc-web-settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(webSettings),
      })
      const data = await res.json()
      if (!data.ok) {
        setSettingsNote(String(data.error || '联网工具默认值保存失败'))
        return
      }
      const saved = normalizeWebSettings(data.settings as Record<string, unknown>)
      setWebDefaults(saved)
      setWebSettings(saved)
      setSettingsNote('已保存为新窗口默认值')
    } catch (error) {
      setSettingsNote((error as Error).message || '联网工具默认值保存失败')
    } finally {
      setWebSaving(false)
    }
  }, [webSettings])

  const gptOptions = { sessionId, personaId, enabled: effectiveEngine === 'gpt_subscription',
    ready: !historyLoading, model: gptModel, effort: gptEffort, mode, messagesRef, currentSessionRef, abortRef, lastRoundIdRef,
    setMessages, setSending, setError, setDraft,
    requestContext: () => ({ include_daily_review: dailyReviewEnabledRef.current,
      ...(handoffRef.current?.sessionId === sessionId ? { handoff_snapshot: handoffRef.current.snapshot } : {}) }),
    accepted: () => { if (handoffRef.current?.sessionId === sessionId) handoffRef.current = null; setWakeFailure(null) }, saved: () => { void refreshSessions() },
    attention: () => { void gptAccount.reload() },
    refreshPermissions: () => { void refreshPending() },
  }
  const gptChat = useGptChat({ ...gptOptions, enabled: gptOptions.enabled && mode !== 'work' })
  const gptWork = useGptWork({ ...gptOptions, enabled: gptOptions.enabled && mode === 'work' })
  const gpt = mode === 'work' ? gptWork : gptChat

  const stop = useCallback(() => {
    if (effectiveEngine === 'gpt_subscription') { void gpt.stop(); return }
    const pendingDeploy = messagesRef.current.find(message => message.deliveryState === 'detached' && message.deploymentRetryAt !== undefined)
    if (pendingDeploy) {
      abortRef.current?.abort(new DOMException('deployment_retry_stopped', 'AbortError'))
      setMessages(previous => previous.map(message => message.id === pendingDeploy.id
        ? { ...message, streaming: false, deploymentRetryAt: undefined, deliveryState: 'persistence_unknown',
            deliveryNote: '已取消自动重发，点重试核对或重新发送。' } : message))
      return
    }
    if (effectiveEngine === 'selfhost') {
      const active = activeTurnRef.current
      abortRef.current?.abort()
      if (active) {
        setMessages(previous => previous.map(message => (
          message.id === active.assistantId
            ? {
                ...message,
                streaming: false,
                interrupted: true,
                deliveryState: 'stopped',
                deliveryNote: '已停止生成；这段未完成回复没有保存。',
              }
            : message
        )))
      }
      return
    }
    // 停止是独立控制请求；断线时同样可以让服务端优雅收尾。
    // 服务端调 interrupt() 优雅收尾 —— 已生成的字留在界面、写进 Haven，上下文也保住。
    // SSE 连接保持开着，等服务端把 done / after 推回来，这一轮才算真正收尾。
    if (stoppingRef.current) return
    stoppingRef.current = true
    const activeController = abortRef.current
    // 优雅停止依赖服务端继续回传 done。部署切流或请求还在等全局锁时，
    // 服务端可能没有可 interrupt 的 SDK 会话；给它几秒收尾，随后强制断流解锁界面。
    setTimeout(() => {
      if (stoppingRef.current && abortRef.current === activeController) activeController?.abort()
    }, 5_000)
    void fetch('/api/cc-stop', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ session_id: sessionId }),
    }).finally(() => {
      stoppingRef.current = false
      recoveryTickRef.current()
    }).catch(() => undefined)
  }, [effectiveEngine, sessionId, gpt.stop])

  const compactNow = useCallback(async (): Promise<{ ok: boolean; compacted: boolean; error: string }> => {
    if (effectiveEngine !== 'cc' || mode !== 'work') {
      return { ok: false, compacted: false, error: '手动压缩只在 CC 工作模式提供' }
    }
    if (sending || stats.busy || stats.compacting) {
      return { ok: false, compacted: false, error: '当前还有一轮未结束，请稍后再压缩' }
    }
    setStats(current => ({ ...current, busy: true, compacting: true }))
    try {
      const response = await fetch('/api/cc-compact', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ session_id: sessionId }),
      })
      const data = await response.json() as {
        ok?: boolean
        compacted?: boolean
        error?: string
        message?: string
        compaction?: CcCompactionEvent | null
        stats?: CcSessionStats
      }
      if (data.stats) setStats(data.stats)
      if (!response.ok || !data.ok) {
        return { ok: false, compacted: false, error: String(data.error || '手动压缩失败') }
      }
      const compaction = data.compaction
      if (compaction) {
        setMessages(previous => [...previous, {
          id: `compact-${compaction.id}`,
          role: 'system',
          text: '',
          compaction,
          laneId: laneIdForPick(pick),
          createdAt: compaction.at,
        }])
      }
      return {
        ok: true,
        compacted: Boolean(data.compacted),
        error: data.compacted ? '' : String(data.message || '当前历史还不足以压缩'),
      }
    } catch (reason) {
      return { ok: false, compacted: false, error: (reason as Error).message || '手动压缩失败' }
    } finally {
      setStats(current => ({ ...current, busy: false, compacting: false }))
    }
  }, [effectiveEngine, mode, pick, sending, sessionId, stats.busy, stats.compacting])

  // POST 和 attach 使用同一套事件处理逻辑，序号与当前气泡一起保存在本地运行态。
  const consumeTurn = useCallback(async (
    body: ReadableStream<Uint8Array>, assistantId: string, requestId: string,
    turnEngine: CcEngine, turnSessionId: string,
  ) => {
    const patch = (fn: (message: CcMessage) => CcMessage) => {
      if (currentSessionRef.current !== turnSessionId) return
      setMessages(previous => previous.map(message => (
        (message.id === assistantId || (message.role === 'assistant' && message.requestId === requestId)) ? fn(message) : message
      )))
    }
    const handlers: SseHandlers = {
    onStart: payload => {
      patch(message => ({
        ...message,
        requestId: String(payload.request_id || requestId),
        engine: turnEngine,
        deliveryState: 'generating',
      }))
    },
    onContext: payload => {
      patch(message => ({ ...message, context: normalizeTurnContext(payload) }))
    },
    onContextSnapshot: payload => {
      const snapshot = payload as unknown as CcContextSnapshot
      patch(message => ({ ...message, contextSnapshot: snapshot }))
      setStats(current => {
        // 服务重启后第一轮流式快照还不知道 SDK 报的上限，会先给回退表的 200k；
        // 同一模型已经知道更大的上限时沿用，等本轮 result 带回真实值
        const known = current.contextSnapshot
        const next = snapshot.source === 'stream' && known?.model === snapshot.model && known.maxTokens > snapshot.maxTokens
          ? {
            ...snapshot,
            maxTokens: known.maxTokens,
            remainingTokens: Math.max(0, known.maxTokens - snapshot.totalTokens),
            percentage: Math.min(100, snapshot.totalTokens / known.maxTokens * 100),
          }
          : snapshot
        return {
          ...current,
          contextSnapshot: next,
          contextTokens: next.totalTokens,
          contextMaxTokens: next.maxTokens,
        }
      })
    },
    onCompact: payload => {
      const compaction = payload as unknown as CcCompactionEvent
      patch(message => ({
        ...message,
        process: [
          ...closeOpenThinking(message.process),
          { type: 'compact', id: compaction.id, compaction },
        ],
        displaySegments: undefined,
        revealDisplaySegments: false,
      }))
      setStats(current => ({
        ...current,
        lastCompaction: compaction,
        compactionCount: current.lastCompaction?.id === compaction.id
          ? current.compactionCount
          : current.compactionCount + 1,
      }))
    },
    onCompactStatus: payload => {
      setStats(current => ({ ...current, compacting: payload.compacting === true }))
    },
    onInit: payload => {
      patch(message => ({
        ...message,
        engine: payload.engine === 'selfhost' ? 'selfhost' : turnEngine,
        providerId: String(payload.provider_id || ''),
        providerLabel: String(payload.provider_label || ''),
        model: String(payload.model || ''),
      }))
    },
    onDelta: payload => {
      const chunk = String(payload.text || '')
      const id = String(payload.id || `text-${Date.now()}`)
      patch(m => {
        const process = closeOpenThinking(m.process)
        const last = process.at(-1)
        const continuesTextSegment = last?.type === 'text' && last.id === id
        let currentText = chunk
        if (continuesTextSegment) {
          currentText = last.text + chunk
          process[process.length - 1] = { ...last, text: currentText }
        } else {
          process.push({ type: 'text', id, text: chunk })
        }
        const displaySegments = buildDisplaySegments(currentText).segments
        return {
          ...m,
          process,
          thinkingMs: thinkingDuration(process) || undefined,
          text: continuesTextSegment || !m.text ? m.text + chunk : `${m.text}\n\n${chunk}`,
          displaySegments,
          revealDisplaySegments: true,
        }
      })
    },
    onRoomEnter: payload => {
      const retractIds = Array.isArray(payload.retractIds) ? payload.retractIds.map(String) : []
      patch(m => {
        const process = (m.process || []).filter(event => !retractIds.includes(event.id))
        return { ...m, thinking: process.filter(event => event.type === 'thinking').map(event => event.text).join(''),
          thinkingMs: thinkingDuration(process) || undefined,
          process: [...closeOpenThinking(process), { type: 'room', id: String(payload.id), roomId: '', roomTitle: '', enteredAt: Number(payload.enteredAt) }],
          displaySegments: undefined, revealDisplaySegments: false }
      })
    },
    onRoomLeave: payload => {
      const door = payload as unknown as Extract<import('./types').CcProcessEvent, { type: 'room' }>
      patch(m => {
        const process = [...(m.process || [])]
        const index = process.findIndex(event => event.id === door.id)
        if (index >= 0) process[index] = door
        else process.push(door)
        return { ...m, process }
      })
    },
    onThinking: payload => {
      const chunk = String(payload.text || '')
      const id = String(payload.id || `thinking-${Date.now()}`)
      const startedAt =
        typeof payload.startedAt === 'number' ? payload.startedAt : Date.now()
      patch(m => {
        const process = [...(m.process || [])]
        const last = process.at(-1)
        if (last?.type === 'thinking' && last.id === id) {
          process[process.length - 1] = { ...last, text: last.text + chunk }
        } else {
          process.push({ type: 'thinking', id, text: chunk, startedAt })
        }
        return {
          ...m,
          thinking: (m.thinking || '') + chunk,
          process,
          displaySegments: undefined,
          revealDisplaySegments: false,
        }
      })
    },
    onUsage: payload => {
      patch(message => ({
        ...message,
        usage: normalizeProviderUsage(payload),
        streaming: false,
        deliveryState: 'saving',
        deliveryNote: '回复已生成，正在保存到 Haven…',
      }))
    },
    onRecall: payload => {
      patch(m => ({ ...m, recall: payload as unknown as CcMessage['recall'] }))
    },
    onTool: payload => {
      const tool = payload as unknown as CcToolEvent
      patch(m => ({
        ...m,
        process: [
          ...closeOpenThinking(m.process, tool.startedAt || Date.now()),
          { type: 'tool', id: `process-${tool.id}`, tool },
        ],
        tools: [...(m.tools || []), tool],
        displaySegments: undefined,
        revealDisplaySegments: false,
      }))
    },
    onToolResult: payload => {
      const id = String(payload.id || '')
      const result =
        typeof payload.result === 'string' && payload.result
          ? payload.result
          : undefined
      const error =
        typeof payload.error === 'string' && payload.error
          ? payload.error
          : undefined
      const status =
        payload.status === 'error' || payload.status === 'denied'
          ? payload.status
          : 'completed'
      const durationMs =
        typeof payload.durationMs === 'number' ? payload.durationMs : undefined
      patch(m => ({
        ...m,
        tools: (m.tools || []).map(tool =>
          tool.id === id
            ? {
                ...tool,
                result: result || tool.result,
                error,
                status,
                durationMs,
              }
            : tool,
        ),
        process: (m.process || []).map(event =>
          event.type === 'tool' && event.tool.id === id
            ? {
                ...event,
                tool: {
                  ...event.tool,
                  result: result || event.tool.result,
                  error,
                  status,
                  durationMs,
                },
              }
            : event,
        ),
      }))
    },
    onPermission: payload => {
      // 有东西要批准了。对话流当场弹卡片（这一轮正停在服务端等）
      const req = payload as unknown as CcPermRequest
      setPending(prev => (prev.some(p => p.id === req.id) ? prev : [...prev, req]))
    },
    onPermissionResolved: payload => {
      // 别的设备点了 / 超时了 —— 把卡片撤掉
      const id = String(payload.id || '')
      setPending(prev => prev.filter(p => p.id !== id))
      void refreshPending()
    },
    onDone: payload => {
      const usage = normalizeProviderUsage(payload.usage)
      const doneStats = payload.stats as CcSessionStats | undefined
      const cacheSnapshot: CcCacheSnapshot | null = doneStats?.cacheRefreshedAt
        ? {
            refreshedAt: doneStats.cacheRefreshedAt,
            systemTtlMs: 60 * 60 * 1000,
            sessionTtlMs: 5 * 60 * 1000,
            model: doneStats.model,
          }
        : null
      const interrupted = payload.interrupted === true
      const interruptedReason = payload.interrupted_reason === 'pro_limit'
        ? 'pro_limit'
        : interrupted
          ? 'user_stop'
          : undefined
      const replayed = payload.idempotent_replay === true
      const continuityTurns = Number(payload.continuity_turns || 0)
      const roundId = Number(payload.round_id || 0)
      const savedUserMessageId = String(payload.user_message_id || '')
      const savedAssistantMessageId = String(payload.assistant_message_id || '')
      const displaySegments = normalizeDisplaySegments(payload.display_segments)
      const nextWake = payload.next_wake && typeof payload.next_wake === 'object'
        ? payload.next_wake as Record<string, unknown>
        : null
      if (roundId > 0) lastRoundIdRef.current = Math.max(lastRoundIdRef.current, roundId)
      patch(m => {
        const process = closeOpenThinking(m.process)
        return {
          ...m,
          id: savedAssistantMessageId || m.id,
          renderKey: m.renderKey || m.id,
          process,
          streaming: false,
          usage: usage || m.usage,
          cacheSnapshot: cacheSnapshot || m.cacheSnapshot,
          interrupted: interrupted || m.interrupted,
          interruptedReason: interruptedReason || m.interruptedReason,
          thinkingMs: thinkingDuration(process) || undefined,
          roundId: roundId || m.roundId,
          deliveryState: replayed ? 'replayed' : 'saved',
          displaySegments: displaySegments?.segments || m.displaySegments,
          revealDisplaySegments: m.revealDisplaySegments,
          wakeOps: parseWakeOps(payload.wake_ops) || m.wakeOps,
          nextWake: nextWake && typeof nextWake.at === 'string' && nextWake.at
            ? { at: nextWake.at, reason: String(nextWake.reason || '') }
            : m.nextWake,
          deliveryNote: interruptedReason === 'pro_limit'
            ? m.text.trim()
              ? 'Pro 额度中断；已生成内容和用户消息均已保存到 Haven'
              : 'Pro 额度不足，未生成回复；用户消息已保存到 Haven'
            : replayed
            ? '已从 Haven 幂等重放，没有重复生成或写入。'
            : continuityTurns > 0
              ? `已向当前 CC 线路补入其他线路期间 ${continuityTurns} 轮对话；已保存到 Haven`
              : '已保存到 Haven',
        }
      })
      if (savedUserMessageId) {
        setMessages(previous => previous.map(message => (
          message.role === 'user' && message.requestId === requestId ? { ...message, id: savedUserMessageId, renderKey: message.renderKey || message.id } : message
        )))
      }
      if (doneStats) setStats(doneStats)
    },
    onAfter: payload => {
      // done 之后的收尾（写库 + 上下文用量）。到这儿输入框早就解锁了，
      // 这个事件只更新顶部那几个数字和会话列表。
      if (payload.stats) setStats(payload.stats as CcSessionStats)
      if (turnEngine === 'cc' && pick.kind === 'subscription') void refreshProUsage()
      void refreshSessions()
    },
    onError: payload => {
      const delivery = deliveryFromError(payload)
      if (delivery.keepGenerated) {
        // 已经生成的正文、thinking 和工具过程留在原消息位置；错误原因显示在
        // 消息自己的状态栏，不再把半截正文挪进页面顶部的红色错误框。
        setError('')
        patch(message => {
          const process = closeOpenThinking(message.process)?.map(event => (
            event.type === 'tool' && event.tool.status === 'running'
              ? {
                  ...event,
                  tool: {
                    ...event.tool,
                    status: 'error' as const,
                    error: event.tool.error || '本轮异常结束，工具未完成',
                  },
                }
              : event
          ))
          return {
            ...message,
            process,
            tools: message.tools?.map(tool => tool.status === 'running'
              ? {
                  ...tool,
                  status: 'error' as const,
                  error: tool.error || '本轮异常结束，工具未完成',
                }
              : tool),
            streaming: false,
            thinkingMs: thinkingDuration(process) || undefined,
            deliveryState: delivery.state,
            deliveryNote: delivery.note,
          }
        })
      } else {
        setError(delivery.note)
        setMessages(prev => prev.filter(message => message.id !== assistantId))
      }
    },
  }
    const guarded = Object.fromEntries(Object.entries(handlers).map(([key, handler]) => [key, (payload: Record<string, unknown>) => {
      if (currentSessionRef.current === turnSessionId) handler(payload)
    }])) as SseHandlers
    await consumeSseStream(body, guarded, turnEngine === 'cc' ? {
      after: turnSeqRef.current.get(requestId) || 0,
      received: seq => turnSeqRef.current.set(requestId, seq),
    } : undefined)
  }, [pick.kind, refreshPending, refreshProUsage, refreshSessions])

  const send = useCallback(
    async (rawText: string, retry?: RetryTurn, selectedAttachments: CcAttachment[] = [], onGptAccepted?: () => void, voiceId?: string) => {
      if (engineSaving || gptModelSaving || historyLoading) return
      if (effectiveEngine === 'gpt_subscription' && !retry) {
        if (!gptReady) {
          setError(`${gptConnectionLabel(gptAccount.connection, gptAccount.loading)}。请打开本窗设置，检查授权并保存当前账号可用的模型。`)
          return
        }
        await gpt.send(rawText, selectedAttachments, undefined, onGptAccepted, voiceId)
        return
      }
      const text = rawText.trim()
      const attachmentIds = retry?.attachmentIds || selectedAttachments.map(item => item.id)
      if ((!text && attachmentIds.length === 0) || sending || !sessionId
        || messagesRef.current.some(message => message.deliveryState === 'detached' && message.requestId !== retry?.requestId)) return

      const requestId = retry?.requestId || newTurnRequestId(voiceId)
      const expectedLastRoundId = retry?.expectedLastRoundId ?? lastRoundIdRef.current
      const turnEngine = retry?.engine || effectiveEngine
      const turnPick = { ...pick }
      const userMsg: CcMessage = {
        id: localId(),
        role: 'user',
        requestId,
        text,
        attachments: selectedAttachments,
        createdAt: Date.now(),
      }
      const retryMessage = retry ? messagesRef.current.find(message => message.id === retry.assistantId) : undefined
      const assistantId = retry?.assistantId || localId()
      const assistantMsg: CcMessage = {
        id: assistantId,
        role: 'assistant',
        text: '',
        createdAt: retryMessage?.createdAt || Date.now(),
        deploymentRetryAt: retryMessage?.deploymentRetryAt,
        streaming: true,
        tools: [],
        process: [],
        engine: turnEngine,
        laneId: turnEngine === 'cc' ? laneIdForPick(turnPick) : undefined,
        requestId,
        deliveryState: 'generating',
        retryText: text,
        retryExpectedLastRoundId: expectedLastRoundId,
        retryAttachmentIds: attachmentIds,
      }
      if (retry) {
        setMessages(previous => previous.map(message => message.id === assistantId ? assistantMsg : message))
      } else {
        setMessages(prev => [...prev, userMsg, assistantMsg])
      }
      setDraft('')
      if (voiceId) onGptAccepted?.()
      setSending(true)
      setError('')
      activeTurnRef.current = { assistantId, engine: turnEngine }

      const ac = new AbortController()
      abortRef.current = ac
      // 服务端明确回了 HTTP 错误 = 这一轮没开始，照原样报错；只有连接中途断了才算 detached。
      let rejectedByServer = false
      let deploymentWaiting = retryMessage?.deploymentRetryAt !== undefined

      try {
        const endpoint = turnEngine === 'selfhost' ? '/api/cc-chat-selfhost' : '/api/cc-chat'
        const strictPayload = {
          session_id: sessionId,
          request_id: requestId,
          expected_last_round_id: expectedLastRoundId,
          persona_id: personaId,
          text,
          attachment_ids: attachmentIds,
          mode,
          include_daily_review: dailyReviewEnabledRef.current,
          ...(handoffRef.current?.sessionId === sessionId ? {
            handoff_snapshot: handoffRef.current.snapshot,
          } : {}),
        }
        const res = await fetchWithDeploymentRetry(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          // persona_id 每轮都带上：服务端按它取提示词/记忆/引擎。
          // 会话中途换人不生效（子进程已经起来了），服务端会沿用第一轮那个。
          //
          // 每轮带当前手动选择。mode 仍由窗口锁定；cred / provider_id 改变时，
          // 服务端切到目标线路自己的 Claude session，不跨凭据复用 query。
          body: JSON.stringify(turnEngine === 'selfhost' ? strictPayload : {
            ...strictPayload,
            // 没人定过就不送 cred，让服务端照协作者的 engine 走
            ...(credChosen ? { cred: pick.kind === 'subscription' ? 'subscription' : 'api' } : {}),
            provider_id: pick.providerId,
            model: pick.model,
            effort: pick.effort,
            thinking: pick.thinking,
            web_search_enabled: webSettings.searchEnabled,
            web_fetch_enabled: webSettings.fetchEnabled,
            web_max_searches: webSettings.maxSearchesPerTurn,
            web_max_fetches: webSettings.maxFetchesPerTurn,
            web_fetch_target_tokens: webSettings.fetchTargetTokens,
            web_max_sources: webSettings.maxDisplayedSources,
            web_domain_mode: webSettings.domainMode,
            web_domains: webSettings.domains,
            // 第 5 条：进程已丢时靠它 resume 接回上下文；有活进程服务端会忽略
            ...(resumeHintRef.current ? { resume_hint: resumeHintRef.current } : {}),
            ...(resumeHintLaneIdRef.current ? { resume_hint_lane_id: resumeHintLaneIdRef.current } : {}),
          }),
          signal: ac.signal,
        }, startedAt => {
          deploymentWaiting = true
          if (currentSessionRef.current === sessionId) setMessages(previous => previous.map(message => message.id === assistantId
            ? { ...message, streaming: true, deliveryState: 'detached', deliveryNote: DEPLOY_RETRY_NOTE,
                deploymentRetryAt: startedAt, detachedAt: startedAt } : message))
        }, retryMessage?.deploymentRetryAt)
        deploymentWaiting = false
        setMessages(previous => previous.map(message => message.id === assistantId
          ? { ...message, deliveryState: 'generating', deliveryNote: undefined, deploymentRetryAt: undefined } : message))
        if (!res.ok || !res.body) {
          rejectedByServer = true
          const detail = await res.text().catch(() => '')
          throw new Error(detail.slice(0, 200) || `HTTP ${res.status}`)
        }

        // 5.5：handoff 只随首条带一次，发出去就清
        if (handoffRef.current?.sessionId === sessionId) handoffRef.current = null

        // SSE 消费（读流 → 切帧 → 按事件分发）在 ccSseConsumer 里，
        // 这里只写「每个事件怎么改界面状态」。
        // 只有「流结束却没收到完成事件」才会抛错 —— 见下面 catch。
        await consumeTurn(res.body, assistantId, requestId, turnEngine, sessionId)
      } catch (e) {
        if (currentSessionRef.current !== sessionId) return
        const err = e as Error
        if (ac.signal.aborted && ac.signal.reason?.message === 'deployment_retry_stopped') {
          // Stop cancelled an unstarted deployment retry; retain its manual retry entry.
        } else if (err instanceof DeploymentRetryTimeout) {
          setMessages(previous => previous.map(message => message.id === assistantId ? {
            ...message, streaming: false, deliveryState: 'persistence_unknown', deliveryNote: err.message,
            deploymentRetryAt: undefined,
          } : message))
        } else if (deploymentWaiting || (turnEngine === 'cc' && !rejectedByServer)) {
          setMessages(previous => previous.map(message => message.id === assistantId ? {
            ...message, streaming: false, deliveryState: 'detached', detachedAt: message.detachedAt ?? Date.now(),
            deliveryNote: deploymentWaiting ? DEPLOY_RETRY_NOTE : '连接断了，这一轮还在继续，回到页面会自动接上',
          } : message))
        } else if (err.name === 'AbortError') {
          setMessages(previous => previous.flatMap(message => {
            if (message.id !== assistantId) return [message]
            if (!message.text && !message.thinking) return []
            return [{ ...message, streaming: false, interrupted: true, deliveryState: 'stopped',
              deliveryNote: '已停止生成；这段未完成回复没有保存。' }]
          }))
        } else {
          setError(err.message || String(err))
          setMessages(previous => previous.filter(message => message.id !== assistantId))
        }
      } finally {
        // 旧会话的 finally 不能解锁刚切入窗口的新连接。
        if (abortRef.current === ac) {
          abortRef.current = null
          activeTurnRef.current = null
          stoppingRef.current = false
          if (currentSessionRef.current === sessionId) setSending(false)
        }
      }
    },
    [sessionId, sending, personaId, refreshSessions, refreshPending, refreshProUsage, mode, pick, credChosen, webSettings, effectiveEngine, consumeTurn, gpt.send, engineSaving, gptModelSaving, historyLoading, gptReady, gptAccount.connection, gptAccount.loading],
  )

  const recoverTurn = useCallback(async () => {
    if (!sessionId || historyLoading
      || document.visibilityState !== 'visible' || recoveringRef.current || abortRef.current) return
    recoveringRef.current = true
    const turnSessionId = sessionId
    const isCurrent = () => currentSessionRef.current === turnSessionId
    try {
      const pendingDeploy = messagesRef.current.find(message => message.deliveryState === 'detached' && message.deploymentRetryAt !== undefined)
      if (pendingDeploy?.requestId && pendingDeploy.retryText && pendingDeploy.retryExpectedLastRoundId != null && pendingDeploy.engine) {
        void send(pendingDeploy.retryText, { assistantId: pendingDeploy.id, requestId: pendingDeploy.requestId,
          expectedLastRoundId: pendingDeploy.retryExpectedLastRoundId, engine: pendingDeploy.engine,
          attachmentIds: pendingDeploy.retryAttachmentIds || [] })
        return
      }
      if (effectiveEngine !== 'cc') return
      const response = await fetch(`/api/cc-chat?session_id=${encodeURIComponent(sessionId)}`, { cache: 'no-store' })
      const payload = await response.json()
      if (!response.ok || !payload.ok || !isCurrent() || abortRef.current) return
      setStats(payload.stats as CcSessionStats)
      const active = payload.active_turn as { request_id: string; user_text: string; attachment_ids: string[]; started_at: number } | null
      if (active) {
        const requestId = active.request_id
        let assistant = messagesRef.current.find(message => message.role === 'assistant' && message.requestId === requestId)
        if (!assistant) {
          turnSeqRef.current.delete(requestId)
          const user: CcMessage = { id: localId(), role: 'user', requestId, text: active.user_text, createdAt: active.started_at }
          assistant = { id: localId(), role: 'assistant', requestId, text: '', createdAt: active.started_at,
            engine: 'cc', tools: [], process: [], streaming: true, deliveryState: 'generating',
            retryText: active.user_text, retryAttachmentIds: active.attachment_ids,
            retryExpectedLastRoundId: lastRoundIdRef.current }
          const placeholder = assistant
          setMessages(previous => [...previous.filter(message => message.requestId !== requestId), user, placeholder])
        }
        if (waitingHavenRef.current.has(requestId)) return
        const assistantId = assistant.id
        const ac = new AbortController()
        abortRef.current = ac
        activeTurnRef.current = { assistantId, engine: 'cc' }
        setSending(true)
        const detach = () => {
          if (isCurrent()) setMessages(previous => previous.map(message =>
            message.role === 'assistant' && message.requestId === requestId && !['saved', 'replayed'].includes(message.deliveryState || '')
              ? { ...message, streaming: false, deliveryState: 'detached', detachedAt: message.detachedAt ?? Date.now(), deliveryNote: '连接断了，这一轮还在继续，回到页面会自动接上' }
              : message))
        }
        try {
          const attached = await fetch(`/api/cc-chat/attach?session_id=${encodeURIComponent(sessionId)}&request_id=${encodeURIComponent(requestId)}&after_seq=${turnSeqRef.current.get(requestId) || 0}`,
            { signal: ac.signal, cache: 'no-store' })
          if (!isCurrent()) { ac.abort(); return }
          if (!attached.ok || !attached.body) {
            const failure = await attached.json().catch(() => ({}))
            if (failure.reason === 'truncated') waitingHavenRef.current.add(requestId)
            detach(); return
          }
          setMessages(previous => previous.map(message => message.id === assistantId
            ? { ...message, streaming: true, deliveryState: 'generating', deliveryNote: undefined, detachedAt: undefined } : message))
          await consumeTurn(attached.body, assistantId, requestId, 'cc', turnSessionId)
        } catch { detach() }
        finally {
          if (abortRef.current === ac) {
            abortRef.current = null
            activeTurnRef.current = null
            stoppingRef.current = false
            if (isCurrent()) setSending(false)
          }
        }
      } else {
        const detached = messagesRef.current.filter(message => message.deliveryState === 'detached')
        if (!detached.length) return
        // 重新按 round 拉取；同 request_id 的完整轮次原位替换，不重复追加。
        const result = await fetch(`/api/cc-turns?session_id=${encodeURIComponent(sessionId)}&after_round_id=${lastRoundIdRef.current}&limit=100&raw=1`, { cache: 'no-store' })
        const data = await result.json()
        if (!result.ok || !data.ok || !Array.isArray(data.turns) || !isCurrent()) return
        const turns = data.turns as HavenTurnRow[]
        const incoming = turnsToMessages(turns)
        const found = new Set(turns.map(turn => turn.request_id).filter(Boolean))
        for (const message of detached) if (message.requestId) waitingHavenRef.current.delete(message.requestId)
        setMessages(previous => mergeTurnMessages(previous, incoming).map(message =>
          message.deliveryState === 'detached'
            ? found.has(message.requestId)
              ? { ...message, streaming: false, deliveryState: 'saved', deliveryNote: '已保存到 Haven' }
              : detachedWaitExpired(message.detachedAt ?? Date.now())
                ? { ...message, streaming: false, deliveryState: 'persistence_unknown', deliveryNote: '这一轮没有保存下来，点重试核对或重新发送。' }
                : { ...message, detachedAt: message.detachedAt ?? Date.now() }
            : message))
        lastRoundIdRef.current = turns.reduce((value, turn) => Math.max(value, Number(turn.round_id || 0)), lastRoundIdRef.current)
        void refreshSessions()
      }
    } catch { /* 网络仍不可用，保持 detached，下一次可见/轮询继续。 */ }
    finally { recoveringRef.current = false }
  }, [sessionId, effectiveEngine, historyLoading, consumeTurn, refreshSessions, send])

  // 主动放开隐藏页面的本地订阅；回来立即重接，避免旧 fetch 在 iOS 上挂起。
  useEffect(() => {
    if (effectiveEngine !== 'cc') return
    const hidden = () => { if (document.visibilityState === 'hidden') abortRef.current?.abort() }
    document.addEventListener('visibilitychange', hidden)
    return () => document.removeEventListener('visibilitychange', hidden)
  }, [effectiveEngine])

  recoveryTickRef.current = () => { void recoverTurn() }
  useEffect(() => {
    const tick = () => { void recoverTurn() }
    const visible = () => { if (document.visibilityState === 'visible') tick() }
    const initial = window.setTimeout(tick, 0)
    // 定时轮询只为等 detached 轮次收尾；进入窗口、回到页面、获得焦点时照常各查一次。
    const timer = window.setInterval(() => {
      if (messagesRef.current.some(message => message.deliveryState === 'detached')) tick()
    }, 5_000)
    window.addEventListener('focus', tick)
    document.addEventListener('visibilitychange', visible)
    return () => {
      window.clearTimeout(initial); window.clearInterval(timer)
      window.removeEventListener('focus', tick)
      document.removeEventListener('visibilitychange', visible)
    }
  }, [recoverTurn])

  const retryPersistence = useCallback((message: CcMessage) => {
    if (message.engine === 'gpt_subscription') {
      if (message.gptRetryRequest) void gpt.send(message.gptRetryRequest.text, [], message.gptRetryRequest)
      else void gpt.recover(message)
      return
    }
    if (!message.requestId || !message.retryText || message.retryExpectedLastRoundId == null || !message.engine) return
    void send(message.retryText, {
      assistantId: message.id,
      requestId: message.requestId,
      expectedLastRoundId: message.retryExpectedLastRoundId,
      engine: message.engine,
      attachmentIds: message.retryAttachmentIds || [],
    })
  }, [send, gpt.send, gpt.recover])

  const clearAttachment = useCallback(async (messageId: string, attachmentId: string) => {
    try {
      const response = await fetch(`/api/cc-attachments/${encodeURIComponent(attachmentId)}`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ session_id: sessionId }),
      })
      const payload = await response.json().catch(() => ({})) as Record<string, unknown>
      if (!response.ok || payload.ok !== true) throw new Error(String(payload.error || '清除内容失败'))
      setMessages(previous => previous.map(message => message.id === messageId
        ? {
            ...message,
            attachments: message.attachments?.map(item => item.id === attachmentId
              ? { ...item, cleared: true, previewUrl: undefined }
              : item),
          }
        : message))
      return true
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '清除内容失败')
      return false
    }
  }, [sessionId])

  const clearAttachmentsByKind = useCallback(async (kind: 'image' | 'file') => {
    const label = kind === 'image' ? '图片' : '文件'
    try {
      const response = await fetch('/api/cc-attachments', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ session_id: sessionId, all: true, kind }),
      })
      const payload = await response.json().catch(() => ({})) as Record<string, unknown>
      if (!response.ok || payload.ok !== true) throw new Error(String(payload.error || `清除窗口${label}失败`))
      setMessages(previous => previous.map(message => ({
        ...message,
        attachments: message.attachments?.map(item => item.kind === kind
          ? { ...item, cleared: true, previewUrl: undefined }
          : item),
      })))
      return true
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : `清除窗口${label}失败`)
      return false
    }
  }, [sessionId])

  const activeImageCount = messages.reduce((count, message) => count
    + (message.attachments || []).filter(item => item.kind === 'image' && !item.cleared).length, 0)
  const activeFileCount = messages.reduce((count, message) => count
    + (message.attachments || []).filter(item => item.kind === 'file' && !item.cleared).length, 0)

  // 轮数取两者的大者：进程活着时它自己的计数是准的（这一轮刚加完，库还没写）；
  // 进程没了就用历史行数。
  const mergedStats: CcSessionStats = {
    ...stats,
    turnCount: Math.max(stats.turnCount, historyTurnCount),
  }
  const sessionTitle = sessions.find(session => session.session_id === sessionId)?.title
    || messages.find(message => message.role === 'user' && !message.handoff)?.text.slice(0, 80)
    || '新对话'
  const activeSessionSource = sessions.find(session => session.session_id === sessionId)?.source || ''
  const latestTurn = [...messages].reverse().find(message => message.role === 'assistant' && !message.handoff)

  return {
    sessionId,
    sessions,
    deletedSessions,
    deletedSessionsTotal,
    deletedSessionsLoadingMore,
    sessionsTotal,
    sessionsLoadingMore,
    sessionsLoading,
    sessionActionNote,
    sessionTitle,
    activeSessionSource,
    gptWakeFailure: effectiveEngine === 'gpt_subscription' && wakeFailure?.session === sessionId ? wakeFailure.kind : null,
    messages,
    handoffTranscript,
    historyLoading,
    earlierHistoryLoading,
    hasEarlierHistory,
    loadEarlierHistory,
    loadHistoryDay,
    historyDays,
    gapDayLoading,
    loadGapDay,
    draft,
    setDraft,
    sending: sending || messages.some(message => message.deliveryState === 'detached'),
    stats: mergedStats,
    proUsage,
    refreshProUsage,
    error,
    setError,
    send,
    stop,
    compactNow,
    switchSession,
    startNewSession,
    renameSession,
    pinSession,
    deleteSession,
    permanentlyDeleteSession,
    loadMoreSessions,
    loadMoreDeletedSessions,
    localEnginePreference,
    effectiveEngine,
    engineSaving,
    gptModel,
    gptEffort,
    gptModelSaving,
    gptAccount,
    gptReady,
    saveGptModel,
    changeEngine,
    promptModuleOverrides,
    promptModulesSaving,
    setPromptModuleEnabled,
    latestTurn,
    retryPersistence,
    clearAttachment,
    clearAttachmentsByKind,
    activeImageCount,
    activeFileCount,
    isRemote,
    // 5.2：模式 + 本窗口设置
    mode,
    setMode,
    /** cc 已经在这个窗口开口 —— 模式和联网工具不能再改。 */
    modeLocked: ccSessionStarted || (effectiveEngine === 'gpt_subscription' && sessionStarted),
    /** 生成期间不允许换线路；空闲时 Pro / API / selfhost 都可手动往返。 */
    providerLocked: providerSelectionLocked(effectiveEngine, sending || messages.some(message => message.deliveryState === 'detached')),
    upstream,
    upstreamLoaded,
    pick,
    applyPick,
    webSettings,
    applyWebSettings,
    saveWebDefaults,
    webSaving,
    settingsNote,
    setSettingsNote,
    // 第 5 步
    pending,
    decided,
    autoAllowEdits,
    answerPermission,
    stopAutoAllow,
    refreshPending,
    // 5.5 换窗 handoff
    startWithHandoff,
    isRolling,
  }
}
