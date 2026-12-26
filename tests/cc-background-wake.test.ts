import { beforeEach, describe, expect, it, vi } from 'vitest'

const loader = vi.hoisted(() => ({ load: vi.fn() }))
const runner = vi.hoisted(() => ({ run: vi.fn() }))
const live = vi.hoisted(() => ({ peek: vi.fn(), pending: vi.fn() }))
const haven = vi.hoisted(() => ({ record: vi.fn(), getTurn: vi.fn(), begin: vi.fn(), patch: vi.fn() }))
const outcomes = vi.hoisted(() => ({ record: vi.fn() }))

vi.mock('@/app/lib/cc/turnInputs', () => ({ loadBackgroundTurnInputs: loader.load }))
vi.mock('@/app/lib/cc/runTurn', () => ({ runTurn: runner.run }))
vi.mock('@/app/lib/ccSession', () => ({ peekSession: live.peek }))
vi.mock('@/app/lib/ccChannel', () => ({ hasPending: live.pending }))
vi.mock('@/app/lib/cc/turnOutcome', () => ({ recordTurnOutcome: outcomes.record }))
vi.mock('@/app/lib/havenTurns', () => ({
  recordTurnStrict: haven.record,
  getTurnByRequestId: haven.getTurn,
  beginAgentWakeRun: haven.begin,
  patchAgentWakeSchedule: haven.patch,
}))

import { runBackgroundWake, wakePrompt } from '@/app/lib/cc/backgroundWakeTurn'

describe('multi-alarm wake prompt', () => {
  it('includes only pending alarms when present and preserves tag attributes', () => {
    const input = { sessionId: 'window-1', at: '2026-10-02T12:00:00Z', cause: 'agent_schedule' as const, reason: '药；饭' }
    expect(wakePrompt(input)).toBe('<agent_wake cause="agent_schedule" reason="药；饭"/>')
    expect(wakePrompt({ ...input, pendingAlarms: [
      { alarm_id: 'w_000001', at: '2026-10-02T13:00:00Z', reason: '吃药' },
      { alarm_id: 'w_000002', at: '2026-10-03T00:30:00Z', reason: '起床' },
    ] })).toBe('<agent_wake cause="agent_schedule" reason="药；饭"/>\n还挂着的闹钟：w_000001 21:00 吃药；w_000002 10-03 08:30 起床')
  })
})
import { resetSessionTurnCoordinatorForTests, runForegroundSessionTurn } from '@/app/lib/cc/sessionTurnCoordinator'

beforeEach(() => {
  vi.clearAllMocks()
  resetSessionTurnCoordinatorForTests()
  live.peek.mockReturnValue(null)
  live.pending.mockReturnValue(false)
  loader.load.mockResolvedValue({
    persona: { id: 'ombre' },
    config: { laneId: 'subscription', model: 'claude-test', cred: 'subscription' },
    sessionSnapshot: { ok: true, session: { cc_seen_round_id: 3 } },
    resumeHint: 'native-session',
    laneId: 'subscription',
  })
  runner.run.mockResolvedValue({
    ok: true, phase: 'succeeded', assistantText: '醒了', nativeTurnUuid: 'native-wake-uuid',
  })
  haven.record.mockResolvedValue({ ok: true, stored: true, turnId: 4, roundId: 4 })
  haven.getTurn.mockResolvedValue({ ok: true, found: false, turn: null, error: '', httpStatus: 404 })
  haven.begin.mockResolvedValue({ ok: true, status: 'started', run: {}, error: '', httpStatus: 200 })
  haven.patch.mockResolvedValue({ ok: true, schedule: {}, error: '', httpStatus: 200 })
  outcomes.record.mockResolvedValue(undefined)
})

