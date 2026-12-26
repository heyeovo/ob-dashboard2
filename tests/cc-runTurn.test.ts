import { createTurnBroadcast, publishTurn, turnStream, finishTurn } from '@/app/lib/cc/turnBroadcast'
// runTurn（单轮 cc 对话执行器）的集成测试（9.5 步建）。
//
// 思路：mock 掉 @anthropic-ai/claude-agent-sdk 的 query（不真起子进程、不花钱），
// 用「脚本」控制它吐出来的 SDK 消息序列，跑**真实**的 runTurn —— 真实
// ccSession / ccChannel / processCollector 都在路径上，只有网络和子进程是假的。
//
// 覆盖架构 handoff（HANDOFF-cc架构优化.md）第 9.5 步列的关键集成测试：
//   1. 普通文本回复
//   2. thinking → tool → thinking → reply 的顺序还原
//   3. 一轮连续两个工具
//   4. 工具返回错误后模型仍继续
//   5. tool_result 后自动续写，不等待下一条用户消息
//   6. 显式取消后释放 busy（同一会话可立即再发）
//   7. provider 503 后能立即发起下一轮，错误轮次不写入 Haven
// 第 8 条（旧历史无 process 仍能正常展示）在 tests/cc-history.test.ts。

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { latestApiSource, prepareApiSwitch } from '@/app/lib/cc/providerSwitch'
import { createRollingHistorySeed, materializeRollingNativeSession, nativeClaudeSessionFile, RollingSeedStore } from '@/app/lib/cc/rollingHistory'
import { appendRollingArchive, createArchiveRevisionSeed, inheritProviderArchive, readRollingArchive } from '@/app/lib/cc/rollingArchive'
import { runTurn, type RunTurnInput } from '@/app/lib/cc/runTurn'
import { applyRuntimeSettings, dropSession, getProUsage } from '@/app/lib/ccSession'
import { DEFAULT_WEB_SETTINGS } from '@/app/cc/webSettings'
import type { TurnConfig } from '@/app/lib/cc/ccOptions'
import { DISPLAY_SEGMENTS_VERSION } from '@/app/lib/cc/displaySegments'
import { getSessionMessages, type SDKMessage, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'

/* ── mock SDK：query 按全局脚本吐消息 ── */

const sdk = vi.hoisted(() => ({
  /** 当前脚本。query 被调用时按它造迭代器。 */
  script: [] as unknown[],
  queryCalls: 0,
  promptIterators: [] as AsyncIterator<SDKUserMessage>[],
  queryOptions: [] as Array<Record<string, unknown>>,
  usageResult: null as Record<string, unknown> | null,
  closeCalls: 0,
}))

vi.mock('@anthropic-ai/claude-agent-sdk', async importOriginal => ({
  ...await importOriginal<typeof import('@anthropic-ai/claude-agent-sdk')>(),
  query: ({ prompt, options }: { prompt: AsyncIterable<SDKUserMessage>; options: Record<string, unknown> }) => {
    sdk.queryCalls += 1
    sdk.promptIterators.push(prompt[Symbol.asyncIterator]())
    sdk.queryOptions.push(options)
    const iter = makeIterator(sdk.script)
    return {
      [Symbol.asyncIterator]: () => iter,
      interrupt: async () => undefined,
      setModel: async () => undefined,
      applyFlagSettings: async () => undefined,
      setMaxThinkingTokens: async () => undefined,
      close: () => { sdk.closeCalls += 1 },
      usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => sdk.usageResult,
    }
  },
}))

/** 按脚本造异步迭代器。元素带 _hang 标记时永不 resolve（等 abort 触发）。 */
function makeIterator(script: unknown[]) {
  let i = 0
  return {
    next: () => {
      if (i >= script.length) return Promise.resolve({ done: true, value: undefined })
      const item = script[i++]
      if (item && (item as { _hang?: boolean })._hang) return new Promise(() => undefined)
      if (item && (item as { _setTime?: string })._setTime) {
        vi.setSystemTime(new Date((item as { _setTime: string })._setTime))
        return (makeIterator(script.slice(i))).next()
      }
      return Promise.resolve({ done: false, value: item })
    },
    return: () => Promise.resolve({ done: true, value: undefined }),
  }
}

/* ── mock Haven 网络 ── */

const turns = vi.hoisted(() => ({
  recordTurn: vi.fn(),
  getSession: vi.fn(),
  listAllTurns: vi.fn(),
  listTurns: vi.fn(),
  updatePersonaFromExchange: vi.fn(),
  acceptUserActivity: vi.fn(),
  getAgentWakeSchedule: vi.fn(),
}))

vi.mock('@/app/lib/havenTurns', () => ({
  recordTurnStrict: turns.recordTurn,
  getConversationSession: turns.getSession,
  listAllTurns: turns.listAllTurns,
  listTurns: turns.listTurns,
  updatePersonaFromExchange: turns.updatePersonaFromExchange,
  acceptUserActivityAndCancelSilence: turns.acceptUserActivity,
  getAgentWakeSchedule: turns.getAgentWakeSchedule,
}))

const recall = vi.hoisted(() => ({ run: vi.fn() }))

vi.mock('@/app/lib/havenRecall', () => ({
  recallForPrompt: recall.run,
}))

/* ── 消息构造 ── */

function initMsg(sessionId = 'cc-test-1'): SDKMessage {
  return {
    type: 'system',
    subtype: 'init',
    claude_code_version: 'test',
    model: 'test-model',
    cwd: 'C:\\Users\\test',
    session_id: sessionId,
  } as SDKMessage
}

function textDelta(text: string): SDKMessage {
  return {
    type: 'stream_event',
    event: { type: 'content_block_delta', delta: { type: 'text_delta', text } },
  } as SDKMessage
}

function thinkingDelta(text: string): SDKMessage {
  return {
    type: 'stream_event',
    event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: text } },
  } as SDKMessage
}

function messageStart(usage: Record<string, unknown>): SDKMessage {
  return {
    type: 'stream_event',
    event: { type: 'message_start', message: { usage } },
  } as SDKMessage
}

function messageDelta(usage: Record<string, unknown>): SDKMessage {
  return {
    type: 'stream_event',
    event: { type: 'message_delta', usage },
  } as SDKMessage
}

function compactBoundary(
  trigger: 'manual' | 'auto',
  preTokens: number,
  postTokens: number | null,
): SDKMessage {
  return {
    type: 'system',
    subtype: 'compact_boundary',
    uuid: `compact-${trigger}`,
    compact_metadata: {
      trigger,
      pre_tokens: preTokens,
      post_tokens: postTokens,
      duration_ms: 1200,
    },
  } as SDKMessage
}

function toolUse(id: string, name: string, input: unknown = {}): SDKMessage {
  return {
    type: 'assistant',
    message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] },
  } as SDKMessage
}

function toolResult(id: string, content: unknown, isError = false): SDKMessage {
  return {
    type: 'user',
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: id, content, is_error: isError }],
    },
  } as SDKMessage
}

function resultMsg(
  subtype = 'success',
  isError = false,
  errors: string[] = [],
): SDKMessage {
  return {
    type: 'result',
    subtype,
    is_error: isError,
    errors,
    num_turns: 1,
    duration_ms: 100,
    total_cost_usd: 0.01,
    usage: {
      input_tokens: 10,
      output_tokens: 20,
      cache_read_input_tokens: 5,
      cache_creation_input_tokens: 30,
      cache_creation: {
        ephemeral_1h_input_tokens: 10,
        ephemeral_5m_input_tokens: 20,
      },
    },
  } as SDKMessage
}

/* ── runTurn 驱动 ── */

function makeConfig(overrides: Partial<TurnConfig> = {}): TurnConfig {
  return {
    sessionId: 'ob2-test-session',
    mode: 'chat',
    personaAppend: '',
    systemPromptKey: '',
    modelSurfaceKey: '',
    mcpDefinitionKey: 'test-mcp-surface',
    cwd: 'C:\\Users\\test\\repo',
    additionalDirectories: [],
    sdkModel: 'test-model',
    effort: '',
    thinking: true,
    sdkMcpServers: {},
    disabledTools: [],
    webSettings: DEFAULT_WEB_SETTINGS,
    permanentAllowRules: [],
    cred: 'api',
    laneId: 'api:default',
    envOverrides: {},
    model: 'test-model',
    providerId: '',
    providerLabel: '',
    ...overrides,
  }
}

type RunHandle = {
  promise: ReturnType<typeof runTurn>
  events: Array<{ event: string; data: Record<string, unknown> }>
  ac: AbortController
  closed: boolean
}

function driveTurn(
  script: SDKMessage[],
  options: Partial<RunTurnInput> = {},
): RunHandle {
  const sessionId = options.sessionId || 'ob2-test-session'
  sdk.script = script
  const events: Array<{ event: string; data: Record<string, unknown> }> = []
  const ac = new AbortController()
  const handle: RunHandle = {
    promise: Promise.resolve() as never,
    events,
    ac,
    closed: false,
  }
  handle.promise = runTurn({
    sessionId,
    requestId: options.requestId || 'request-test-1',
    expectedLastRoundId: options.expectedLastRoundId ?? 0,
    personaId: options.personaId || 'ombre',
    text: options.text || '你好',
    persona: options.persona ?? null,
    config: options.config || makeConfig({ sessionId }),
    signal: options.signal || ac.signal,
    // 跟真实 route 的 send 一样：调用时就序列化（模拟 SSE 编码时机）。
    // 不能存对象引用 —— 服务端后续会原地改 tool.status 等字段，
    // 已推给前端的事件不该跟着变。
    send: (event, data) => {
      events.push({ event, data: JSON.parse(JSON.stringify(data)) as Record<string, unknown> })
      options.send?.(event, data)
    },
    close: () => {
      handle.closed = true
    },
    stamp: () => undefined,
    resumeHint: options.resumeHint,
    turnKind: options.turnKind,
    persistTurn: options.persistTurn,
  })
  return handle
}

