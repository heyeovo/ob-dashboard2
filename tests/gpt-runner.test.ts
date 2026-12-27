import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { useGptChat } from '@/app/cc/useGptChat'
import { turnsToMessages } from '@/app/cc/ccHistory'
import type { CcMessage } from '@/app/cc/types'

const f = vi.hoisted(() => ({ session: vi.fn(), history: vi.fn(), persona: vi.fn(), lookup: vi.fn(),
  patch: vi.fn(), persist: vi.fn(), begin: vi.fn(), schedule: vi.fn(), recall: vi.fn(), rolling: vi.fn(), stream: vi.fn(), control: vi.fn(),
  voice: vi.fn(), attachments: vi.fn(), mcpConfig: vi.fn(), mcpRuntime: vi.fn(), capabilities: vi.fn() }))
vi.mock('@/app/lib/gptSubscription/modelCapabilities', () => ({ getGptModelCapabilities: f.capabilities }))
vi.mock('@/app/lib/ccMcp', () => ({ loadMcpConfig: f.mcpConfig, readExistingMcpConfig: f.mcpConfig }))
vi.mock('@/app/lib/selfhost/mcp', async importOriginal => ({
  mcpConfigDigest: (await importOriginal<typeof import('@/app/lib/selfhost/mcp')>()).mcpConfigDigest,
  createSelfhostMcpRuntime: f.mcpRuntime,
}))
vi.mock('@/app/lib/havenAttachments', () => ({ resolveAttachments: f.attachments, fetchAttachmentResponse: f.voice }))
vi.mock('@/app/lib/havenTurns', () => ({ getConversationSession: f.session, listAllTurns: f.history,
  getTurnByRequestId: f.lookup, patchConversationSessionState: f.patch, recordTurnStrict: f.persist, beginAgentWakeRun: f.begin, getAgentWakeSchedule: f.schedule }))
vi.mock('@/app/lib/havenPersonas', () => ({ getPersona: f.persona, buildPersonaAppend: () => '人设' }))
vi.mock('@/app/lib/havenRecall', () => ({ recallForPrompt: f.recall }))
vi.mock('@/app/lib/cc/windowPrompt', () => ({ loadRollingWindowAppend: f.rolling,
  withRollingRoomDoors: async () => '门牌-secret',
  composeWindowPersonaAppend: (_p: unknown, _s: unknown, _id: unknown, append: string) => `人设\n${append}` }))
vi.mock('@/app/lib/gptSubscription/transport', async importOriginal => {
  const actual = await importOriginal<typeof import('@/app/lib/gptSubscription/transport')>()
  return { ...actual, streamGpt: f.stream, controlGptRequest: f.control }
})

vi.mock('@/app/lib/cc/agentWakePrompt', async importOriginal => ({
  ...await importOriginal<typeof import('@/app/lib/cc/agentWakePrompt')>(),
  refreshAgentWakePromptConfig: vi.fn(),
}))

import { parseRoomReveal } from '@/app/lib/roomTypes'
import { startGptTurn, getGptTurn, stopGptTurn, requestFingerprint, runGptBackgroundWake, stopGptBackgroundWake } from '@/app/lib/gptSubscription/runner'
import { GET, POST, DELETE } from '@/app/api/cc-chat-gpt/route'
import { configureServerDrain, resetServerDrainForTests, startDrain } from '@/app/lib/serverDrain'
import { GptTransportError, type GptModelInput } from '@/app/lib/gptSubscription/transport'
import { mcpConfigDigest } from '@/app/lib/selfhost/mcp'
import { answerPermission, workbenchState } from '@/app/lib/ccChannel'
import type { GptRequest } from '@/app/lib/gptSubscription/contract'

let sequence = 0
let session: Record<string, unknown>
function request(): GptRequest { return { session_id: `gpt-test-${++sequence}`, request_id: `r-${sequence}`,
  persona_id: 'ombre', text: '你好', expected_last_round_id: 0, model: 'gpt-test' } }