describe('Dashboard background wake runner', () => {
  it.each(['agent_schedule', 'cache_keepalive', 'random_wake_first', 'long_silence_second'] as const)('saves the actual API lane and SDK session for %s', async cause => {
    const config = {
      laneId: 'api:a', cred: 'api', providerId: 'a', model: 'claude-test', mode: 'chat',
      effort: 'high', thinking: false, contextRevision: 7,
      webSettings: { searchEnabled: false, fetchEnabled: false },
      envOverrides: { authToken: 'synthetic-secret' },
    }
    loader.load.mockResolvedValue({
      persona: { id: 'ombre' }, config, laneId: config.laneId, resumeHint: 'native-old',
      sessionSnapshot: { ok: true, session: { cc_seen_round_id: 3 } },
    })
    const rollingSeed = { newSessionId: 'native-new', contextRevision: 7, days: [] }
    runner.run.mockResolvedValueOnce({
      ok: true, phase: 'succeeded', nativeSessionId: 'native-new', rollingSeed,
      assistantText: cause === 'cache_keepalive' ? '[agent_wake_noop]' : '醒了',
    })
    const result = await runBackgroundWake({
      sessionId: 'window-1', laneId: config.laneId, wakeId: 'wake-api', at: '2026-08-31T12:55:00Z', cause,
    })
    expect(result.status).toBe('completed')
    const saved = haven.record.mock.calls[0][0]
    expect(saved).toMatchObject({
      laneId: 'api:a', turnKind: 'agent_wake',
      raw: {
        cred_mode: 'api', cc_lane_id: 'api:a', provider_id: 'a', cc_session_id: 'native-new',
        rolling_context_revision: 7, rolling_seed: rollingSeed, mode: 'chat',
        settings: { cred: 'api', provider_id: 'a', model: 'claude-test', effort: 'high', thinking_on: false },
      },
    })
    expect(saved.raw.settings).not.toHaveProperty('web')
    expect(JSON.stringify(saved.raw)).not.toContain('synthetic-secret')
  })

  it.each(['quiet', 'loud', 'noop', 'empty'])('persists %s delivery and preserves non-marker events', async delivery => {
    const body = '第一段。\n第二段。'
    const text = delivery === 'quiet' ? ` \n[agent_wake_quiet] ${body}`
      : delivery === 'noop' ? '[agent_wake_noop] [agent_wake_quiet] 不说'
      : delivery === 'empty' ? '[agent_wake_quiet] \n' : body
    const tool = { type: 'tool', id: 'tool', tool: { id: 't', name: 'room', input: {}, status: 'done' } }
    const room = { type: 'room', id: 'room', roomId: 'r', enteredAt: 1, leftAt: 2 }
    const middle = { type: 'text', id: 'middle', text: '正文中 [agent_wake_quiet] 原样保留' }
    runner.run.mockResolvedValueOnce({ ok: true, phase: 'succeeded', assistantText: text,
      process: [{ type: 'text', id: 'body', text }, tool, room, middle],
      displaySegments: { version: 3, segments: [{ kind: 'text', markdown: text }] },
    })
    const result = await runBackgroundWake({ sessionId: 'window-1', wakeId: 'delivery-test',
      at: '2026-10-04T12:00:00Z', cause: 'agent_schedule' })
    const saved = haven.record.mock.calls[0][0]
    const expected = delivery === 'noop' || delivery === 'empty' ? '' : body
    expect(saved.assistantText).toBe(expected)
    expect(saved.raw.display_segments.segments.map((segment: { markdown: string }) => segment.markdown).join('')).toBe(expected)
    expect(saved.raw.process).toEqual(expect.arrayContaining([tool, room, middle]))
    expect(saved.raw.process.find((event: { id: string }) => event.id === 'body')?.text).toBe(delivery === 'noop' ? undefined : expected)
    expect(saved.agentWakeUpdate.agent_wake.delivery).toBe(delivery === 'noop' ? undefined : delivery === 'quiet' ? 'quiet' : 'loud')
    expect(result).toMatchObject({ status: 'completed', turn: { assistantText: expected, process: saved.raw.process } })
  })
  it('restores one lane and invokes the common turn without persistence or SSE', async () => {
    const result = await runBackgroundWake({
      sessionId: 'window-1', wakeId: 'wake-1', at: '2026-08-31T12:55:00Z', cause: 'cache_keepalive',
    })
    expect(result).toMatchObject({ status: 'completed', laneId: 'subscription' })
    expect(runner.run).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 'window-1', requestId: 'wake-1', resumeHint: 'native-session',
      text: '<agent_wake cause="cache_keepalive"/>',
      turnKind: 'agent_wake', persistTurn: false,
    }))
    expect(haven.record).toHaveBeenCalledWith(expect.objectContaining({
      requestId: 'wake-1', expectedLastRoundId: 3, turnKind: 'agent_wake', laneId: 'subscription',
      raw: expect.objectContaining({ cc_turn_uuid: 'native-wake-uuid', cred_mode: 'subscription' }),
    }))
    expect(haven.record.mock.calls[0][0].raw.provider_id).toBeUndefined()
    expect(haven.record.mock.calls[0][0].raw.cc_session_id).toBeUndefined()
  })

  it('sends only the cause and optional reason to the model', async () => {
    await runBackgroundWake({
      sessionId: 'window-1', wakeId: 'wake-scheduled', at: '2026-08-31T12:55:00Z',
      cause: 'agent_schedule', reason: '稍后再看',
    })

    expect(runner.run).toHaveBeenCalledWith(expect.objectContaining({
      requestId: 'wake-scheduled',
      text: '<agent_wake cause="agent_schedule" reason="稍后再看"/>',
    }))
  })

  it('begins the persisted run only after the coordinator gate and rejects a stale lane', async () => {
    const stale = await runBackgroundWake({
      sessionId: 'window-1', wakeId: 'wake-stale', at: '2026-08-31T12:55:00Z',
      cause: 'cache_keepalive', laneId: 'api:old', leaseOwner: 'scheduler-1', scheduleVersion: 3,
    })
    expect(stale).toEqual({ status: 'superseded', reason: 'claimed_lane_is_not_active' })
    expect(haven.begin).not.toHaveBeenCalled()
    expect(runner.run).not.toHaveBeenCalled()

    const started = await runBackgroundWake({
      sessionId: 'window-1', wakeId: 'wake-current', at: '2026-08-31T12:55:00Z',
      cause: 'cache_keepalive', laneId: 'subscription', leaseOwner: 'scheduler-1', scheduleVersion: 3,
    })
    expect(started.status).toBe('completed')
    expect(haven.begin).toHaveBeenCalledBefore(runner.run)
  })

  it('replays an already persisted wake without another model request', async () => {
    haven.getTurn.mockResolvedValueOnce({
      ok: true, found: true, error: '', httpStatus: 200,
      turn: { id: 19, session_id: 'window-1', turn_kind: 'agent_wake' },
    })
    const result = await runBackgroundWake({
      sessionId: 'window-1', wakeId: 'wake-replay', at: '2026-08-31T12:55:00Z',
      cause: 'agent_schedule', laneId: 'subscription', leaseOwner: 'scheduler-1', scheduleVersion: 3,
    })
    expect(result).toMatchObject({ status: 'completed', turnId: 19, replayed: true })
    expect(haven.begin).not.toHaveBeenCalled()
    expect(runner.run).not.toHaveBeenCalled()
  })

  it('does not call the model when Haven invalidates or limits the claimed run', async () => {
    haven.begin.mockResolvedValueOnce({ ok: true, status: 'superseded', run: {}, error: '', httpStatus: 200 })
    const stale = await runBackgroundWake({
      sessionId: 'window-1', wakeId: 'wake-old', at: '2026-08-31T12:55:00Z',
      cause: 'conversation_silence', laneId: 'subscription', leaseOwner: 'scheduler-1', scheduleVersion: 2,
    })
    expect(stale.status).toBe('superseded')
    expect(runner.run).not.toHaveBeenCalled()

    haven.begin.mockResolvedValueOnce({ ok: true, status: 'limit_reached', run: {}, error: '', httpStatus: 200 })
    const limited = await runBackgroundWake({
      sessionId: 'window-1', wakeId: 'wake-limit', at: '2026-08-31T12:55:00Z',
      cause: 'cache_keepalive', laneId: 'subscription', leaseOwner: 'scheduler-1', scheduleVersion: 3,
    })
    expect(limited).toEqual({ status: 'deferred', reason: 'session_blocked' })
    expect(runner.run).not.toHaveBeenCalled()
  })

  it('does not call the model while approval/compaction state blocks the session', async () => {
    live.pending.mockReturnValue(true)
    const result = await runBackgroundWake({
      sessionId: 'window-1', at: '2026-08-31T12:55:00Z', cause: 'agent_schedule',
    })
    expect(result).toEqual({ status: 'deferred', reason: 'session_blocked' })
    expect(runner.run).not.toHaveBeenCalled()
  })

  it('pauses automatic wakes after an authentication failure', async () => {
    runner.run.mockResolvedValueOnce({
      ok: false, phase: 'failed', failureKind: 'authentication', error: 'Claude 登录态失效',
    })
    const result = await runBackgroundWake({
      sessionId: 'window-1', wakeId: 'wake-auth', at: '2026-08-31T12:55:00Z', cause: 'cache_keepalive',
    })

    expect(result).toMatchObject({
      status: 'failed', failureKind: 'authentication', retryAfterSeconds: 3600,
    })
    expect(haven.patch).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 'window-1',
      laneId: 'subscription',
      changes: expect.objectContaining({
        keepalive_paused_until_user: true,
        next_agent_wake_at: '',
        conversation_silence_check_at: '',
      }),
    }))
    expect(haven.record).not.toHaveBeenCalled()
  })

  it('does not persist a Pro session-limit notice as an agent wake message', async () => {
    runner.run.mockResolvedValueOnce({
      ok: true,
      phase: 'succeeded',
      assistantText: "You've hit your session limit · resets 9:50pm (UTC)",
      interrupted: true,
      interruptedReason: 'pro_limit',
      nativeTurnUuid: 'native-limit-uuid',
    })
    const result = await runBackgroundWake({
      sessionId: 'window-1', wakeId: 'wake-limit', at: '2026-09-19T20:32:59Z',
      cause: 'conversation_silence',
    })

    expect(result).toMatchObject({
      status: 'failed', failureKind: 'pro_limit', retryAfterSeconds: 3600,
    })
    expect(haven.record).not.toHaveBeenCalled()
    expect(outcomes.record).toHaveBeenCalledWith(expect.objectContaining({
      turnUuid: 'native-limit-uuid', requestId: 'wake-limit',
      outcome: 'explicit_failure', reason: 'subscription_limit',
    }))
  })

  it('persists a no-op wake without marker text while retaining tool and room events', async () => {
    const keptProcess = [
      { type: 'thinking', id: 'thinking-1', text: '她现在应该在忙，先不打扰。' },
      { type: 'tool', id: 'tool-1', tool: { id: 't1', name: 'room', input: { action: 'enter' }, status: 'done' } },
      { type: 'room', id: 'visit-1', roomId: 'room_abc', roomTitle: '', enteredAt: 1000, leftAt: 2000 },
    ]
    runner.run.mockResolvedValueOnce({
      ok: true,
      phase: 'succeeded',
      assistantText: '[agent_wake_noop] 路过了，不打扰',
      thinking: '她现在应该在忙，先不打扰。',
      process: [
        ...keptProcess,
        { type: 'text', id: 'noop-1', text: '\n[agent_wake_noop] 路过了，不打扰' },
        { type: 'text', id: 'blank-1', text: ' \n\t' },
      ],
      modelActivityAt: Date.parse('2026-08-31T12:55:01Z'),
      cacheDiagnostic: {
        version: 1,
        dashboard_instance_id: 'dashboard-test',
        turn_kind: 'agent_wake',
        lane: 'subscription',
        cc_session_id: 'native-session',
        resume_hint: 'native-session',
        iterator: 'cold_resumed',
        iterator_created_at: '2026-08-31T12:55:00.000Z',
        model_request_started_at: '2026-08-31T12:55:01.000Z',
        system_hash: 'system-hash',
        tools_hash: 'tools-hash',
        mcp_hash: 'mcp-hash',
        options_hash: 'options-hash',
        tool_names: ['WebSearch', 'WebFetch'],
        mcp_server_names: ['agent-wake'],
      },
      wakeOps: [{ action: 'schedule', alarm_id: 'w_123abc', at: '2026-08-31T13:25:00Z', reason: '稍后再看' }],
    })
    const result = await runBackgroundWake({
      sessionId: 'window-1', wakeId: 'wake-noop', at: '2026-08-31T12:55:00Z', cause: 'cache_keepalive',
    })
    expect(result).toMatchObject({ status: 'completed', turn: { assistantText: '', process: keptProcess } })
    expect(haven.record).toHaveBeenCalledWith(expect.objectContaining({
      assistantText: '',
      raw: expect.objectContaining({
        thinking: '她现在应该在忙，先不打扰。',
        process: keptProcess,
        cache_diagnostic: expect.objectContaining({
          dashboard_instance_id: 'dashboard-test',
          iterator: 'cold_resumed',
          system_hash: 'system-hash',
          options_hash: 'options-hash',
        }),
      }),
      agentWakeUpdate: expect.objectContaining({
        wake_cause: 'cache_keepalive',
        agent_wake: expect.objectContaining({ status: '路过了，不打扰' }),
        wake_ops: [expect.objectContaining({ action: 'schedule' })],
      }),
    }))
  })

  it('keeps the session lock until the wake is persisted to Haven', async () => {
    let finishPersist!: (value: { ok: true; stored: true; turnId: number; roundId: number }) => void
    haven.record.mockImplementationOnce(() => new Promise(resolve => { finishPersist = resolve }))

    const wake = runBackgroundWake({
      sessionId: 'window-1', wakeId: 'wake-race', at: '2026-09-18T11:35:00Z',
      cause: 'conversation_silence',
    })
    await vi.waitFor(() => expect(haven.record).toHaveBeenCalledOnce())

    const foregroundRun = vi.fn(async () => 'foreground-finished')
    const foreground = runForegroundSessionTurn('window-1', foregroundRun)
    await Promise.resolve()
    expect(foregroundRun).not.toHaveBeenCalled()

    finishPersist({ ok: true, stored: true, turnId: 4, roundId: 4 })
    await expect(wake).resolves.toMatchObject({ status: 'completed', turnId: 4 })
    await expect(foreground).resolves.toBe('foreground-finished')
    expect(foregroundRun).toHaveBeenCalledOnce()
  })
})

it('supersedes old CC keepalive before GPT generation or Haven begin', async () => {
  loader.load.mockResolvedValue({ engine: 'gpt_subscription' })
  await expect(runBackgroundWake({
    sessionId: 'gpt-window', wakeId: 'stale-cc-wake', at: '2026-11-19T01:00:00Z',
    cause: 'cache_keepalive', laneId: 'subscription',
  })).resolves.toMatchObject({ status: 'superseded' })
  expect(haven.begin).not.toHaveBeenCalled()
  expect(runner.run).not.toHaveBeenCalled()
})