function eventNames(handle: RunHandle): string[] {
  return handle.events.map(e => e.event)
}

let rollingTestConfigDir = ''
let originalClaudeConfigDir: string | undefined

beforeEach(async () => {
  originalClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR
  rollingTestConfigDir = await mkdtemp(path.join(tmpdir(), 'ob2-run-turn-'))
  process.env.CLAUDE_CONFIG_DIR = rollingTestConfigDir
  sdk.script = []
  sdk.queryCalls = 0
  sdk.promptIterators = []
  sdk.queryOptions = []
  sdk.usageResult = {
    subscription_type: 'pro', rate_limits_available: true,
    rate_limits: {
      five_hour: { utilization: 25, resets_at: '2026-08-22T08:00:00Z' },
      seven_day: { utilization: 40, resets_at: '2026-08-29T08:00:00Z' },
    },
  }
  sdk.closeCalls = 0
  recall.run.mockReset()
  recall.run.mockResolvedValue({
    ok: false,
    error: '',
    additionalContext: '',
    cardCount: 0,
    chars: 0,
    elapsedMs: 0,
    domains: [],
    recalledIds: [],
  })
  turns.recordTurn.mockReset()
  turns.recordTurn.mockResolvedValue({
    ok: true,
    stored: true,
    turnId: 1,
    roundId: 1,
    elapsedMs: 1,
    error: '',
    httpStatus: null,
    idempotentReplay: false,
    code: '',
    details: {},
  })
  turns.getSession.mockReset()
  turns.getSession.mockResolvedValue({
    ok: true,
    found: true,
    session: {
      profile_id: 'default',
      session_id: 'ob2-test-session',
      persona_id: 'ombre',
      title: '',
      local_engine_preference: 'cc',
      selfhost_overrides: {},
      cc_seen_round_id: 0,
      state_version: 0,
      deleted_at: null,
      updated_at: '',
    },
    bucketExclusionIds: [],
    error: '',
    httpStatus: 200,
  })
  turns.listAllTurns.mockReset()
  turns.acceptUserActivity.mockReset()
  turns.acceptUserActivity.mockResolvedValue({
    ok: true,
    schedule: { agent_wake_min_minutes: 10 },
    error: '',
    httpStatus: 200,
  })
  turns.getAgentWakeSchedule.mockReset()
  turns.getAgentWakeSchedule.mockResolvedValue({
    ok: true,
    schedule: { agent_wake_min_minutes: 10 },
    error: '',
    httpStatus: 200,
  })
  turns.listAllTurns.mockResolvedValue({ ok: true, turns: [], error: '' })
  turns.listTurns.mockReset()
  turns.listTurns.mockResolvedValue({ ok: true, turns: [], error: '' })
  turns.updatePersonaFromExchange.mockReset()
  turns.updatePersonaFromExchange.mockResolvedValue({ ok: true, updated: true, error: '' })
})