function http(body: unknown, method = 'POST') {
  return new NextRequest('http://localhost/api/cc-chat-gpt', { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
}
beforeEach(() => {
  Object.values(f).forEach(mock => mock.mockReset())
  f.capabilities.mockResolvedValue(null)
  session = { session_id: '', persona_id: 'ombre', state_version: 0, context_revision: 2,
    local_engine_preference: 'cc', rolling_context: { strategy: 'fixed_window' }, prompt_module_overrides: {},
    recall_mode: 'on', daily_review_enabled: false, daily_review_snapshot: [], handoff_snapshot: {},
    gpt_subscription_overrides: { model: 'gpt-stored' } }
  f.session.mockImplementation(async (sessionId: string) => ({ ok: true, session: { ...session, session_id: sessionId },
    bucketExclusionIds: ['excluded'], contextDays: [] }))
  f.history.mockResolvedValue({ ok: true, turns: [] })
  f.persona.mockResolvedValue({ ok: true, persona: { id: 'ombre' } })
  f.lookup.mockResolvedValue({ ok: true, found: false })
  f.schedule.mockResolvedValue({ ok: true, schedule: null })
  f.control.mockResolvedValue({ ok: true })
  f.mcpRuntime.mockResolvedValue({ tools: [], warnings: [], close: vi.fn().mockResolvedValue(undefined) })
  f.patch.mockImplementation(async (input: { sessionId: string }) => ({ ok: true, session: { ...session, session_id: input.sessionId } }))
  f.persist.mockResolvedValue({ ok: true, stored: true, turnId: 7, roundId: 1,
    userMessageId: 'u7', assistantMessageId: 'a7', idempotentReplay: false })
  f.recall.mockResolvedValue({ ok: true, additionalContext: '记忆', recalledIds: ['memory'], cardCount: 1,
    chars: 2, elapsedMs: 1, domains: [], error: '' })
  f.rolling.mockResolvedValue({ content: '钉选与回顾', history: [], pinnedBucketIds: ['pinned'] })
  f.stream.mockImplementation(async (_input, _signal, delta) => { delta('回答'); return { usage: null } })
})
afterEach(() => { resetServerDrainForTests(); vi.useRealTimers(); vi.unstubAllEnvs(); vi.unstubAllGlobals() })

describe('GPT runner', () => {
  it('emits numeric server timings once at first text, without identifiers or content', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    try {
      session.rolling_context = { strategy: 'daily_rolling' }
      f.stream.mockImplementationOnce(async (_input, _signal, delta) => {
        delta('first'); delta('second')
        return { usage: null }
      })
      const response = await startGptTurn(request(), new AbortController().signal)
      expect(await response.text()).toContain('event: done')
      expect(f.rolling.mock.calls[0][3].loadedTurns).toEqual([])
      const timings = info.mock.calls.filter(([tag]) => tag === '[gpt-first-text]')
      expect(timings).toHaveLength(1)
      expect(timings[0][1]).toMatchObject({ stepsBeforeText: 0, totalMs: expect.any(Number) })
      expect(Object.values(timings[0][1]).every(Number.isFinite)).toBe(true)
    } finally { info.mockRestore() }
  })

  it('forwards reasoning effort and records final-call occupancy rather than cumulative cost', async () => {
    f.capabilities.mockResolvedValue({ slug: 'gpt-test', contextWindow: 400_000, reasoningEfforts: ['high'] })
    f.stream.mockImplementationOnce(async (input, _signal, delta) => {
      expect(input.reasoning).toEqual({ effort: 'high', summary: 'auto' })
      delta('fixture')
      return { usage: { input_tokens: 1000, output_tokens: 50, total_tokens: 1050, cached_tokens: 900, reasoning_tokens: 10 } }
    })
    const body = { ...request(), effort: 'high' }
    expect(await (await startGptTurn(body, new AbortController().signal)).text()).toContain('event: done')
    expect(f.persist.mock.calls[0][0].raw.context).toMatchObject({
      model_context_limit: 400_000, input_tokens_actual: 1000, output_tokens_actual: 50, omitted_history_rounds: 0,
    })
  })

  it('streams summaries with a server duration, separately from the saved answer', async () => {
    f.capabilities.mockResolvedValue({ reasoningEfforts: ['medium'] })
    f.stream.mockImplementationOnce(async (input, _signal, delta, thinking) => {
      expect(input.reasoning).toEqual({ summary: 'auto' })
      thinking('检查')
      thinking('条件')
      delta('答案')
      return { usage: null }
    })
    const events = await (await startGptTurn(request(), new AbortController().signal)).text()
    expect(events.match(/event: thinking/g)).toHaveLength(3)
    expect(events.indexOf('durationMs')).toBeLessThan(events.indexOf('event: delta'))
    const saved = f.persist.mock.calls[0][0]
    expect(saved.assistantText).toBe('答案')
    expect(JSON.parse(saved.raw).process).toMatchObject([
      { type: 'thinking', text: '检查条件', durationMs: expect.any(Number) }, { type: 'text', text: '答案' },
    ])
  })

  it('sends native audio only for this turn, not in history, recall, or saved JSON', async () => {
    const id = 'a'.repeat(32)
    const body = { ...request(), model: 'gpt-6.3-astra', request_id: `voice-${id}`, text: '【原声消息】' }
    f.voice.mockResolvedValue(new Response('demo', { headers: { 'Content-Type': 'audio/wav', 'X-Ombre-Attachment-Kind': 'voice' } }))
    expect(await (await startGptTurn(body, new AbortController().signal)).text()).toContain('event: done')
    expect(f.voice).toHaveBeenCalledWith(id, body.session_id)
    expect(f.recall).not.toHaveBeenCalled()
    expect(f.stream.mock.calls[0][0].input.at(-1).content[1]).toEqual({ type: 'input_audio', audio_url: 'data:audio/wav;base64,ZGVtbw==' })
    expect(JSON.stringify(f.persist.mock.calls)).not.toContain('data:audio')
    expect(JSON.stringify(f.control.mock.calls)).not.toContain('data:audio')
    f.history.mockResolvedValue({ ok: true, turns: [{ round_id: 1, source: 'gpt_subscription', user_text: body.text,
      request_id: body.request_id, assistant_text: '回答', attachments: [] }] })
    const followup = { ...body, request_id: 'after-voice', text: '再见', expected_last_round_id: 1 }
    expect(await (await startGptTurn(followup, new AbortController().signal)).text()).toContain('event: done')
    expect(JSON.stringify(f.stream.mock.calls[1][0])).not.toContain('input_audio')
    expect(f.voice).toHaveBeenCalledTimes(1)
  })

  it('sends one inline image, binds only the current attachment, and reloads it from history', async () => {
    const id = 'a'.repeat(32)
    const body = { ...request(), text: '', attachment_ids: [id] }
    const attachment = { id, kind: 'image', mime_type: 'image/png', base64: 'aW1hZ2U=' }
    f.attachments.mockResolvedValue([attachment])
    expect(requestFingerprint(body)).not.toBe(requestFingerprint({ ...body, attachment_ids: ['b'.repeat(32)] }))
    expect(await (await startGptTurn(body, new AbortController().signal)).text()).toContain('event: done')
    expect(f.attachments).toHaveBeenCalledWith([id], body.session_id, undefined)
    expect(f.recall).not.toHaveBeenCalled()
    expect(f.stream.mock.calls[0][0].input.at(-1).content[1]).toEqual({
      type: 'input_image', image_url: 'data:image/png;base64,aW1hZ2U=', detail: 'auto',
    })
    expect(f.persist.mock.calls[0][0]).toMatchObject({ userText: '', attachmentIds: [id] })
    f.history.mockResolvedValue({ ok: true, turns: [{
      round_id: 1, source: 'gpt_subscription', user_text: '', assistant_text: '回答', attachments: [attachment],
    }] })
    const followup = { ...body, request_id: body.request_id + '-next', text: '再看一次', attachment_ids: [], expected_last_round_id: 1 }
    expect(await (await startGptTurn(followup, new AbortController().signal)).text()).toContain('event: done')
    const messages = f.stream.mock.calls[1][0].input
    expect(messages.find((message: { content: unknown }) => Array.isArray(message.content))?.content[1].type).toBe('input_image')
    expect(messages.at(-1).content).toContain('再看一次')
    expect(f.persist.mock.calls[1][0].attachmentIds).toEqual([])
  })

  it('preserves the complete four-image prefix when a new photo is sent and binds only the new photo', async () => {
    const ids = ['d', 'a', 'c', 'b'].map(c => c.repeat(32))
    const makeImage = (id: string) => ({ id, kind: 'image', mime_type: 'image/png', base64: Buffer.from(id).toString('base64') })
    f.attachments.mockImplementation(async (values: string[]) => values.map(makeImage))
    const body = { ...request(), model: 'gpt-6.3-astra', text: '', attachment_ids: ids }
    const send = async (b: typeof body) => (await startGptTurn(b, new AbortController().signal)).text()
    expect(await send(body)).toContain('event: done')
    const saved = f.persist.mock.calls[0][0]
    expect(saved.raw.gpt_attachment_ids).toEqual(ids)
    expect(JSON.stringify(saved.raw)).not.toContain('base64')
    const first = f.stream.mock.calls[0][0].input
    expect(first.at(-1).content.slice(1).map((p: { image_url: string }) => p.image_url))
      .toEqual(ids.map(id => 'data:image/png;base64,' + makeImage(id).base64))
    f.history.mockResolvedValue({ ok: true, turns: [{
      round_id: 1, source: 'gpt_subscription', user_text: '', assistant_text: '回答',
      raw_json: JSON.stringify(saved.raw), attachments: ids.map(makeImage),
    }] })
    const next = { ...body, request_id: body.request_id + '-2', expected_last_round_id: 1, attachment_ids: ['e'.repeat(32)] }
    expect(await send(next)).toContain('event: done')
    const second = f.stream.mock.calls[1][0].input
    expect(second.slice(0, first.length)).toEqual(first)
    expect(second.at(-1).content).toHaveLength(2)
    expect(f.persist.mock.calls[1][0].attachmentIds).toEqual(next.attachment_ids)
  })

  it('only reloads uncleared GPT images in the active rolling history', async () => {
    const image = (id: string) => ({ id: id.repeat(32), kind: 'image', mime_type: 'image/png', base64: 'AAAA' })
    const turns = ['a', 'b', 'c', 'd'].map((id, i) => ({
      round_id: i + 1, source: i === 1 ? 'cc' : 'gpt_subscription', user_text: 'text', assistant_text: '',
      attachments: [{ ...image(id), cleared: i === 2 }],
    }))
    session.rolling_context = { strategy: 'daily_rolling' }
    f.history.mockResolvedValue({ ok: true, turns })
    f.rolling.mockResolvedValue({ content: '', history: turns.slice(1), pinnedBucketIds: [] })
    f.attachments.mockResolvedValue([image('d')])
    const response = await startGptTurn({ ...request(), expected_last_round_id: 4 }, new AbortController().signal)
    expect(await response.text()).toContain('event: done')
    expect(f.attachments).toHaveBeenCalledTimes(1)
    expect(f.attachments.mock.calls[0][0]).toEqual([image('d').id])
  })

  it('rejects combined oversized history before admission without dropping old pictures', async () => {
    const ids = Array.from({ length: 24 }, (_, i) => i.toString(16).padStart(32, '0'))
    const base64 = Buffer.alloc(2 * 1024 * 1024).toString('base64')
    const image = (id: string) => ({ id, kind: 'image', mime_type: 'image/png', base64 })
    f.attachments.mockImplementation(async (values: string[]) => values.map(image))
    f.history.mockResolvedValue({ ok: true, turns: Array.from({ length: 5 }, (_, i) => ({
      round_id: i + 1, source: 'gpt_subscription', user_text: '', assistant_text: 'ok', attachments: ids.slice(i * 4, i * 4 + 4).map(image),
    })) })
    const response = await startGptTurn({ ...request(), expected_last_round_id: 5, attachment_ids: ids.slice(20) }, new AbortController().signal)
    expect((await response.json()).error.code).toBe('attachment_context_limit')
    expect(f.control).not.toHaveBeenCalled()
    expect(f.stream).not.toHaveBeenCalled()
  })

  it('does not admit a request or silently send text when the selected image cannot be read', async () => {
    f.attachments.mockRejectedValue(new Error('not found'))
    const response = await startGptTurn({ ...request(), attachment_ids: ['a'.repeat(32)] }, new AbortController().signal)
    expect((await response.json()).error.code).toBe('attachment_unavailable')
    expect(f.control.mock.calls.some(([value]) => value.action === 'claim')).toBe(false)
    expect(f.stream).not.toHaveBeenCalled()
    expect(f.persist).not.toHaveBeenCalled()
  })

  function mockRoom(permission = 'allow') {
    vi.stubEnv('HAVEN_GATEWAY_URL', 'http://localhost:18001')
    vi.stubEnv('OMBRE_GATEWAY_TOKEN', 'token')
    const fetch = vi.fn().mockResolvedValue(new Response('{}'))
    vi.stubGlobal('fetch', fetch)
    const server = { name: 'fixture', enabled: true, transport: 'http', url: 'https://example.test', permission }
    const execute = vi.fn().mockImplementation(async ({ input }) => ({
      text: JSON.stringify({ result: input.action === 'open' ? '房间已打开 [room_abc] 测试\n\n公开'
        : input.action === 'leave' ? '出门 [room_abc] 测试' : '进门 [room_abc] 测试\n便条：secret' }),
    }))
    f.mcpConfig.mockResolvedValue({ version: 1, servers: [server] })
    f.mcpRuntime.mockResolvedValue({
      tools: [{ name: 'mcp__fixture__room', remoteName: 'room', serverName: server.name, roomAllowed: permission === 'allow',
        input_schema: { type: 'object' } }],
      configuredServer: () => server, callTool: execute, close: vi.fn().mockResolvedValue(undefined), warnings: [],
    })
    const step = (action: string) => f.stream.mockImplementationOnce(async (input, _signal, delta, thinking) => {
      thinking('secret-thinking')
      if (action === 'leave') delta('secret-body')
      return { usage: null, continuation: [{ type: 'function_call', name: input.tools[0].tools[0].name,
        call_id: 'call_' + action, arguments: JSON.stringify({ action, room_id: 'room_abc', note: 'secret-note' }) }] }
    })
    return { fetch, execute, step }
  }

  it('seals GPT visits before saving, only reveals open and never replays private events', async () => {
    const { fetch, step, execute } = mockRoom()
    step('enter')
    step('write')
    step('leave')
    f.stream.mockImplementationOnce(async input => ({ usage: null, continuation: [{ type: 'function_call',
      name: input.tools[0].tools[0].name, call_id: 'open', arguments: '{"action":"open","room_id":"room_abc","note":"secret"}' }] }))
    const body = request()
    const events = await (await POST(http(body))).text()
    expect(events).toContain('event: room_enter')
    expect(events).toContain('event: room_leave')
    expect(events).not.toContain('secret')
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(fetch.mock.calls[0][1].body).toContain('secret-body')
    expect(fetch.mock.calls[0][1].body).toContain('secret-thinking')
    expect(fetch.mock.invocationCallOrder[0]).toBeLessThan(f.persist.mock.invocationCallOrder[0])
    const draft = f.persist.mock.calls[0][0]
    expect(JSON.stringify(draft)).not.toContain('secret')
    expect(draft.assistantText).toBe('回答')
    const raw = JSON.parse(draft.raw)
    expect(raw.process[0]).toMatchObject({ type: 'room', roomId: 'room_abc', sealed: true })
    expect(raw.tools).toHaveLength(1)
    expect(parseRoomReveal(raw.tools[0])).toMatchObject({ id: 'room_abc', body: '公开' })
    expect(await (await POST(http(body))).text()).not.toContain('secret')
    expect(execute).toHaveBeenCalledTimes(4)
  })

  it('closes on failure without exposing upstream errors or failed seal data', async () => {
    const { fetch, step } = mockRoom()
    fetch.mockResolvedValue(new Response('{}', { status: 500 }))
    step('enter')
    f.stream.mockImplementationOnce(async (_input, _signal, delta) => {
      delta('secret')
      throw new GptTransportError('upstream', 'secret')
    })
    const events = await (await POST(http(request()))).text()
    expect(events).not.toContain('secret')
    expect(events).toContain('event: room_leave')
    expect(JSON.parse(f.persist.mock.calls[0][0].raw).process[0]).toMatchObject({ type: 'room', sealed: false })
  })

  it('never sends private arguments through a permission card', async () => {
    const { execute, step } = mockRoom('ask')
    step('enter')
    const events = await (await POST(http(request()))).text()
    expect(events).not.toContain('event: permission')
    expect(events).not.toContain('secret-note')
    expect(execute).not.toHaveBeenCalled()
  })

  it('keeps only the door on GPT wake', async () => {
    const input = backgroundRequest()
    const { step, fetch } = mockRoom()
    f.schedule.mockResolvedValue({ ok: true, schedule: { wake_mcp_enabled: true } })
    step('enter')
    step('leave')
    await runGptBackgroundWake(input, '<agent_wake/>')
    expect(JSON.parse(fetch.mock.calls[0][1].body).turn_kind).toBe('agent_wake')
    expect(JSON.stringify(f.persist.mock.calls)).not.toContain('secret')
    expect(JSON.parse(f.persist.mock.calls[0][0].raw).process[0].type).toBe('room')
  })

  function mockTools(permission: 'allow' | 'ask' = 'allow', saveResults = true) {
    const servers = ['alpha', 'beta'].map(name => ({
      name, label: name, enabled: true, transport: 'http', url: `https://${name}.example.test/mcp`,
      permission, saveResults,
    }))
    const execute = vi.fn().mockResolvedValue({ text: 'fixture-37', isError: false })
    f.mcpConfig.mockResolvedValue({ version: 1, servers })
    f.mcpRuntime.mockResolvedValue({
      tools: servers.map(server => ({ name: `mcp__${server.name}__write`, remoteName: 'write',
        serverName: server.name, description: 'Write fixture', input_schema: { type: 'object' }, saveResults })),
      warnings: [], configuredServer: (name: string) => servers.find(server => server.name === name),
      callTool: execute, close: vi.fn().mockResolvedValue(undefined),
    })
    f.stream.mockImplementationOnce(async (input: GptModelInput) => {
      const group = input.tools?.find(group => group.description.endsWith('beta'))!
      return { usage: null, continuation: [
        { type: 'reasoning', id: 'rs_test', summary: [], encrypted_content: 'fixture' },
        { type: 'function_call', namespace: group.name, name: group.tools[0].name,
          call_id: 'call_test', arguments: '{"value":37}' },
      ] }
    })
    return { servers, execute }
  }

  it.each(['allow', 'ask', 'revoked'] as const)('gates keepalive MCP at execution time: %s', async policy => {
    const input = { ...backgroundRequest(), cause: 'cache_keepalive' as const }
    const { execute } = mockTools(policy === 'ask' ? 'ask' : 'allow')
    f.schedule.mockResolvedValueOnce({ ok: true, schedule: { wake_mcp_enabled: true } })
      .mockResolvedValue({ ok: true, schedule: { wake_mcp_enabled: policy !== 'revoked' } })
    f.stream.mockImplementationOnce(async (body, _signal, delta) => {
      expect(body.input.at(-1).output).toContain(policy === 'allow' ? 'fixture-37' : '未执行')
      delta('[agent_wake_noop] ' + '短'.repeat(35))
      return { usage: null }
    })
    expect(await runGptBackgroundWake(input, '<agent_wake/>')).toMatchObject({ status: 'completed' })
    expect(execute).toHaveBeenCalledTimes(policy === 'allow' ? 1 : 0)
    expect(f.stream.mock.calls[0][0].input.at(-1).content).toContain('30 字')
    expect(f.persist.mock.calls[0][0].agentWakeUpdate).toMatchObject({
      cache_refresh_at: expect.any(String), wake_cause: 'cache_keepalive', agent_wake: { status: '短'.repeat(30) },
    })
  })

  it('sends an approved result to the same model turn and never repeats the write on replay', async () => {
    const { execute } = mockTools('ask')
    f.stream.mockImplementationOnce(async (input, _signal, delta) => {
      expect(input.step).toBe(1)
      expect(input.input.at(-3)).toMatchObject({ type: 'reasoning', encrypted_content: 'fixture' })
      expect(input.input.at(-1)).toEqual({ type: 'function_call_output', call_id: 'call_test', output: 'fixture-37' })
      delta('confirmed fixture-37')
      return { usage: null }
    })
    const body = request()
    const response = await POST(http(body))
    await vi.waitFor(() => expect(workbenchState(body.session_id).pending).toHaveLength(1))
    expect(execute).not.toHaveBeenCalled()
    const approval = workbenchState(body.session_id).pending[0]
    expect(approval.toolName).toBe('mcp__beta__write')
    expect(answerPermission(body.session_id, approval.id, { behavior: 'allow' })).toBe(true)
    const events = await response.text()
    expect(events).toContain('confirmed fixture-37')
    expect(events).toContain('event: tool_result')
    expect((await POST(http(body))).ok).toBe(true)
    expect(execute).toHaveBeenCalledExactlyOnceWith({ name: 'mcp__beta__write', input: { value: 37 } }, expect.any(AbortSignal))
    expect(f.stream).toHaveBeenCalledTimes(2)
  })

  it.each([false, true])('restores tool results on reload and in the next request (long reply: %s)', async longReply => {
    const { execute } = mockTools('allow', false)
    if (longReply) f.stream.mockImplementationOnce(async (_input, _signal, delta) => {
      delta('a'.repeat(205_000))
      return { usage: null }
    })
    const body = request()
    expect((await (await POST(http(body))).text()).includes('"outcome":"completed"')).toBe(true)
    const draft = f.persist.mock.calls[0][0]
    const saved = {
      id: 7, round_id: 1, request_id: body.request_id, persona_id: body.persona_id,
      session_id: body.session_id, model: body.model, source: 'gpt_subscription', client: draft.client,
      user_text: body.text, assistant_text: draft.assistantText, created_at: '2026-11-24T00:00:00Z',
      raw_json: draft.raw,
    }
    expect(saved.raw_json.length).toBeLessThanOrEqual(200_000)
    const tool = { id: 'call_test', name: 'mcp__beta__write', input: { value: 37 }, status: 'completed', result: 'fixture-37' }
    expect(turnsToMessages([saved]).at(-1)?.process?.[0]).toMatchObject({ type: 'tool', tool })

    f.history.mockResolvedValue({ ok: true, turns: [saved] })
    expect(await (await POST(http({ ...body, request_id: `${body.request_id}-next`,
      expected_last_round_id: 1, text: '刚才工具返回了什么？' }))).text()).toContain('event: done')
    const nextInput = f.stream.mock.calls.at(-1)?.[0] as GptModelInput
    expect(nextInput.input).toContainEqual({ role: 'assistant', content: expect.stringContaining(JSON.stringify([tool])) })

    f.lookup.mockResolvedValueOnce({ ok: true, found: true, turn: saved })
    expect(await (await POST(http(body))).text()).toContain('"result":"fixture-37"')
    expect(execute).toHaveBeenCalledTimes(1)
  })

  it.each(['gpt-test', 'gpt-6.2-sol'])('keeps the current image and prefix across a %s tool request', async model => {
    const { execute } = mockTools()
    const imageId = 'a'.repeat(32)
    f.attachments.mockResolvedValue([{ id: imageId, kind: 'image', mime_type: 'image/png', base64: 'aW1hZ2U=' }])
    f.stream.mockImplementationOnce(async (input, _signal, delta) => {
      expect(input.input.filter((item: { content?: unknown }) => Array.isArray(item.content))).toHaveLength(1)
      expect(input.input.at(-1)).toMatchObject({ type: 'function_call_output', call_id: 'call_test' })
      delta('finished')
      return { usage: null }
    })
    const response = await POST(http({ ...request(), model, attachment_ids: [imageId] }))
    expect(await response.text()).toContain('finished')
    const [first, next] = f.stream.mock.calls.map(([input]) => input as GptModelInput)
    expect(next.input.slice(0, first.input.length)).toEqual(first.input)
    expect(next.instructions).toBe(first.instructions)
    if (model === 'gpt-6.2-sol') {
      expect(first.input[0]).toMatchObject({ role: 'developer', content: expect.stringContaining('人设') })
      expect(first.instructions).not.toContain('人设')
      expect(JSON.stringify(next.input).match(/人设/g)).toHaveLength(1)
    } else {
      expect(first.instructions).toContain('人设')
    }
    expect(execute).toHaveBeenCalledOnce()
    expect(f.persist.mock.calls[0][0].attachmentIds).toEqual([imageId])
  })

  it.each(['stop', 'deny', 'disable'] as const)('a pending MCP write does not run after %s', async action => {
    const { execute, servers } = mockTools('ask')
    const body = request()
    const response = await POST(http(body))
    await vi.waitFor(() => expect(workbenchState(body.session_id).pending).toHaveLength(1))
    const approval = workbenchState(body.session_id).pending[0]
    if (action === 'stop') stopGptTurn(body.session_id, body.request_id)
    else if (action === 'deny') answerPermission(body.session_id, approval.id, { behavior: 'deny', message: '拒绝执行' })
    else {
      f.mcpConfig.mockResolvedValue({ version: 1, servers: servers.map(server => ({ ...server, enabled: false })) })
      answerPermission(body.session_id, approval.id, { behavior: 'allow' })
    }
    expect(await response.text()).toContain('"status":"denied"')
    expect(execute).not.toHaveBeenCalled()
    expect(workbenchState(body.session_id).pending).toHaveLength(0)
    if (action === 'stop') expect(f.stream).toHaveBeenCalledOnce()
    else expect(f.stream.mock.calls[1][0].input.at(-1)).toMatchObject({ type: 'function_call_output', call_id: 'call_test' })
  })

  it('caps tool execution and the UTF-8 result sent to the model', async () => {
    const { execute } = mockTools()
    execute.mockResolvedValue({ text: '很长'.repeat(5000), isError: false })
    f.stream.mockReset()
      .mockImplementationOnce(async (input: GptModelInput) => {
        const group = input.tools?.[0]!
        return { usage: null, continuation: Array.from({ length: 9 }, (_, index) => ({
          type: 'function_call', namespace: group.name, name: group.tools[0].name,
          call_id: `test-${index}`, arguments: JSON.stringify({ index }),
        })) }
      })
      .mockImplementationOnce(async input => {
        const results = input.input.filter((item: { type?: string }) => item.type === 'function_call_output')
        expect(results).toHaveLength(9)
        expect(results.slice(0, 8).every((item: { output: string }) => Buffer.byteLength(item.output) <= 8192)).toBe(true)
        expect(results[8].output).toContain('已达上限')
        return { usage: null }
      })
    expect(await (await POST(http(request()))).text()).toContain('"outcome":"completed"')
    expect(execute).toHaveBeenCalledTimes(8)
  })

  it('stops an in-flight MCP call without claiming it was undone or running it again', async () => {
    const { execute } = mockTools()
    execute.mockImplementation(async (_call, signal: AbortSignal) => {
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
      return { text: 'cancelled', isError: true }
    })
    const body = request()
    const response = await POST(http(body))
    await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce())
    stopGptTurn(body.session_id, body.request_id)
    expect(await response.text()).toContain('工具执行状态可能需要核对')
    expect(await (await POST(http(body))).text()).toContain('"outcome":"cancelled"')
    expect(execute).toHaveBeenCalledOnce()
    expect(f.stream).toHaveBeenCalledOnce()
  })

  it('saves body-free assembled evidence before generation and refuses generation after audit failure', async () => {
    const body = request()
    const actions: string[] = []
    f.control.mockImplementation(async value => {
      actions.push(value.action)
      if (value.action === 'prepare') {
        expect(value.snapshot.body_hash).toMatch(/^[a-f0-9]{64}$/)
        expect(JSON.stringify(value.snapshot)).not.toContain('人设')
        return { ok: false, code: 'audit_persistence_failed' }
      }
      return { ok: true }
    })
    const response = await startGptTurn(body, new AbortController().signal)
    const events = await response.text()
    expect(actions).toContain('prepare')
    expect(events).toContain('audit_persistence_failed')
    expect(f.stream).not.toHaveBeenCalled()
    expect(f.persist).not.toHaveBeenCalled()
  })

  it('persists the evidence before allowing streamGpt to run', async () => {
    let prepared = false
    f.control.mockImplementation(async value => { if (value.action === 'prepare') prepared = true; return { ok: true } })
    f.stream.mockImplementation(async () => { expect(prepared).toBe(true); return { usage: null } })
    const response = await startGptTurn(request(), new AbortController().signal)
    await response.text()
    expect(f.stream).toHaveBeenCalledOnce()
  })

  function durableAdmission() {
    const admitted = new Set<string>()
    f.control.mockImplementation(async (body: { action: string; request_id: string }) => {
      if (body.action !== 'claim') return { ok: true }
      if (admitted.has(body.request_id)) return { ok: false, code: 'request_already_admitted' }
      admitted.add(body.request_id)
      return { ok: true }
    })
  }
  it.each(['configuration', 'rolling context'])('retries the original request after failed %s preparation without consuming admission', async failure => {
    durableAdmission()
    if (failure === 'configuration') f.patch.mockResolvedValueOnce({ ok: false })
    else {
      session.rolling_context = { strategy: 'daily_rolling' }
      f.rolling.mockRejectedValueOnce(new Error('temporary context failure'))
    }
    const body = request()
    const failed = await POST(http(body))
    expect(failed.status).toBe(502)
    expect(f.stream).not.toHaveBeenCalled()
    expect(f.control).not.toHaveBeenCalled()
    const retry = await POST(http(body))
    expect(await retry.text()).toContain('event: done')
    expect(f.stream).toHaveBeenCalledTimes(1)
    expect(f.persist).toHaveBeenCalledTimes(1)
  })
  it('recovers the real browser hook from a configuration failure and unlocks subsequent sends', async () => {
    durableAdmission()
    f.patch.mockResolvedValueOnce({ ok: false })
    const cache = new Map<string, string>()
    vi.stubGlobal('window', { sessionStorage: {
      getItem: (key: string) => cache.get(key) ?? null,
      setItem: (key: string, value: string) => cache.set(key, value),
      removeItem: (key: string) => cache.delete(key),
    } })
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => POST(http(JSON.parse(String(init.body))))))
    const body = request()
    const messagesRef = { current: [] as CcMessage[] }
    const options: Parameters<typeof useGptChat>[0] = {
      sessionId: body.session_id, personaId: body.persona_id, model: body.model!, mode: 'chat', enabled: true, ready: true,
      messagesRef, currentSessionRef: { current: body.session_id }, abortRef: { current: null }, lastRoundIdRef: { current: 0 },
      setMessages: apply => { messagesRef.current = typeof apply === 'function' ? apply(messagesRef.current) : apply },
      setSending: () => {}, setError: () => {}, setDraft: () => {}, requestContext: () => ({}), accepted: vi.fn(), saved: vi.fn(),
    }
    let chat!: ReturnType<typeof useGptChat>
    function Mount() { chat = useGptChat(options); return null }
    renderToStaticMarkup(createElement(Mount))
    await chat.send('first', [])
    const original = messagesRef.current[1].gptRetryRequest!
    expect(original).toBeDefined()
    expect(cache.size).toBe(1)
    expect(f.stream).not.toHaveBeenCalled()
    await chat.send(original.text, [], original)
    expect(messagesRef.current).toHaveLength(2)
    expect(messagesRef.current[1].deliveryState).toBe('saved')
    expect(cache.size).toBe(0)
    expect(f.stream).toHaveBeenCalledTimes(1)
    f.history.mockResolvedValue({ ok: true, turns: [{ round_id: 1, user_text: 'first', assistant_text: '回答' }] })
    await chat.send('next', [])
    expect(f.stream).toHaveBeenCalledTimes(2)
    expect(f.persist).toHaveBeenCalledTimes(2)
  })
  it('persists source/model/fingerprint/revision and returns stable IDs only after strict commit', async () => {
    const body = request()
    const response = await POST(http(body))
    const text = await response.text()
    expect(response.status).toBe(200)
    expect(text).toContain('"assistant_message_id":"a7"')
    expect(text).toContain('"outcome":"completed"')
    expect(f.persist).toHaveBeenCalledWith(expect.objectContaining({ source: 'gpt_subscription', model: 'gpt-test',
      requestId: body.request_id, expectedLastRoundId: 0, recalledBucketIds: ['memory'],
      raw: expect.objectContaining({ usage: null, rolling_context_revision: 2, gpt_request_fingerprint: requestFingerprint(body) }) }))
    expect(f.stream.mock.calls[0][0].instructions).not.toContain('记忆')
    expect(f.stream.mock.calls[0][0].input.at(-2).content).toContain('记忆')
    expect(f.stream.mock.calls[0][0].input.at(-1).content).toContain('北京时间')
    expect(f.persist.mock.calls[0][0].raw.gpt_runtime_context).toContain('北京时间')
    expect(f.stream.mock.calls[0][0].input.at(-1).content).toBe(`${body.text}\n\n${f.persist.mock.calls[0][0].raw.gpt_runtime_context}`)
  })
  it('rejects stale history before calling the model', async () => {
    f.history.mockResolvedValue({ ok: true, turns: [{ round_id: 1 }] })
    const response = await POST(http(request()))
    expect(response.status).toBe(409)
    expect((await response.json()).error.code).toBe('conversation_conflict')
    expect(f.stream).not.toHaveBeenCalled()
  })
  it('replays saved turns without a GPT call and rejects reused IDs across engines', async () => {
    const body = request()
    f.lookup.mockResolvedValue({ ok: true, found: true, turn: { id: 3, session_id: body.session_id, persona_id: 'ombre',
      round_id: 1, source: 'gpt_subscription', model: 'gpt-test', assistant_text: '已保存', user_message_id: 'u3', assistant_message_id: 'a3',
      raw_json: JSON.stringify({ gpt_request_fingerprint: requestFingerprint(body), outcome: 'completed', usage: null }) } })
    expect(await (await POST(http(body))).text()).toContain('"idempotent_replay":true')
    expect(f.stream).not.toHaveBeenCalled()
    const other = request()
    const response = await POST(http(other))
    expect(response.status).toBe(409)
    expect((await response.json()).error.code).toBe('request_id_reused')
  })
  it('deduplicates an in-flight request and rejects another request in the same window', async () => {
    let resolve!: () => void
    f.stream.mockImplementation(async (_input, _signal, delta) => { delta('一'); await new Promise<void>(r => { resolve = r }); return { usage: null } })
    const body = request()
    const first = await POST(http(body))
    const duplicate = await POST(http(body))
    const conflict = await POST(http({ ...body, request_id: `${body.request_id}-other` }))
    expect(conflict.status).toBe(409)
    await vi.waitFor(() => expect(resolve).toBeTypeOf('function'))
    resolve()
    await Promise.all([first.text(), duplicate.text()])
    expect(f.stream).toHaveBeenCalledTimes(1)
    expect(f.persist).toHaveBeenCalledTimes(1)
  })
  it('disconnect detaches only; reconnect replays events and then saved IDs', async () => {
    let resolve!: () => void
    let transportSignal!: AbortSignal
    f.stream.mockImplementation(async (_input, signal, delta) => {
      transportSignal = signal; delta('一'); await new Promise<void>(r => { resolve = r }); delta('二'); return { usage: null }
    })
    const body = request()
    const browser = new AbortController()
    const first = await startGptTurn(body, browser.signal)
    await vi.waitFor(() => expect(resolve).toBeTypeOf('function'))
    browser.abort(); await first.body!.cancel()
    expect(transportSignal.aborted).toBe(false)
    const attached = await getGptTurn(body.session_id, body.request_id, new AbortController().signal, 2)
    resolve()
    const text = await attached.text()
    expect(text).not.toContain('event: start')
    expect(text).toContain('二')
    expect(text).toContain('"assistant_message_id":"a7"')
  })
  it('stops generation, saves partial text, and does not present it as completed', async () => {
    f.stream.mockImplementation(async (_input, signal: AbortSignal, delta) => {
      delta('部分'); await new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }))
    })
    const body = request()
    const response = await POST(http(body))
    await vi.waitFor(() => expect(f.stream).toHaveBeenCalledOnce())
    expect((await DELETE(http({ session_id: body.session_id, request_id: body.request_id }, 'DELETE'))).status).toBe(200)
    const text = await response.text()
    expect(text).toContain('"outcome":"cancelled"')
    expect(text).toContain('"interrupted":true')
    expect(f.persist.mock.calls[0][0].assistantText).toBe('部分')
    expect(f.persist.mock.calls[0][0].signal).toBeUndefined()
  })
  it('persists actionable quota failure after partial output with null usage', async () => {
    f.stream.mockImplementation(async (_input, _signal, delta) => {
      delta('部分'); throw new GptTransportError('subscription_sharing_usage_limit_exceeded', '查看额度', false, 'usage_settings')
    })
    const text = await (await POST(http(request()))).text()
    expect(text).toContain('"partial_saved":true')
    expect(text).toContain('"action":"usage_settings"')
    expect(text).toContain('"outcome":"failed"')
    expect(f.persist.mock.calls[0][0].raw.usage).toBeNull()
    expect(f.persist.mock.calls[0][0].raw.recall.additional_context).toBe('记忆')
  })
  it('persistence failure never emits done; same-request retry saves draft without regenerating', async () => {
    f.persist.mockResolvedValueOnce({ ok: false, stored: false, code: 'persistence_failed', error: '保存失败', httpStatus: 502, details: {} })
    const body = request()
    const text = await (await POST(http(body))).text()
    expect(text).toContain('"generated_not_saved":true')
    expect(text).not.toContain('event: done')
    const originalRuntime = f.persist.mock.calls[0][0].raw.gpt_runtime_context
    const blocked = await POST(http({ ...body, request_id: `${body.request_id}-next` }))
    expect(blocked.status).toBe(409)
    expect((await blocked.json()).error.code).toBe('persistence_pending')
    const retry = await (await POST(http(body))).text()
    expect(retry).toContain('event: done')
    expect(f.stream).toHaveBeenCalledTimes(1)
    expect(f.persist).toHaveBeenCalledTimes(2)
    expect(f.persist.mock.calls[1][0].raw.gpt_runtime_context).toBe(originalRuntime)
  })
  it('rolling context uses revision-selected history, exclusions, and defers doors until room permission is known', async () => {
    session.rolling_context = { strategy: 'daily_rolling' }
    await (await POST(http(request()))).text()
    expect(f.rolling.mock.calls[0][3]).toEqual({ includeRooms: false, loadedTurns: [] })
    expect(f.recall.mock.calls[0][1].excludeIds).toEqual(['excluded', 'pinned'])
    expect(f.stream.mock.calls[0][0].instructions).toContain('钉选与回顾')
  })
  it('drain deadline cancels only generation and waits for the partial reply to save', async () => {
    vi.useFakeTimers(); vi.stubEnv('DRAIN_TIMEOUT_MS', '1')
    f.stream.mockImplementation(async (_input, signal: AbortSignal, delta) => {
      delta('排空前文字'); await new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('drain')), { once: true }))
    })
    const response = await POST(http(request()))
    const text = response.text()
    configureServerDrain({ exit: vi.fn() }); startDrain('SIGTERM')
    await vi.advanceTimersByTimeAsync(1000)
    expect(await text).toContain('"outcome":"cancelled"')
    expect(f.persist.mock.calls[0][0].assistantText).toBe('排空前文字')
    expect(f.persist.mock.calls[0][0].signal).toBeUndefined()
  })
  it('an ambiguous save is checked by request ID before retry and never regenerates', async () => {
    f.persist.mockResolvedValueOnce({ ok: false, stored: false, code: '', error: 'timeout', httpStatus: null, details: {} })
    const body = request()
    expect(await (await POST(http(body))).text()).toContain('"persistence_unknown":true')
    const draft = f.persist.mock.calls[0][0]
    f.lookup.mockResolvedValue({ ok: true, found: true, turn: { id: 7, round_id: 1, persona_id: 'ombre',
      source: 'gpt_subscription', session_id: body.session_id, model: 'gpt-test', assistant_text: draft.assistantText,
      raw_json: JSON.stringify(draft.raw) } })
    expect(await (await POST(http(body))).text()).toContain('"idempotent_replay":true')
    expect(f.stream).toHaveBeenCalledTimes(1)
    expect(f.persist).toHaveBeenCalledTimes(1)
  })
  it('rejects durable receipt conflict and deployment drain without a model call', async () => {
    f.control.mockResolvedValue({ ok: false, code: 'request_already_admitted' })
    const response = await POST(http(request()))
    expect(response.status).toBe(409)
    expect(f.stream).not.toHaveBeenCalled()
    configureServerDrain({ exit: vi.fn() }); startDrain('SIGTERM')
    const drain = await POST(http(request()))
    expect(drain.status).toBe(503)
  })
  it('resolves recovered requests from Haven and reports remote running without starting a model', async () => {
    f.lookup.mockResolvedValue({ ok: true, found: true, turn: { session_id: 'recovered', source: 'gpt_subscription', assistant_text: '已存' } })
    const response = await GET(new NextRequest('http://localhost/api/cc-chat-gpt?session_id=recovered&request_id=recovered-r'))
    expect((await response.json()).status).toBe('saved')
    f.lookup.mockResolvedValue({ ok: true, found: false })
    f.control.mockResolvedValue({ ok: true, found: true, status: 'running' })
    const running = await GET(new NextRequest('http://localhost/api/cc-chat-gpt?session_id=remote&request_id=remote-r'))
    expect((await running.json()).retry_after_ms).toBe(5000)
    expect(f.stream).not.toHaveBeenCalled()
    expect(stopGptTurn('unrelated-cc', 'r').ok).toBe(false)
  })
})

function backgroundRequest() {
  const body = request()
  session.local_engine_preference = 'gpt_subscription'
  session.mode = 'chat'
  f.begin.mockResolvedValue({ ok: true, status: 'started' })
  return { sessionId: body.session_id, wakeId: body.request_id, laneId: 'gpt_subscription',
    at: '2026-11-19T10:00:00Z', cause: 'random_wake_first' as const, scheduleVersion: 2, leaseOwner: 'worker' }
}

describe('GPT background wake', () => {
  it.each([true, false])('keeps the foreground prefix without opening ordinary tools (wake tool enabled=%s)', async enabled => {
    const input = backgroundRequest()
    const image = { id: 'a'.repeat(32), kind: 'image', mime_type: 'image/jpeg', base64: 'AAAA' }
    const callTool = vi.fn()
    session.gpt_subscription_overrides = { model: 'gpt-6.3-astra', effort: 'medium' }
    f.capabilities.mockResolvedValue({ reasoningEfforts: ['medium'] })
    f.schedule.mockResolvedValue({ ok: true, schedule: { agent_wake_enabled: enabled } })
    f.mcpConfig.mockResolvedValue({ version: 1, servers: [] })
    f.mcpRuntime.mockResolvedValue({
      configDigest: mcpConfigDigest({ version: 1, servers: [], builtIns: {} }), warnings: [], close: vi.fn(), callTool,
      tools: [{ name: 'mcp__fixture__write', remoteName: 'write', serverName: 'fixture',
        description: 'synthetic', input_schema: { type: 'object' } }],
    })
    f.attachments.mockResolvedValue([image])
    const chat = { ...request(), session_id: input.sessionId, model: 'gpt-6.3-astra', attachment_ids: [image.id] }
    expect(await (await startGptTurn(chat, new AbortController().signal)).text()).toContain('event: done')
    const first = f.stream.mock.calls[0][0]
    const saved = f.persist.mock.calls[0][0]
    f.history.mockResolvedValue({ ok: true, turns: [{ round_id: 1, source: 'gpt_subscription',
      user_text: chat.text, assistant_text: '回答', attachments: [image], raw_json: JSON.stringify(saved.raw) }] })
    f.stream.mockImplementationOnce(async () => ({ usage: null, continuation: [{
      type: 'function_call', call_id: 'forbidden', namespace: first.tools[0].name,
      name: first.tools[0].tools[0].name, arguments: '{}',
    }] }))
    await expect(runGptBackgroundWake(input, '<agent_wake/>')).resolves.toMatchObject({ status: 'completed' })
    const wake = f.stream.mock.calls[1][0]
    expect(wake.input.slice(0, first.input.length)).toEqual(first.input)
    expect(wake.input.at(-1)).toMatchObject({ role: 'developer', content: expect.stringContaining('后台仅允许') })
    expect(first.reasoning).toEqual({ effort: 'medium', summary: 'auto' })
    expect(wake.reasoning).toEqual({ effort: 'medium' })
    for (const key of ['model', 'instructions', 'tools', 'include']) expect(wake[key]).toEqual(first[key])
    expect(f.stream.mock.calls[2][0].input.at(-1).output).toContain('未执行')
    expect(f.mcpRuntime).toHaveBeenCalledOnce()
    expect(callTool).not.toHaveBeenCalled()
    expect(f.recall).toHaveBeenCalledOnce()
    expect(f.persist.mock.calls[1][0].attachmentIds || []).toEqual([])
    f.mcpConfig.mockResolvedValue({ version: 1, servers: [], builtIns: { send_image: false } })
    await runGptBackgroundWake({ ...input, wakeId: input.wakeId + '-changed' }, '<agent_wake/>')
    expect(f.stream.mock.calls[3][0].tools || []).toHaveLength(enabled ? 1 : 0)
  })

  it('fails before wake admission when a history attachment is unavailable', async () => {
    const input = backgroundRequest()
    f.history.mockResolvedValue({ ok: true, turns: [{ round_id: 1, source: 'gpt_subscription',
      attachments: [{ id: 'a'.repeat(32), kind: 'image' }] }] })
    f.attachments.mockRejectedValue(new Error('gone'))
    await expect(runGptBackgroundWake(input, '<agent_wake/>')).resolves.toMatchObject({ status: 'failed' })
    expect(f.begin).not.toHaveBeenCalled()
    expect(f.stream).not.toHaveBeenCalled()
  })

  it.each(['quiet', 'noop'])('persists %s wake metadata without a user message', async delivery => {
    const input = backgroundRequest()
    f.stream.mockImplementation(async (body, _signal, delta) => {
      expect(body.model).toBe('gpt-stored')
      expect(body.input.at(-1).role).toBe('developer')
      delta(delivery === 'quiet' ? '[agent_wake_quiet] hello' : '[agent_wake_noop]')
      return { usage: null }
    })
    await expect(runGptBackgroundWake(input, '<agent_wake/>')).resolves.toMatchObject({ status: 'completed' })
    expect(f.control).toHaveBeenCalledWith(expect.objectContaining({ action: 'claim', wake: true }))
    expect(f.persist).toHaveBeenCalledOnce()
    expect(f.persist).toHaveBeenCalledWith(expect.objectContaining({
      turnKind: 'agent_wake', userText: '', assistantText: delivery === 'quiet' ? 'hello' : '',
      agentWakeUpdate: expect.objectContaining({ agent_wake: expect.objectContaining({
        wake_id: input.wakeId, ...(delivery === 'quiet' ? { delivery: 'quiet' } : {}),
      }) }),
    }))
    expect(f.persist.mock.calls[0][0].raw.gpt_noop_history).toBe(delivery === 'noop' ? true : undefined)
    if (delivery === 'noop') expect(f.persist.mock.calls[0][0].agentWakeUpdate.agent_wake).not.toHaveProperty('delivery')
    expect(f.patch).not.toHaveBeenCalled()
  })

  it.each([['reconnect', 'authentication'], ['usage_settings', 'pro_limit']])(
    'classifies %s without saving a fake reply', async (action, failureKind) => {
      f.stream.mockRejectedValue(new GptTransportError('upstream', 'failed', false, action))
      await expect(runGptBackgroundWake(backgroundRequest(), '<agent_wake/>')).resolves
        .toMatchObject({ status: 'failed', failureKind })
      expect(f.persist).not.toHaveBeenCalled()
    },
  )

  it('defers when another instance owns the foreground request', async () => {
    f.control.mockResolvedValueOnce({ ok: false, code: 'conversation_busy' })
    await expect(runGptBackgroundWake(backgroundRequest(), '<agent_wake/>')).resolves
      .toMatchObject({ status: 'deferred' })
    expect(f.stream).not.toHaveBeenCalled()
  })

  it('stops background generation without saving partial text', async () => {
    const input = backgroundRequest()
    f.stream.mockImplementation((_body, signal: AbortSignal, delta) => {
      delta('partial')
      return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
    })
    const pending = runGptBackgroundWake(input, '<agent_wake/>')
    await vi.waitFor(() => expect(f.stream).toHaveBeenCalledOnce())
    stopGptBackgroundWake(input.sessionId)
    await expect(pending).resolves.toMatchObject({ status: 'superseded', reason: 'cancelled' })
    expect(f.persist).not.toHaveBeenCalled()
  })
})