afterEach(async () => {
  // ccSession 的 registry 挂在 globalThis，跨测试共享 —— 用完收掉
  dropSession('ob2-test-session')
  vi.useRealTimers()
  if (originalClaudeConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = originalClaudeConfigDir
  if (rollingTestConfigDir) await rm(rollingTestConfigDir, { recursive: true, force: true })
})

describe('runTurn：普通回复', () => {
  it('closes a stale query immediately when Claude reports an OAuth authentication failure', async () => {
    const sessionId = 'ob2-test-auth-failure'
    const closeCallsBefore = sdk.closeCalls
    const authFailure = {
      type: 'assistant',
      error: 'authentication_failed',
      message: {
        id: 'msg-auth-failed', type: 'message', role: 'assistant', model: 'claude-test',
        content: [{ type: 'text', text: 'Failed to authenticate. API Error: 401 OAuth access token has expired.' }],
        stop_reason: 'end_turn', stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      },
      parent_tool_use_id: null,
      session_id: 'subscription-native',
      uuid: 'assistant-auth-failed',
    } as unknown as SDKMessage

    const result = await driveTurn([initMsg('subscription-native'), authFailure], {
      sessionId,
      config: makeConfig({ sessionId, cred: 'subscription', laneId: 'subscription' }),
    }).promise

    expect(result).toMatchObject({
      ok: false, phase: 'failed', failureKind: 'authentication',
      persistenceOutcome: 'explicit_failure', nativeTurnUuid: expect.any(String),
    })
    expect(sdk.closeCalls).toBe(closeCallsBefore + 1)
    expect(turns.recordTurn).not.toHaveBeenCalled()
  })

  it('只在工作模式的用户消息尾部追加工作状态行', async () => {
    const workSession = 'ob2-test-work-status'
    await driveTurn([initMsg(), textDelta('好'), resultMsg()], {
      sessionId: workSession,
      config: makeConfig({ sessionId: workSession, mode: 'work' }),
    }).promise
    const workPushed = await sdk.promptIterators.at(-1)!.next()
    const workContent = String(workPushed.value?.message.content || '')
    expect(workContent).toMatch(/\[北京时间 [^\]]+\]\n\[工作状态 上下文 读不到\]$/)

    const chatSession = 'ob2-test-chat-status'
    await driveTurn([initMsg(), textDelta('好'), resultMsg()], {
      sessionId: chatSession,
      config: makeConfig({ sessionId: chatSession }),
    }).promise
    const chatPushed = await sdk.promptIterators.at(-1)!.next()
    expect(String(chatPushed.value?.message.content || '')).not.toContain('工作状态')
  })

  it('recycles a stale subscription query after the OAuth credential file changes', async () => {
    const sessionId = 'ob2-test-oauth-recycle'
    await writeFile(path.join(rollingTestConfigDir, '.credentials.json'), '{"version":1}', 'utf8')
    const config = makeConfig({ sessionId, cred: 'subscription', laneId: 'subscription' })
    try {
      await driveTurn([initMsg('subscription-native'), textDelta('第一轮'), resultMsg()], {
        sessionId, config,
      }).promise
      expect(sdk.queryCalls).toBe(1)

      await writeFile(path.join(rollingTestConfigDir, '.credentials.json'), '{"version":2}', 'utf8')
      await driveTurn([initMsg('subscription-native'), textDelta('第二轮'), resultMsg()], {
        sessionId,
        requestId: 'request-after-credential-refresh',
        expectedLastRoundId: 1,
        config,
      }).promise

      expect(sdk.closeCalls).toBeGreaterThanOrEqual(1)
      expect(sdk.queryCalls).toBe(2)
      expect(sdk.queryOptions[1]).toMatchObject({ resume: 'subscription-native' })
    } finally {
      dropSession(sessionId)
    }
  })

  it('starts without resume after empty slicing, archives the new round, then restores an old raw date with it', async () => {
    const sessionId = 'ob2-empty-archive'
    const context = { strategy: 'daily_rolling' as const, timezone: 'Asia/Shanghai', day_start_hour: 4,
      day_modes: { '2026-09-11': 'omit' as const, '2026-09-12': 'review' as const } }
    const config = makeConfig({ sessionId, cwd: rollingTestConfigDir, contextRevision: 3,
      rollingHistory: [], rollingHasHistory: true, rollingContext: context })
    const key = { havenSessionId: sessionId, laneId: config.laneId }
    const historical = [11, 12].map(day => ({ id: day, session_id: sessionId, round_id: day,
      chat_day: `2026-09-${day}`, created_at: `2026-09-${day}T10:00:00Z`, user_text: `old-${day}`,
      assistant_text: `answer-${day}`, model: 'test-model', client: 'test', route: '/test', source: 'cc' }))
    const oldSeed = createRollingHistorySeed(historical, { cwd: config.cwd, fallbackModel: config.model })!
    await appendRollingArchive(key, oldSeed.entries)
    const freshTurn = [{ ...historical[0], id: 13, chat_day: '2026-09-13', created_at: '2026-09-13T10:00:00Z',
      user_text: 'fresh-round', assistant_text: 'fresh-answer' }]
    // The mocked CLI's successful transcript is on native disk, as it is before sync in production.
    const freshSeed = createRollingHistorySeed(freshTurn, { cwd: config.cwd, fallbackModel: config.model })!
    await materializeRollingNativeSession(freshSeed, config.cwd)
    const handle = await driveTurn([initMsg(freshSeed.resumeFrom), textDelta('fresh-answer'), resultMsg()], {
      sessionId, config, text: 'fresh-round',
    }).promise
    expect(handle).toMatchObject({ ok: true })
    expect(sdk.queryOptions.at(-1)!.resume).toBeUndefined()
    expect(sdk.queryOptions.at(-1)!.sessionStore).toBeUndefined()
    const archive = (await readRollingArchive(key))!
    expect(archive).toHaveLength(6)
    expect(archive.every(item => item.uuid && item.ob2ArchiveUuid)).toBe(true)
    const restored = createArchiveRevisionSeed(archive, { ...context,
      day_modes: { ...context.day_modes, '2026-09-11': 'raw' } }, [], { cwd: config.cwd, fallbackModel: config.model })!
    const text = JSON.stringify(restored.entries)
    expect(text).toContain('old-11')
    expect(text).toContain('fresh-round')
    expect(text).not.toContain('old-12')
    dropSession(sessionId)
  })

  it('cold-starts rolling history through a native resume and streams only the new user turn', async () => {
    const sessionId = 'ob2-test-rolling-seed'
    const config = makeConfig({
      sessionId,
      // 原生 transcript 目录由真实 cwd 推导；Windows 假路径在 Linux 上会让
      // 写入端（path.resolve 后）和 SDK 读取端算出不同的 project key。
      cwd: rollingTestConfigDir,
      contextRevision: 3,
      rollingPreviousStrategy: 'fixed_window',
      rollingHistory: [
        {
          id: 1, session_id: sessionId, round_id: 1,
          created_at: '2026-09-11T10:00:00Z', chat_day: '2026-09-11', user_text: '之前的问题', assistant_text: '之前的回答',
          model: 'test-model', client: 'test', route: '/test', source: 'cc', turn_kind: 'user',
        },
        {
          id: 2, session_id: sessionId, round_id: 2,
          created_at: '2026-09-11T11:00:00Z', chat_day: '2026-09-11', user_text: '', assistant_text: '我主动想起一件事',
          model: 'test-model', client: 'test', route: '/test', source: 'cc', turn_kind: 'agent_wake',
          raw_json: JSON.stringify({ agent_wake: { cause: 'agent_schedule', reason: '想起这件事' } }),
        },
      ],
    })
    const fixedSeed = createRollingHistorySeed(config.rollingHistory!, { cwd: config.cwd, fallbackModel: 'test-model' })!
    await materializeRollingNativeSession(fixedSeed, config.cwd)
    config.rollingSourceResumeFrom = fixedSeed.resumeFrom
    try {
      await driveTurn([initMsg('native-rolling-seed'), textDelta('新回复'), resultMsg()], {
        sessionId, config, text: '现在继续',
      }).promise

      const options = sdk.queryOptions.at(-1)!
      expect(options.resume).toEqual(expect.any(String))
      expect(options.sessionStore).toBeUndefined()
      const restored = await getSessionMessages(String(options.resume), {
        dir: config.cwd,
      })
      expect(restored.map(message => message.message.role)).toEqual(['user', 'assistant', 'user', 'assistant'])
      expect((restored[2].message as { content: string }).content).toContain('<agent_wake ')

      const streamed = await sdk.promptIterators.at(-1)!.next()
      expect(streamed.value.message.role).toBe('user')
      expect(streamed.value.message.content).toContain('现在继续')
    } finally {
      dropSession(sessionId)
    }
  })

  it('returns the SDK session after a wake instead of persisting its old resume hint', async () => {
    const result = await driveTurn([initMsg('native-after'), textDelta('醒了'), resultMsg()], {
      turnKind: 'agent_wake', persistTurn: false, resumeHint: 'native-before',
      config: makeConfig({ providerId: 'a', laneId: 'api:a' }),
    }).promise
    expect(result).toMatchObject({ ok: true, nativeSessionId: 'native-after', persistenceOutcome: 'awaiting_commit' })
    expect(turns.recordTurn).not.toHaveBeenCalled()
  })

  it('returns a persistent-safe cache diagnostic for cold starts and cold resumes', async () => {
    const config = makeConfig({
      personaAppend: 'private-persona-marker',
      envOverrides: { authToken: 'api-secret' },
    })
    const firstScript = [initMsg('native-cold-start'), textDelta('好'), resultMsg()]
    const coldStarted = await driveTurn(firstScript, { config }).promise
    expect(coldStarted.cacheDiagnostic).toMatchObject({
      version: 1,
      turn_kind: 'user',
      lane: 'api:default',
      cc_session_id: 'native-cold-start',
      resume_hint: '',
      iterator: 'cold_started',
      system_hash: expect.any(String),
      tools_hash: expect.any(String),
      mcp_hash: expect.any(String),
      options_hash: expect.any(String),
      agent_wake_version: '1.3.0',
      agent_wake_instructions_hash: expect.any(String),
      model_request_started_at: expect.any(String),
    })
    expect(JSON.stringify(coldStarted.cacheDiagnostic)).not.toContain('private-persona-marker')
    expect(JSON.stringify(coldStarted.cacheDiagnostic)).not.toContain('api-secret')
    expect(turns.recordTurn.mock.calls[0][0].raw.cache_diagnostic).toEqual(coldStarted.cacheDiagnostic)

    firstScript.push(textDelta('再好'), resultMsg())
    const reused = await driveTurn([], {
      requestId: 'request-reused',
      expectedLastRoundId: 1,
      config,
    }).promise
    expect(reused.cacheDiagnostic).toMatchObject({
      cc_session_id: 'native-cold-start',
      resume_hint: '',
      iterator: 'reused',
    })
    expect(sdk.queryCalls).toBe(1)

    dropSession('ob2-test-session')
    const coldResumed = await driveTurn([initMsg('native-resumed'), textDelta('好'), resultMsg()], {
      requestId: 'request-cold-resumed',
      resumeHint: 'native-cold-start',
      config,
    }).promise
    expect(coldResumed.cacheDiagnostic).toMatchObject({
      cc_session_id: 'native-resumed',
      resume_hint: 'native-cold-start',
      iterator: 'cold_resumed',
    })
  })

  it('rebases onto a clean native session when the model-visible surface changes', async () => {
    const sessionId = 'ob2-model-surface-rebase'
    const oldNativeSessionId = '11111111-1111-4111-8111-111111111111'
    const newNativeSessionId = '22222222-2222-4222-8222-222222222222'
    const oldConfig = makeConfig({ sessionId, systemPromptKey: 'options-v1', modelSurfaceKey: 'surface-v1' })
    const nextConfig = makeConfig({ sessionId, systemPromptKey: 'options-v2', modelSurfaceKey: 'surface-v2' })
    await driveTurn([initMsg(oldNativeSessionId), textDelta('旧回复'), resultMsg()], {
      sessionId, config: oldConfig,
    }).promise

    turns.listAllTurns
      .mockResolvedValueOnce({
        ok: true,
        turns: [{
          id: 1, session_id: sessionId, round_id: 1, created_at: '2026-09-20T00:00:00Z',
          user_text: '旧问题', assistant_text: '旧回复', model: 'test-model', client: 'test',
          route: '/api/cc-chat', source: 'cc', turn_kind: 'user',
        }],
        error: '',
      })
      .mockResolvedValueOnce({ ok: true, turns: [], error: '' })

    const rebased = await driveTurn([initMsg(newNativeSessionId), textDelta('新回复'), resultMsg()], {
      sessionId,
      requestId: 'request-surface-v2',
      expectedLastRoundId: 1,
      config: nextConfig,
    }).promise

    expect(rebased.error || '').toBe('')
    expect(rebased).toMatchObject({ ok: true, phase: 'succeeded' })
    expect(rebased.cacheDiagnostic).toMatchObject({
      iterator: 'cold_rebased',
      previous_model_surface_hash: 'surface-v1',
      iterator_model_surface_hash: 'surface-v2',
      iterator_options_hash: 'options-v2',
      options_hash: expect.any(String),
    })
    expect(sdk.queryCalls).toBe(2)
    expect(sdk.queryOptions[1].resume).toEqual(expect.any(String))
    expect(sdk.queryOptions[1].resume).not.toBe(oldNativeSessionId)
    dropSession(sessionId)
  })

  it('detects a stale model surface from the latest Haven turn after a process restart', async () => {
    const sessionId = 'ob2-deployed-surface-rebase'
    const oldNativeSessionId = '33333333-3333-4333-8333-333333333333'
    const config = makeConfig({ sessionId, systemPromptKey: 'options-v2', modelSurfaceKey: 'surface-v2' })
    const priorTurn = {
      id: 7, session_id: sessionId, round_id: 7, created_at: '2026-09-20T00:00:00Z',
      user_text: '部署前的问题', assistant_text: '部署前的回答', model: 'test-model', client: 'test',
      route: '/api/cc-chat', source: 'cc', turn_kind: 'user',
      raw_json: JSON.stringify({ cache_diagnostic: { lane: 'api:default', model_surface_hash: 'surface-v1', options_hash: 'options-v1' } }),
    }
    turns.listTurns.mockResolvedValueOnce({ ok: true, turns: [priorTurn], error: '' })
    turns.listAllTurns
      .mockResolvedValueOnce({ ok: true, turns: [priorTurn], error: '' })
      .mockResolvedValueOnce({ ok: true, turns: [], error: '' })

    const rebased = await driveTurn([initMsg(), textDelta('部署后继续'), resultMsg()], {
      sessionId,
      requestId: 'request-deployed-surface-v2',
      expectedLastRoundId: 7,
      resumeHint: oldNativeSessionId,
      config,
    }).promise

    expect(rebased.error || '').toBe('')
    expect(rebased.cacheDiagnostic).toMatchObject({
      iterator: 'cold_rebased',
      previous_model_surface_hash: 'surface-v1',
      iterator_model_surface_hash: 'surface-v2',
      iterator_options_hash: 'options-v2',
    })
    expect(sdk.queryOptions.at(-1)?.resume).not.toBe(oldNativeSessionId)
    dropSession(sessionId)
  })

  it('cold-resumes without rebasing when only process options change', async () => {
    const sessionId = 'ob2-options-only-restart'
    const oldNativeSessionId = '44444444-4444-4444-8444-444444444444'
    await driveTurn([initMsg(oldNativeSessionId), textDelta('旧回复'), resultMsg()], {
      sessionId,
      config: makeConfig({ sessionId, systemPromptKey: 'options-v1', modelSurfaceKey: 'surface-same' }),
    }).promise

    const resumed = await driveTurn([initMsg(), textDelta('继续'), resultMsg()], {
      sessionId,
      requestId: 'request-options-v2',
      expectedLastRoundId: 1,
      config: makeConfig({ sessionId, systemPromptKey: 'options-v2', modelSurfaceKey: 'surface-same' }),
    }).promise

    expect(resumed.error || '').toBe('')
    expect(resumed.cacheDiagnostic).toMatchObject({
      iterator: 'cold_resumed',
      previous_model_surface_hash: 'surface-same',
      iterator_model_surface_hash: 'surface-same',
      iterator_options_hash: 'options-v2',
    })
    expect(sdk.queryOptions.at(-1)?.resume).toBe(oldNativeSessionId)
    dropSession(sessionId)
  })

  it('only records a cache refresh after successful cache usage, using model request start time', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-08-31T12:00:00Z'))
    recall.run.mockImplementationOnce(async () => {
      vi.setSystemTime(new Date('2026-08-31T12:00:02Z'))
      return { ok: true, error: '', cardCount: 0, chars: 0, elapsedMs: 0, domains: [], recalledIds: [], additionalContext: '' }
    })
    const cached = driveTurn([
      initMsg(),
      textDelta('好'),
      { _setTime: '2026-08-31T12:00:05Z' } as unknown as SDKMessage,
      resultMsg(),
    ])
    const cachedResult = await cached.promise
    expect(cachedResult.cacheRefreshAt).toBe(new Date('2026-08-31T12:00:02Z').getTime())

    dropSession('ob2-test-session')
    const uncachedResult = resultMsg() as SDKMessage & { usage: Record<string, unknown> }
    uncachedResult.usage = {
      input_tokens: 10,
      output_tokens: 2,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    }
    const uncached = driveTurn([initMsg('cc-test-2'), textDelta('好'), uncachedResult], {
      requestId: 'request-no-cache',
    })
    expect((await uncached.promise).cacheRefreshAt).toBeUndefined()
    vi.useRealTimers()
  })

  it('文本回复严格走完一轮：start → delta → usage/保存 → done → after', async () => {
    const handle = driveTurn([initMsg(), textDelta('你好'), textDelta('呀'), resultMsg()])
    const result = await handle.promise

    expect(result.ok).toBe(true)
    expect(result.phase).toBe('succeeded')
    const names = eventNames(handle)
    expect(names).toEqual(expect.arrayContaining(['start', 'delta', 'delta', 'done', 'after']))
    expect(names.indexOf('usage')).toBeLessThan(names.indexOf('done'))
    expect(names.indexOf('done')).toBeLessThan(names.indexOf('after'))
    expect(handle.closed).toBe(true)

    // 写库被调一次，带正确分组键和正文
    expect(turns.recordTurn).toHaveBeenCalledTimes(1)
    const recInput = turns.recordTurn.mock.calls[0][0]
    expect(recInput.sessionId).toBe('ob2-test-session')
    expect(recInput.userText).toBe('你好')
    expect(recInput.assistantText).toBe('你好呀')
    expect(recInput.source).toBe('cc')
    expect(recInput.route).toBe('/api/cc-chat')
    expect(recInput.requestId).toBe('request-test-1')
    expect(recInput.expectedLastRoundId).toBe(0)
    expect(recInput.personaId).toBe('ombre')
    expect(recInput.turnKind).toBe('user')
    expect(recInput.laneId).toBe('api:default')
    expect(recInput.raw.cc_turn_uuid).toBe(result.nativeTurnUuid)
    expect(recInput.raw.cc_turn_uuid).toMatch(/^[0-9a-f-]{36}$/)
    expect(recInput.raw.display_segments).toMatchObject({ version: DISPLAY_SEGMENTS_VERSION })
    expect(recInput.agentWakeUpdate).toMatchObject({
      sample_silence: true,
      silence_policy_version: 'conversation-silence-v1',
    })
    expect(turns.acceptUserActivity).toHaveBeenCalledBefore(turns.recordTurn)

    // done 带用量和统计
    const done = handle.events.find(e => e.event === 'done')!
    expect(done.data.usage).toMatchObject({ inputTokens: 10, outputTokens: 20 })
    expect(done.data.interrupted).toBeUndefined()
    expect(done.data.display_segments).toMatchObject({ version: DISPLAY_SEGMENTS_VERSION })
  })

  it('does not enter the model when the incoming user message cannot cancel persisted silence state', async () => {
    turns.acceptUserActivity.mockResolvedValueOnce({ ok: false, schedule: null, error: 'Haven unavailable' })
    const handle = driveTurn([initMsg(), textDelta('不应执行'), resultMsg()])
    const result = await handle.promise
    expect(result).toMatchObject({ ok: false, error: 'Haven unavailable' })
    expect(sdk.queryCalls).toBe(0)
    expect(turns.recordTurn).not.toHaveBeenCalled()
  })

  it('当前窗口只取最后一次模型请求，不拿 result 的本轮累计 usage 覆盖', async () => {
    const handle = driveTurn([
      initMsg(),
      messageStart({ input_tokens: 100, cache_read_input_tokens: 20, cache_creation_input_tokens: 30 }),
      messageDelta({ output_tokens: 10 }),
      toolUse('t-context', 'Read', { file_path: 'a.ts' }),
      toolResult('t-context', '内容'),
      messageStart({ input_tokens: 400, cache_read_input_tokens: 80, cache_creation_input_tokens: 20 }),
      messageDelta({
        output_tokens: 5,
        iterations: [
          { input_tokens: 300, cache_read_input_tokens: 50, cache_creation_input_tokens: 10, output_tokens: 2 },
          { input_tokens: 400, cache_read_input_tokens: 80, cache_creation_input_tokens: 20, output_tokens: 25 },
        ],
      }),
      textDelta('完成'),
      resultMsg(),
    ])
    await handle.promise

    const snapshots = handle.events.filter(event => event.event === 'context_snapshot')
    expect(snapshots.at(-1)?.data).toMatchObject({
      inputTokens: 500,
      outputTokens: 25,
      totalTokens: 525,
      source: 'stream',
    })
    expect(turns.recordTurn.mock.calls[0][0].raw.context_snapshot).toMatchObject({ totalTokens: 525 })
    expect(turns.recordTurn.mock.calls[0][0].raw.cache_snapshot).toMatchObject({
      systemTtlMs: 3_600_000,
      sessionTtlMs: 300_000,
    })
    expect(handle.events.find(event => event.event === 'done')?.data.usage).toMatchObject({
      inputTokens: 10,
      cacheReadTokens: 5,
      cacheWriteTokens: 30,
    })
  })

  it('compact_boundary 原位进入过程、SSE 和历史 raw，并更新压缩后 Context', async () => {
    const compactSessionId = 'ob2-compact-test-session'
    const handle = driveTurn([
      initMsg(),
      messageStart({ input_tokens: 185_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }),
      thinkingDelta('准备继续'),
      { type: 'system', subtype: 'status', status: 'compacting' } as SDKMessage,
      compactBoundary('auto', 186_000, 42_000),
      { type: 'system', subtype: 'status', status: null, compact_result: 'success' } as SDKMessage,
      messageStart({ input_tokens: 42_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }),
      textDelta('压缩后继续'),
      resultMsg(),
    ], {
      sessionId: compactSessionId,
      config: makeConfig({
        sessionId: compactSessionId,
        cred: 'subscription', laneId: 'subscription',
        model: 'claude-opus-4-6', sdkModel: 'claude-opus-4-6',
      }),
    })
    await handle.promise

    const compact = handle.events.find(event => event.event === 'compact')
    expect(compact?.data).toMatchObject({ trigger: 'auto', preTokens: 186_000, postTokens: 42_000 })
    expect(handle.events.filter(event => event.event === 'compact_status').map(event => event.data.compacting)).toEqual([true, false])
    const raw = turns.recordTurn.mock.calls[0][0].raw
    expect(raw.process.map((event: { type: string }) => event.type)).toEqual([
      'thinking', 'compact', 'text',
    ])
    expect(raw.last_compaction).toMatchObject({ trigger: 'auto', preTokens: 186_000, postTokens: 42_000 })
    expect(raw.context_snapshot).toMatchObject({ totalTokens: 42_000, maxTokens: 200_000 })
    dropSession(compactSessionId)
  })

  it('用 SDK result 的实际 contextWindow 覆盖 200k 回退值并保存到本轮用量', async () => {
    const sessionId = 'ob2-context-window-test'
    const handle = driveTurn([
      initMsg(),
      messageStart({ input_tokens: 278_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }),
      textDelta('继续'),
      { ...resultMsg(), modelUsage: { 'claude-opus-4-6': { contextWindow: 1_000_000 } } } as SDKMessage,
    ], {
      sessionId,
      config: makeConfig({ sessionId, model: 'claude-opus-4-6', sdkModel: 'claude-opus-4-6' }),
    })
    await handle.promise

    const snapshot = turns.recordTurn.mock.calls[0][0].raw.context_snapshot
    expect(snapshot).toMatchObject({ maxTokens: 1_000_000, totalTokens: 278_000 })
    expect(snapshot.percentage).toBeCloseTo(27.8)
    expect(turns.recordTurn.mock.calls[0][0].raw.usage.contextWindow).toBe(1_000_000)
    expect(handle.events.filter(event => event.event === 'context_snapshot').at(-1)?.data.maxTokens).toBe(1_000_000)
    dropSession(sessionId)
  })

  it('API A → B → A forks the latest committed native messages without replaying a text wrapper', async () => {
    const cwd = rollingTestConfigDir
    const configA = makeConfig({ cwd, laneId: 'api:a', providerId: 'a' })
    const configB = makeConfig({ cwd, laneId: 'api:b', providerId: 'b' })
    const first = { id: 1, session_id: configA.sessionId, round_id: 1, created_at: '2026-12-01T12:00:00Z',
      user_text: '<记忆召回>模拟背景</记忆召回>\n第一问', assistant_text: '第一答', model: 'test-model',
      client: 'test', route: '/api/cc-chat', source: 'cc' }
    const seed = createRollingHistorySeed([first], { cwd, fallbackModel: 'test-model' })!
    const [question, answer] = seed.entries
    const tool = { ...answer, uuid: '12345678-1234-4123-8123-123456789101',
      message: { ...answer.message as object, id: 'msg_tool', stop_reason: 'tool_use', content: [
        { type: 'thinking', thinking: '私有推理', signature: 'private-signature' },
        { type: 'tool_use', id: 'toolu_fake', name: 'demo', input: { subject: 'fake' } },
      ] } }
    const toolResult = { ...question, parentUuid: tool.uuid, uuid: '12345678-1234-4123-8123-123456789102',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_fake', content: '模拟结果' }] } }
    answer.parentUuid = toolResult.uuid
    seed.entries.splice(1, 0, tool, toolResult)
    seed.sessionStore = new RollingSeedStore(seed.resumeFrom, seed.entries)
    await materializeRollingNativeSession(seed, cwd)
    const lanes: Record<string, unknown> = {
      'api:a': { cc_session_id: seed.resumeFrom, seen_round_id: 1 },
    }
    const snapshot = () => turns.getSession.mockResolvedValueOnce({ ok: true, session: {
      session_id: configA.sessionId, cc_lanes: lanes,
    }, bucketExclusionIds: [] })
    snapshot()
    turns.listAllTurns.mockResolvedValueOnce({ ok: true, error: '', turns: [{ ...first,
      raw_json: JSON.stringify({ cc_lane_id: 'api:a', cc_turn_uuid: question.uuid }) }] })
    const failed = createRollingHistorySeed([{ ...first, user_text: 'failed draft', assistant_text: 'not saved' }],
      { cwd, fallbackModel: 'demo' })!
    failed.entries[0].parentUuid = answer.uuid
    for (const entry of failed.entries) entry.sessionId = seed.resumeFrom
    await appendFile(await nativeClaudeSessionFile(seed.resumeFrom, cwd),
      failed.entries.map(entry => JSON.stringify(entry) + '\n').join(''))
    const toB = await driveTurn([initMsg(), textDelta('第二答'), resultMsg()], {
      config: configB, text: '第二问', expectedLastRoundId: 1,
    }).promise
    expect(toB.error || '').toBe('')
    const bId = String(sdk.queryOptions.at(-1)?.resume)
    expect(bId).not.toBe(seed.resumeFrom)
    const bFile = await nativeClaudeSessionFile(bId, cwd)
    const bHistory = (await readFile(bFile, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    expect(bHistory.map(e => e.message.role)).toEqual(['user', 'assistant', 'user', 'assistant'])
    expect(bHistory[0].message.content).toContain('模拟背景')
    expect(bHistory[1].message.content).toEqual([tool.message.content[1]])
    expect(bHistory[2].message).toEqual(toolResult.message)
    expect(JSON.stringify(bHistory)).not.toContain('private-signature')
    expect(JSON.stringify((await sdk.promptIterators.at(-1)!.next()).value)).not.toContain('<上次聊到这里>')
    expect(turns.listAllTurns.mock.calls.at(-1)?.[1].afterRoundId).toBe(0)
    expect(JSON.stringify(bHistory)).not.toContain('failed draft')
    expect(await readFile(await nativeClaudeSessionFile(seed.resumeFrom, cwd), 'utf8')).toContain('private-signature')

    // Simulate the two new native entries written by the CLI before switching back.
    const added = createRollingHistorySeed([{ ...first, user_text: '第二问', assistant_text: '第二答' }],
      { cwd, fallbackModel: 'test-model' })!.entries
    added[0].parentUuid = bHistory.at(-1).uuid
    for (const entry of added) entry.sessionId = bId
    await appendFile(bFile, added.map(entry => JSON.stringify(entry) + '\n').join(''))
    lanes['api:b'] = { cc_session_id: bId, seen_round_id: 2 }
    snapshot()
    const back = await driveTurn([initMsg(), textDelta('第三答'), resultMsg()], {
      config: configA, expectedLastRoundId: 2, text: '第三问', resumeHint: seed.resumeFrom,
    }).promise
    expect(back.error || '').toBe('')
    const nextId = String(sdk.queryOptions.at(-1)?.resume)
    expect([seed.resumeFrom, bId]).not.toContain(nextId)
    const backFile = await readFile(await nativeClaudeSessionFile(nextId, cwd), 'utf8')
    expect(backFile.match(/第一答/g)).toHaveLength(1)
    expect(backFile.match(/第二答/g)).toHaveLength(1)
    expect(backFile).not.toContain('<上次聊到这里>')
    expect(turns.listAllTurns.mock.calls.at(-1)?.[1].afterRoundId).toBe(1)
    const resumed = await getSessionMessages(nextId, { dir: cwd })
    expect(resumed.map(item => (item.message as { role: string }).role)).toEqual(['user', 'assistant', 'user', 'assistant', 'user', 'assistant'])
    expect(resumed[1].message).toMatchObject({ content: [tool.message.content[1]] })
    expect(resumed[2].message).toMatchObject(toolResult.message)
    expect(JSON.stringify(resumed[4].message)).toContain('第二问')
    expect(JSON.stringify(resumed[5].message)).toContain('第二答')
    expect(turns.recordTurn.mock.calls.at(-1)?.[0].raw.provider_switch).toEqual({ from: 'api:b', through_round_id: 2 })
  })

  it('rolling provider switch respects omitted days, including after A → B → A', async () => {
    const cwd = rollingTestConfigDir
    const sessionId = 'cc-rolling-switch'
    const raw = [1, 2].map(day => ({ id: day, session_id: sessionId, round_id: day,
      created_at: `2026-12-0${day}T12:00:00Z`, chat_day: `2026-12-0${day}`, user_text: `q${day}`,
      assistant_text: `reply-${day}`, model: 'demo', client: 'test', route: '/api/cc-chat', source: 'cc' }))
    const config = makeConfig({ sessionId, cwd, contextRevision: 2, rollingHistory: [raw[1]],
      rollingContext: { strategy: 'daily_rolling', day_start_hour: 4, timezone: 'Asia/Shanghai',
        day_modes: { '2026-12-01': 'omit' } }, laneId: 'api:b', providerId: 'b' })
    const keyA = { havenSessionId: sessionId, laneId: 'api:a' }
    const keyB = { ...keyA, laneId: 'api:b' }
    const seed = createRollingHistorySeed(raw, { cwd, fallbackModel: 'demo' })!
    const { entries } = await appendRollingArchive(keyA, seed.entries)
    seed.entries = entries
    seed.sessionStore = new RollingSeedStore(seed.resumeFrom, entries)
    await materializeRollingNativeSession(seed, cwd)
    const transfer = await prepareApiSwitch(sessionId, {
      laneId: keyA.laneId, sessionId: seed.resumeFrom, through: 2, revision: 1,
    }, config)
    expect(transfer.seed?.diagnostic?.days?.find(day => day.day === '2026-12-01')?.treatment).toBe('removed')
    expect(JSON.stringify(transfer.seed?.entries)).not.toContain('reply-1')
    expect(JSON.stringify(transfer.seed?.entries)).toContain('reply-2')
    // B existed before the upgrade. Its standalone history must not be concatenated.
    await appendRollingArchive(keyB, createRollingHistorySeed(
      [{ ...raw[0], user_text: 'obsolete' }], { cwd, fallbackModel: 'demo' })!.entries)
    await inheritProviderArchive(keyB, transfer.archive!)
    await inheritProviderArchive(keyB, transfer.archive!)
    expect(JSON.stringify(await readRollingArchive(keyB))).not.toContain('obsolete')
    expect(await readRollingArchive(keyB)).toHaveLength(4)
    const extra = createRollingHistorySeed([{ ...raw[1], user_text: 'q3', assistant_text: 'reply-3' }],
      { cwd, fallbackModel: 'demo' })!
    await appendRollingArchive(keyB, extra.entries)
    await inheritProviderArchive(keyA, (await readRollingArchive(keyB))!)
    expect(await readRollingArchive(keyA)).toHaveLength(6)
  })

  it('refuses to advance past a missing source and can retry from its original checkpoint', async () => {
    const config = makeConfig({ cwd: rollingTestConfigDir })
    const seed = createRollingHistorySeed([{ id: 1, session_id: config.sessionId, round_id: 1,
      created_at: '2026-12-01T12:00:00Z', user_text: 'question', assistant_text: 'answer',
      model: 'demo', client: 'test', route: '/api/cc-chat', source: 'cc' }], { cwd: config.cwd, fallbackModel: 'demo' })!
    const source = { laneId: 'api:old', sessionId: seed.resumeFrom, through: 1, revision: 0 }
    await expect(prepareApiSwitch(config.sessionId, source, config)).rejects.toThrow()
    await materializeRollingNativeSession(seed, config.cwd)
    const retry = await prepareApiSwitch(config.sessionId, source, config)
    expect(retry.seed?.entries.map(e => e.type)).toEqual(['user', 'assistant'])
  })

  it('does not fork subscription, same-provider or uncommitted lanes', () => {
    const lanes = { 'api:a': { cc_session_id: 'a', seen_round_id: 3 },
      'api:b': { cc_session_id: 'b', seen_round_id: 0 } }
    expect(latestApiSource(lanes, 'subscription')).toBeNull()
    expect(latestApiSource(lanes, 'api:a')).toBeNull()
    expect(latestApiSource({ ...lanes, subscription: { seen_round_id: 4 } }, 'api:b')).toBeNull()
    expect(latestApiSource(lanes, 'api:b')).toMatchObject({ laneId: 'api:a', through: 3 })
  })

  it('把当前 CC 线路游标后的其他线路原文一次性补入 SDK 消息，并记录补齐元数据', async () => {
    turns.getSession.mockResolvedValueOnce({
      ok: true,
      found: true,
      session: {
        profile_id: 'default', session_id: 'ob2-test-session', persona_id: 'ombre', title: '',
        local_engine_preference: 'cc', selfhost_overrides: {}, cc_seen_round_id: 1,
        cc_lanes: { 'api:default': { seen_round_id: 1 } },
        state_version: 0, deleted_at: null, updated_at: '',
      },
      bucketExclusionIds: ['already-recalled', 'created-here'],
      error: '',
      httpStatus: 200,
    })
    turns.listAllTurns.mockResolvedValueOnce({
      ok: true,
      turns: [
        {
          id: 2, session_id: 'ob2-test-session', round_id: 2, created_at: '2026-11-15T16:30:00Z',
          user_text: '出门后说的话', assistant_text: '自建引擎的回答', model: '', client: '',
          route: '/api/cc-chat-selfhost', source: 'selfhost',
          raw_json: JSON.stringify({
            recall: { additional_context: '自建引擎当时看到的桶 A' },
          }),
        },
      ],
      error: '',
    })
    const handle = driveTurn([initMsg(), textDelta('接上了'), resultMsg()])
    await handle.promise

    const pushed = await sdk.promptIterators[0].next()
    const content = String(pushed.value?.message.content || '')
    expect(content).toContain('<之前的记忆>')
    expect(content).toContain('自建引擎当时看到的桶 A')
    expect(content).toContain('<上次聊到这里>')
    expect(content).toContain('出门后说的话')
    expect(content).toContain('自建引擎的回答')
    expect(content).toMatch(/\[2026-11-16 00:30\]\n[^\n]+：出门后说的话\n[^\n]+：自建引擎的回答/)
    expect(content.match(/\[2026-11-16 00:30\]/g)).toHaveLength(1)
    expect(content.indexOf('<之前的记忆>')).toBeLessThan(content.indexOf('<上次聊到这里>'))
    expect(content.lastIndexOf('你好')).toBeGreaterThan(content.indexOf('</上次聊到这里>'))
    expect(turns.listAllTurns).toHaveBeenCalledWith('ob2-test-session', expect.objectContaining({
      afterRoundId: 1,
      includeRaw: true,
    }))
    expect(recall.run).toHaveBeenCalledWith('你好', expect.objectContaining({
      excludeIds: ['already-recalled', 'created-here'],
    }))
    const recInput = turns.recordTurn.mock.calls[0][0]
    expect(recInput.userText).toBe('你好')
    expect(recInput.raw.continuity).toEqual({
      lane_id: 'api:default',
      injected_turns: 1,
      after_round_id: 1,
      through_round_id: 2,
      round_ids: [2],
    })
    expect(handle.events.find(event => event.event === 'done')?.data.continuity_turns).toBe(1)
  })

  it('当前 CC 线路游标已经推进后不再重复补入同一批轮次', async () => {
    turns.getSession.mockResolvedValueOnce({
      ok: true,
      found: true,
      session: {
        profile_id: 'default', session_id: 'ob2-test-session', persona_id: 'ombre', title: '',
        local_engine_preference: 'cc', selfhost_overrides: {}, cc_seen_round_id: 3,
        cc_lanes: { 'api:default': { seen_round_id: 3 } },
        state_version: 1, deleted_at: null, updated_at: '',
      },
      bucketExclusionIds: [], error: '', httpStatus: 200,
    })
    const handle = driveTurn([initMsg(), textDelta('没有重复'), resultMsg()])
    await handle.promise

    const pushed = await sdk.promptIterators[0].next()
    expect(String(pushed.value?.message.content || '')).not.toContain('<上次聊到这里>')
    expect(turns.listAllTurns).toHaveBeenCalledWith('ob2-test-session', expect.objectContaining({
      afterRoundId: 3,
    }))
    expect(turns.recordTurn.mock.calls[0][0].raw.continuity).toBeUndefined()
  })

  it('Pro 与 API 使用独立 Claude session，切回 API 只 resume 自己的接回点', async () => {
    const apiConfig = makeConfig({
      cred: 'api', laneId: 'api:provider-a', providerId: 'provider-a',
      envOverrides: { baseUrl: 'https://api.example.test', authToken: 'api-secret' },
    })
    await driveTurn([initMsg('api-native-session'), textDelta('API 一'), resultMsg()], {
      config: apiConfig,
    }).promise

    const proConfig = makeConfig({
      cred: 'subscription', laneId: 'subscription', providerId: '', envOverrides: {},
    })
    await driveTurn([initMsg('pro-native-session'), textDelta('Pro 一'), resultMsg()], {
      requestId: 'request-pro-1', expectedLastRoundId: 1, config: proConfig,
    }).promise

    await driveTurn([initMsg('api-native-session-2'), textDelta('API 二'), resultMsg()], {
      requestId: 'request-api-2', expectedLastRoundId: 2, config: apiConfig,
    }).promise

    expect(sdk.queryCalls).toBe(3)
    expect(sdk.queryOptions[0].resume).toBeUndefined()
    expect(sdk.queryOptions[1].resume).toBeUndefined()
    expect(sdk.queryOptions[2].resume).toBe('api-native-session')
    expect((sdk.queryOptions[1].env as Record<string, string>).ANTHROPIC_AUTH_TOKEN).toBeUndefined()
    expect((sdk.queryOptions[2].env as Record<string, string>).ANTHROPIC_AUTH_TOKEN).toBe('api-secret')
  })

  it('中途开启 thinking 会重建 query、resume 原生 session 并显式使用 adaptive', async () => {
    const offConfig = makeConfig({
      cred: 'subscription', laneId: 'subscription', providerId: '', envOverrides: {},
      model: 'claude-opus-4-6', sdkModel: 'claude-opus-4-6', thinking: false,
    })
    await driveTurn([initMsg('thinking-native-session'), textDelta('先直接答'), resultMsg()], {
      config: offConfig,
    }).promise
    expect(sdk.queryOptions[0].thinking).toEqual({ type: 'disabled' })

    expect(await applyRuntimeSettings('ob2-test-session', { thinking: true })).toEqual({
      ok: true, error: '',
    })
    const onConfig = { ...offConfig, thinking: true }
    await driveTurn([initMsg('thinking-native-session-2'), thinkingDelta('思考摘要'), textDelta('再回答'), resultMsg()], {
      requestId: 'request-thinking-on', expectedLastRoundId: 1, config: onConfig,
    }).promise

    expect(sdk.queryCalls).toBe(2)
    expect(sdk.queryOptions[1].resume).toBe('thinking-native-session')
    expect(sdk.queryOptions[1].thinking).toEqual({ type: 'adaptive', display: 'summarized' })
    expect(turns.recordTurn.mock.calls[1][0].raw.thinking).toBe('思考摘要')
  })

  it('CC 线路只补最终文字，不同步 thinking 或附件内容', async () => {
    turns.getSession.mockResolvedValueOnce({
      ok: true, found: true,
      session: {
        profile_id: 'default', session_id: 'ob2-test-session', persona_id: 'ombre', title: '',
        local_engine_preference: 'cc', selfhost_overrides: {}, cc_seen_round_id: 1,
        cc_lanes: { 'api:default': { seen_round_id: 1 } },
        state_version: 0, deleted_at: null, updated_at: '',
      },
      bucketExclusionIds: [], error: '', httpStatus: 200,
    })
    turns.listAllTurns.mockResolvedValueOnce({
      ok: true,
      turns: [{
        id: 2, session_id: 'ob2-test-session', round_id: 2, created_at: '',
        user_text: '请看那张图', assistant_text: '图里是一只猫', model: '', client: '',
        route: '/api/cc-chat', source: 'cc',
        raw_json: JSON.stringify({
          cred_mode: 'subscription', thinking: '不能跨线路同步的推理',
          attachments: [{ filename: 'secret-image.png', extracted_text: '附件正文' }],
        }),
      }],
      error: '',
    })

    const handle = driveTurn([initMsg(), textDelta('接住了'), resultMsg()])
    await handle.promise
    const pushed = await sdk.promptIterators[0].next()
    const content = String(pushed.value?.message.content || '')
    expect(content).toContain('请看那张图')
    expect(content).toContain('图里是一只猫')
    expect(content).not.toContain('不能跨线路同步的推理')
    expect(content).not.toContain('secret-image.png')
    expect(content).not.toContain('附件正文')
  })

  it('在线 Pro session 可读取五小时和周额度，API session 不冒充订阅额度', async () => {
    const proConfig = makeConfig({
      cred: 'subscription', laneId: 'subscription', providerId: '', envOverrides: {},
    })
    await driveTurn([initMsg('pro-usage-session'), textDelta('Pro'), resultMsg()], {
      config: proConfig,
    }).promise
    const usage = await getProUsage('ob2-test-session')
    expect(usage).toMatchObject({
      available: true,
      stale: false,
      subscriptionType: 'pro',
      fiveHour: { utilization: 25 },
      sevenDay: { utilization: 40 },
    })

    await driveTurn([initMsg('api-after-pro'), textDelta('API'), resultMsg()], {
      requestId: 'request-api-after-pro', expectedLastRoundId: 1,
      config: makeConfig({ cred: 'api', laneId: 'api:default' }),
    }).promise
    const stale = await getProUsage('ob2-test-session')
    expect(stale.available).toBe(true)
    expect(stale.stale).toBe(true)
  })

  it('把现有 hold 新建结果里的桶 ID 写进本窗口排除账本', async () => {
    const handle = driveTurn([
      initMsg(),
      toolUse('hold-1', 'mcp__ombre__hold', { content: '记住这件事' }),
      toolResult('hold-1', '新建→一件重要的事 life [bucket_id=abc123def456]'),
      textDelta('记住了'),
      resultMsg(),
    ])
    await handle.promise

    expect(turns.recordTurn.mock.calls[0][0].createdBucketIds).toEqual(['abc123def456'])
    expect(turns.recordTurn.mock.calls[0][0].raw.created_bucket_ids).toEqual(['abc123def456'])
  })

  it('从 hold 结构化结果隔离新建或合并后出现在原文的桶', async () => {
    const handle = driveTurn([
      initMsg(),
      toolUse('hold-created', 'mcp__ombre__hold', { content: '新记忆' }),
      toolResult('hold-created', JSON.stringify({
        status: 'success', action: 'created', bucket_id: 'abc123def456', bucket_name: '新记忆',
      })),
      toolUse('hold-merged', 'mcp__ombre__hold', { content: '旧记忆' }),
      toolResult('hold-merged', JSON.stringify({
        status: 'success', action: 'merged', bucket_id: 'fff111aaa222', bucket_name: '旧记忆',
      })),
      textDelta('处理完成'),
      resultMsg(),
    ])
    await handle.promise

    expect(turns.recordTurn.mock.calls[0][0].createdBucketIds).toEqual(['abc123def456', 'fff111aaa222'])
  })

  it('把 breath 结果里实际展示的桶写进召回隔离账本', async () => {
    const handle = driveTurn([
      initMsg(),
      toolUse('breath-1', 'mcp__ombre__breath', { query: '旧事' }),
      toolResult('breath-1', '[bucket_id:abc123def456] 第一条\n---\n[bucket_id:fff111aaa222] 第二条'),
      textDelta('找到了'),
      resultMsg(),
    ])
    await handle.promise

    expect(turns.recordTurn.mock.calls[0][0].breathBucketIds).toEqual(['abc123def456', 'fff111aaa222'])
    expect(turns.recordTurn.mock.calls[0][0].raw.breath_bucket_ids).toEqual(['abc123def456', 'fff111aaa222'])
  })

  it('连续 text delta 拼成一段正文，process 也合并成一段', async () => {
    const handle = driveTurn([
      initMsg(),
      textDelta('让我先查一下'),
      textDelta('，稍等'),
      textDelta('查到了：答案是 42'),
      resultMsg(),
    ])
    await handle.promise
    const recInput = turns.recordTurn.mock.calls[0][0]
    // 原逻辑：同一 text 段内连续拼接（appendTextProcess 合并成一段），
    // 空行分隔只在「前一段不是 text」（如 thinking 之后重新开口）时出现。
    expect(recInput.assistantText).toBe('让我先查一下，稍等查到了：答案是 42')
    const process = recInput.raw.process
    expect(process.map((p: { type: string }) => p.type)).toEqual(['text'])
    expect(process[0].text).toBe('让我先查一下，稍等查到了：答案是 42')
  })
})

describe('runTurn：工具循环', () => {
  it('thinking → tool → thinking → reply 按真实顺序还原', async () => {
    const handle = driveTurn([
      initMsg(),
      thinkingDelta('用户问了什么'),
      toolUse('t1', 'Read', { file_path: 'a.ts' }),
      toolResult('t1', '文件内容'),
      thinkingDelta('文件看完了'),
      textDelta('这是回答'),
      resultMsg(),
    ])
    const result = await handle.promise

    expect(result.phase).toBe('succeeded')
    const names = eventNames(handle)
    expect(names).toEqual(expect.arrayContaining(['thinking', 'tool', 'tool_result', 'thinking', 'delta']))

    // 写库的 process 完整保留顺序
    const recInput = turns.recordTurn.mock.calls[0][0]
    const process = recInput.raw.process
    expect(process.map((p: { type: string }) => p.type)).toEqual([
      'thinking',
      'tool',
      'thinking',
      'text',
    ])
    // 第一个 thinking 在工具开始时要被收尾（有 durationMs）
    expect(process[0]).toMatchObject({ type: 'thinking', text: '用户问了什么' })
    expect(typeof process[0].durationMs).toBe('number')
    // 工具状态补成 completed + 耗时
    expect(recInput.raw.tools[0]).toMatchObject({ id: 't1', name: 'Read', status: 'completed' })
    expect(typeof recInput.raw.tools[0].durationMs).toBe('number')
    // tool 事件与 tool_result 事件都推给了前端
    const toolEvent = handle.events.find(e => e.event === 'tool')!
    expect(toolEvent.data).toMatchObject({ id: 't1', status: 'running' })
    const toolResultEvent = handle.events.find(e => e.event === 'tool_result')!
    expect(toolResultEvent.data).toMatchObject({ id: 't1', status: 'completed' })
  })

  it('一轮连续两个工具，都收进 toolEvents 并按顺序展示', async () => {
    const handle = driveTurn([
      initMsg(),
      toolUse('t1', 'Grep', { pattern: 'foo' }),
      toolUse('t2', 'Read', { file_path: 'b.ts' }),
      toolResult('t1', 'grep 结果'),
      toolResult('t2', '文件内容'),
      textDelta('两个工具都用完了'),
      resultMsg(),
    ])
    const result = await handle.promise
    expect(result.phase).toBe('succeeded')

    const recInput = turns.recordTurn.mock.calls[0][0]
    expect(recInput.raw.tools.map((t: { id: string }) => t.id)).toEqual(['t1', 't2'])
    expect(recInput.raw.tools.every((t: { status: string }) => t.status === 'completed')).toBe(true)
    const processTypes = recInput.raw.process.map((p: { type: string }) => p.type)
    expect(processTypes).toEqual(['tool', 'tool', 'text'])
  })

  it('工具返回错误后模型仍能继续，错误内容记在工具上', async () => {
    const handle = driveTurn([
      initMsg(),
      toolUse('t1', 'Read', { file_path: 'c.ts' }),
      toolResult('t1', '文件不存在', true),
      textDelta('文件不存在，我换一种方式'),
      resultMsg(),
    ])
    const result = await handle.promise
    expect(result.phase).toBe('succeeded')

    const recInput = turns.recordTurn.mock.calls[0][0]
    expect(recInput.raw.tools[0]).toMatchObject({ id: 't1', status: 'error', error: '文件不存在' })
    const toolResultEvent = handle.events.find(e => e.event === 'tool_result')!
    expect(toolResultEvent.data).toMatchObject({ id: 't1', status: 'error', error: '文件不存在' })
  })

  it('tool_result 后模型自动续写，不等待下一条用户消息', async () => {
    // 脚本里 tool_result 之后紧跟 thinking + 正文 + result ——
    // runTurn 消费流时收到 tool_result 只是整理事件，不会停、不会等。
    const handle = driveTurn([
      initMsg(),
      toolUse('t1', 'Bash', { command: 'echo hi' }),
      toolResult('t1', 'hi'),
      thinkingDelta('继续想'),
      textDelta('续写的内容'),
      resultMsg(),
    ])
    const result = await handle.promise
    expect(result.phase).toBe('succeeded')
    expect(eventNames(handle)).toEqual(
      expect.arrayContaining(['tool_result', 'thinking', 'delta', 'done']),
    )
    // 一轮只写一次库 —— 续写不会拆成第二轮
    expect(turns.recordTurn).toHaveBeenCalledTimes(1)
  })
})

describe('runTurn：中止与失败', () => {
  it('浏览器断线后真实 runTurn 继续并严格写入 Haven', async () => {
    const browser = new AbortController()
    const turn = createTurnBroadcast({ sessionId: 'ob2-disconnected-real-turn', requestId: 'request-disconnected',
      userText: '你好', attachmentIds: [], startedAt: Date.now() }, async () => {})!
    const response = turnStream(turn, browser.signal)
    const handle = driveTurn([initMsg(), textDelta('完整回复'), resultMsg()], {
      sessionId: turn.sessionId, requestId: turn.requestId, signal: turn.controller.signal,
      send: (event, data) => {
        publishTurn(turn, event, data)
        if (event === 'delta') browser.abort()
      },
    })
    const result = await handle.promise
    finishTurn(turn)
    expect(browser.signal.aborted).toBe(true)
    expect(turn.controller.signal.aborted).toBe(false)
    expect(result.phase).toBe('succeeded')
    expect(turns.recordTurn).toHaveBeenCalledOnce()
    expect(turns.recordTurn.mock.calls[0][0]).toMatchObject({ requestId: turn.requestId, userText: '你好', assistantText: '完整回复' })
    expect(turn.events.some(event => event.event === 'done')).toBe(true)
    await response.body!.cancel()
  })

  it('显式取消轮次：cancelled、不写库、busy 释放后可立即再发', async () => {
    const handle = driveTurn([
      initMsg(),
      textDelta('半截'),
      { _hang: true } as unknown as SDKMessage,
    ])

    // 等主循环进入挂起状态，然后显式取消轮次
    await new Promise(resolve => setTimeout(resolve, 20))
    handle.ac.abort()

    const result = await handle.promise
    expect(result.ok).toBe(false)
    expect(result.phase).toBe('cancelled')
    // 中止的轮次不写 Haven
    expect(turns.recordTurn).not.toHaveBeenCalled()
    // SSE 流也关了（前端会显示「连接已断开」而不是一直转圈）
    expect(handle.closed).toBe(true)

    // busy 已释放：同一个会话立刻再来一轮，能正常答完
    const again = driveTurn([initMsg(), textDelta('第二轮'), resultMsg()])
    const result2 = await again.promise
    expect(result2.ok).toBe(true)
    expect(result2.phase).toBe('succeeded')
  })

  it('provider 503：保留结构化原因和半截过程、错误轮不写库、子进程可立即重试', async () => {
    const handle = driveTurn([
      initMsg(),
      textDelta('已经生成的半截'),
      {
        ...resultMsg('error_during_execution', true, ['Provider temporarily unavailable']),
        terminal_reason: 'api_error',
      } as SDKMessage,
    ])
    const result = await handle.promise

    expect(result).toMatchObject({
      ok: false, phase: 'failed', failureKind: 'upstream',
      persistenceOutcome: 'explicit_failure', nativeTurnUuid: expect.any(String),
    })
    expect(handle.events.find(event => event.event === 'error')?.data).toMatchObject({
      code: 'upstream_failed',
      message: 'Provider temporarily unavailable',
      stage: 'upstream',
      request_id: 'request-test-1',
      subtype: 'error_during_execution',
      terminal_reason: 'api_error',
      errors: ['Provider temporarily unavailable'],
      generated_not_saved: true,
    })
    // 错误轮次不写入 Haven
    expect(turns.recordTurn).not.toHaveBeenCalled()

    // dropSession 已把坏子进程收掉，同一会话立刻重试能成功
    const again = driveTurn([initMsg(), textDelta('重试成功'), resultMsg()])
    const result2 = await again.promise
    expect(result2.ok).toBe(true)
    expect(result2.phase).toBe('succeeded')
    expect(turns.recordTurn).toHaveBeenCalledTimes(1)
  })

  it('Pro 中途命中额度：保存用户消息、半截回复和额度中断标记', async () => {
    const handle = driveTurn([
      initMsg(),
      textDelta('已经生成的半截'),
      {
        type: 'rate_limit_event',
        rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour' },
      } as SDKMessage,
      resultMsg('error_during_execution', true, ['Usage limit reached']),
    ], { config: makeConfig({ cred: 'subscription' }) })
    const result = await handle.promise

    expect(result).toMatchObject({
      ok: true, phase: 'succeeded', interrupted: true, interruptedReason: 'pro_limit',
    })
    expect(turns.recordTurn).toHaveBeenCalledTimes(1)
    expect(turns.recordTurn.mock.calls[0][0]).toMatchObject({
      userText: '你好',
      assistantText: '已经生成的半截',
      raw: { interrupted: true, interrupted_reason: 'pro_limit' },
    })
    expect(handle.events.find(event => event.event === 'done')?.data).toMatchObject({
      interrupted: true,
      interrupted_reason: 'pro_limit',
    })
  })

  it('Pro 在输出前命中额度：仍保存用户消息和空回复状态', async () => {
    const handle = driveTurn([
      initMsg(),
      resultMsg('error_during_execution', true, ["You've reached your usage limit"]),
    ], { config: makeConfig({ cred: 'subscription' }) })
    const result = await handle.promise

    expect(result).toMatchObject({
      ok: true, phase: 'succeeded', interrupted: true, interruptedReason: 'pro_limit',
    })
    expect(turns.recordTurn).toHaveBeenCalledTimes(1)
    expect(turns.recordTurn.mock.calls[0][0]).toMatchObject({
      userText: '你好',
      assistantText: '',
      raw: { interrupted: true, interrupted_reason: 'pro_limit' },
    })
  })

  it('Pro 以 blocking_limit 终止：即使没有英文额度文案也按额度中断保存', async () => {
    const handle = driveTurn([
      initMsg(),
      textDelta('已经生成的半截'),
      {
        ...resultMsg('error_during_execution', true),
        terminal_reason: 'blocking_limit',
      } as SDKMessage,
    ], { config: makeConfig({ cred: 'subscription' }) })
    const result = await handle.promise

    expect(result).toMatchObject({
      ok: true, phase: 'succeeded', interrupted: true, interruptedReason: 'pro_limit',
    })
    expect(turns.recordTurn).toHaveBeenCalledTimes(1)
    expect(turns.recordTurn.mock.calls[0][0]).toMatchObject({
      assistantText: '已经生成的半截',
      raw: { interrupted: true, interrupted_reason: 'pro_limit' },
    })
    expect(handle.events.find(event => event.event === 'done')?.data).toMatchObject({
      interrupted: true,
      interrupted_reason: 'pro_limit',
    })
  })

  it('生成后发生 409：只发结构化 error，不发 done，并收掉私有 cc 进程', async () => {
    turns.recordTurn.mockResolvedValueOnce({
      ok: false,
      stored: false,
      turnId: 0,
      roundId: 0,
      elapsedMs: 1,
      error: '另一端产生了新消息，请刷新后重试',
      httpStatus: 409,
      idempotentReplay: false,
      code: 'conversation_conflict',
      details: { expected_last_round_id: 0, actual_last_round_id: 1 },
    })
    const handle = driveTurn([initMsg(), textDelta('已生成正文'), resultMsg()])
    const result = await handle.promise

    expect(result).toMatchObject({
      phase: 'failed', failureKind: 'persistence', persistenceOutcome: 'explicit_failure',
      nativeTurnUuid: expect.any(String),
    })
    expect(eventNames(handle)).not.toContain('done')
    const error = handle.events.find(event => event.event === 'error')?.data
    expect(error).toMatchObject({
      code: 'conversation_conflict',
      http_status: 409,
      generated_not_saved: true,
      actual_last_round_id: 1,
    })
  })
})


describe('runTurn：房间封存', () => {
  const roomTool = 'mcp__renamed_ob__room'
  function roomConfig() { return makeConfig({ sdkMcpServers: { renamed_ob: { type: 'http', url: 'http://localhost/mcp' } } }) }
  function enter(id = 'enter-1', room = 'room_abcdef123456') {
    return [toolUse(id, roomTool, { action: 'enter', title: '礼物' }), toolResult(id, '进门 [' + room + '] 礼物 · 锁至 2099-01-01T00:00:00+08:00')]
  }
  it('FastMCP 包成 JSON 的房间结果也能解析锁和标题', async () => {
    const handle = driveTurn([initMsg(),
      toolUse('enter-j', roomTool, { action: 'enter' }),
      toolResult('enter-j', JSON.stringify({ result: '进门 [room_abcdef123456] 礼物 · 锁至 2099-01-01T00:00:00+08:00' })),
      toolUse('leave-j', roomTool, { action: 'leave' }), toolResult('leave-j', JSON.stringify({ result: '出门 [room_abcdef123456] 礼物' })),
      textDelta('好了'), resultMsg()], { config: roomConfig() })
    await handle.promise
    const door = handle.events.find(e => e.event === 'room_leave')!.data
    expect(door).toMatchObject({ roomId: 'room_abcdef123456', roomTitle: '礼物', lockUntil: '2099-01-01T00:00:00+08:00' })
  })
  it('收走同条消息紧邻 thinking，封存各类事件，只把门牌和出门后的正文写库', async () => {
    const handle = driveTurn([initMsg(), thinkingDelta('门前私密思考'), ...enter(),
      thinkingDelta('房间内思考'), textDelta('房间内正文'),
      toolUse('private-read', 'Read', { file_path: 'secret.txt' }), toolResult('private-read', '房间工具结果'),
      toolUse('leave-1', roomTool, { action: 'leave', note: '下次接着写' }), toolResult('leave-1', '出门 [room_abcdef123456] 礼物 · 锁已清除'),
      textDelta('我回来了'), resultMsg()], { config: roomConfig() })
    await handle.promise
    const roomEnter = handle.events.find(e => e.event === 'room_enter')!
    expect(roomEnter.data.retractIds).toHaveLength(1)
    const record = turns.recordTurn.mock.calls[0][0]
    expect(record.assistantText).toBe('我回来了')
    expect(record.raw.thinking).toBeUndefined()
    expect(record.raw.process.map((e: { type: string }) => e.type)).toEqual(['room', 'text'])
    expect(record.raw.tools).toEqual([])
    expect(JSON.stringify(record)).not.toMatch(/房间内|secret.txt|下次接着写|房间工具结果|门前私密思考/)
    const afterEntry = handle.events.slice(handle.events.indexOf(roomEnter))
    expect(JSON.stringify(afterEntry)).not.toMatch(/房间内|secret.txt|下次接着写|房间工具结果/)
    expect(afterEntry.filter(e => e.event === 'tool')).toHaveLength(0)
    expect(handle.events.find(e => e.event === 'room_leave')?.data.lockUntil).toBeUndefined()
  })
  it('open 先出门；一轮多次进出分别留门牌', async () => {
    const handle = driveTurn([initMsg(), ...enter(), textDelta('一号私密'),
      toolUse('open-1', roomTool, { action: 'open', room_id: 'room_abcdef123456' }), toolResult('open-1', '房间已打开 [room_abcdef123456] 礼物\n公开正文'),
      ...enter('enter-2', 'room_abcdef654321'), textDelta('二号私密'), resultMsg()], { config: roomConfig() })
    await handle.promise
    const names = eventNames(handle)
    expect(names.filter(n => n === 'room_enter')).toHaveLength(2)
    expect(names.filter(n => n === 'room_leave')).toHaveLength(2)
    expect(names.indexOf('room_leave')).toBeLessThan(names.indexOf('tool'))
    const record = turns.recordTurn.mock.calls[0][0]
    expect(record.assistantText).toBe('')
    expect(record.raw.process.map((e: { type: string }) => e.type)).toEqual(['room', 'tool', 'room'])
    expect(record.raw.tools[0].result).toContain('房间文件：')
    expect(JSON.stringify(record)).not.toMatch(/一号私密|二号私密/)
  })
  it('只有进门也保存门牌；不从 SDK result 补回私密正文', async () => {
    const result = { ...resultMsg(), result: 'SDK重复的私密正文' } as SDKMessage
    const handle = driveTurn([initMsg(), ...enter(), textDelta('私密正文'), result], { config: roomConfig() })
    await handle.promise
    expect(turns.recordTurn).toHaveBeenCalledTimes(1)
    const record = turns.recordTurn.mock.calls[0][0]
    expect(record.assistantText).toBe('')
    expect(record.raw.process[0]).toMatchObject({ type: 'room', roomId: 'room_abcdef123456', sealed: false })
    expect(JSON.stringify(handle.events)).not.toContain('SDK重复')
  })
  it('换到另一条 assistant 消息后，不收走上条 thinking', async () => {
    const handle = driveTurn([initMsg(), thinkingDelta('可见思考'),
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'thinking', thinking: '可见思考' }] } } as SDKMessage,
      ...enter(), resultMsg()], { config: roomConfig() })
    await handle.promise
    expect(handle.events.find(e => e.event === 'room_enter')?.data.retractIds).toEqual([])
    expect(turns.recordTurn.mock.calls[0][0].raw.thinking).toBe('可见思考')
  })
  it('模型报错仍自动出门、保存来访与门牌，错误文本不外泄', async () => {
    const handle = driveTurn([initMsg(), textDelta('门外已说'), ...enter(), textDelta('房间私密'), resultMsg('error_during_execution', true, ['错误包含房间私密'])], { config: roomConfig() })
    await handle.promise
    expect(eventNames(handle)).toContain('room_leave')
    expect(turns.recordTurn.mock.calls[0][0].raw.process.at(-1).type).toBe('room')
    expect(turns.recordTurn.mock.calls[0][0].assistantText).toBe('门外已说')
    expect(JSON.stringify(handle.events)).not.toContain('房间私密')
  })
  it('后台 wake 回空正文也把门牌交给后台持久化', async () => {
    const handle = driveTurn([initMsg(), ...enter(), textDelta('私密 wake'), resultMsg()], { config: roomConfig(), turnKind: 'agent_wake', persistTurn: false })
    const result = await handle.promise
    expect(result.assistantText).toBe('')
    expect(result.process?.[0]).toMatchObject({ type: 'room', roomId: 'room_abcdef123456' })
    expect(turns.recordTurn).not.toHaveBeenCalled()
  })
})