describe('GPT wake parity', () => {
  it('saves a foreground alarm and short silence timer with the user turn', async () => {
    const body = request()
    f.schedule.mockResolvedValue({ ok: true, schedule: {
      agent_wake_enabled: true, conversation_silence_enabled: true, agent_wake_min_minutes: 10,
    } })
    f.stream.mockImplementationOnce(async input => {
      const group = input.tools.find((item: { description: string }) => item.description.includes('ombre_agent_wake'))
      return { usage: null, continuation: [{
        type: 'function_call', namespace: group.name, name: group.tools[0].name,
        call_id: 'wake-plan', arguments: JSON.stringify({ action: 'schedule', after_minutes: 12, reason: 'fixture' }),
      }] }
    })
    const response = await startGptTurn(body, new AbortController().signal)
    expect(await response.text()).toContain('event: done')
    expect(f.persist).toHaveBeenCalledWith(expect.objectContaining({
      laneId: 'gpt_subscription',
      agentWakeUpdate: expect.objectContaining({ sample_silence: true, arm_long_silence: true, wake_ops: [
        expect.objectContaining({ action: 'schedule', reason: 'fixture' }),
      ] }),
    }))
  })

  it.each(['agent_schedule', 'conversation_silence', 'agent_followup', 'agent_heartbeat', 'cache_keepalive'] as const)(
    'executes a classic %s and exposes only the existing wake tool in the background', async cause => {
      const input = { ...backgroundRequest(), cause }
      f.schedule.mockResolvedValue({ ok: true, schedule: { agent_wake_enabled: true } })
      f.stream.mockImplementationOnce(async request => {
        expect(request.tools).toHaveLength(1)
        const group = request.tools[0]
        expect(group.description).toContain('ombre_agent_wake')
        return { usage: null, continuation: [{
          type: 'function_call', namespace: group.name, name: group.tools[0].name,
          call_id: 'wake-next', arguments: JSON.stringify({ action: 'followup', after_minutes: 5 }),
        }] }
      })
      await expect(runGptBackgroundWake(input, '<agent_wake/>')).resolves.toMatchObject({ status: 'completed' })
      expect(f.mcpRuntime).not.toHaveBeenCalled()
      expect(f.persist).toHaveBeenCalledWith(expect.objectContaining({
        turnKind: 'agent_wake',
        agentWakeUpdate: expect.objectContaining({ wake_cause: cause, wake_ops: [
          expect.objectContaining({ action: 'followup' }),
        ] }),
      }))
    },
  )
})
