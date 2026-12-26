import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseGptRequest } from '@/app/lib/gptSubscription/contract'
import { actualUsage, checkGptInputSize, GptTransportError, streamGpt } from '@/app/lib/gptSubscription/transport'
import { buildGptContext } from '@/app/lib/gptSubscription/context'
import type { HavenConversationSession, HavenTurn } from '@/app/lib/havenTurns'
import type { HavenPersona } from '@/app/lib/havenPersonas'

const request = { session_id: 's', persona_id: 'ombre', request_id: 'r', text: '你好', expected_last_round_id: 0 }
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs() })

describe('GPT public contract', () => {
  it('allows four maximum-size images without raising the text budget', () => {
    const url = 'data:image/jpeg;base64,' + Buffer.alloc(2 * 1024 * 1024).toString('base64')
    const image = { type: 'input_image', image_url: url, detail: 'auto' } as const
    const check = (text: string) => checkGptInputSize({
      request_id: 'test', model: 'gpt-test', instructions: '',
      input: [{ role: 'user', content: [{ type: 'input_text', text }, image, image, image, image] }],
    })
    expect(() => check('test')).not.toThrow()
    expect(() => check('a'.repeat(4 * 1024 * 1024))).toThrow('上下文过长')
  })

  it('accepts text or up to four distinct attachment IDs and rejects unsupported options', () => {
    expect(parseGptRequest(request).request_id).toBe('r')
    for (const patch of [{ mode: 'work' }, { tools: [] }, { attachment_ids: ['a'] }, { recall: 'false' },
      { expected_last_round_id: '0' }, { request_id: 'bad.id' }, { model: '' }]) {
      expect(() => parseGptRequest({ ...request, ...patch })).toThrow()
    }
    expect(parseGptRequest({ ...request, attachment_ids: [] }).text).toBe('你好')
    const id = 'a'.repeat(32)
    expect(parseGptRequest({ ...request, text: '', attachment_ids: [id] }).attachment_ids).toEqual([id])
    const ids = ['b', 'a', 'd', 'c'].map(c => c.repeat(32))
    expect(parseGptRequest({ ...request, text: '', attachment_ids: ids }).attachment_ids).toEqual(ids)
    expect(() => parseGptRequest({ ...request, attachment_ids: [...ids, 'e'.repeat(32)] })).toThrow()
    expect(() => parseGptRequest({ ...request, attachment_ids: [id, id] })).toThrow()
    expect(() => parseGptRequest({ ...request, text: '', attachment_ids: [] })).toThrow()
  })
  it('keeps unavailable actual usage null and preserves real zero', () => {
    expect(actualUsage(null)).toBeNull()
    expect(actualUsage({ input_tokens: '100' })).toBeNull()
    expect(actualUsage({ input_tokens: 0, output_tokens: 4 })).toEqual({ input_tokens: 0, output_tokens: 4,
      total_tokens: null, cached_tokens: null, reasoning_tokens: null })
  })
})

describe('GPT stream transport', () => {
  const input = { request_id: 'r', model: 'gpt-test', instructions: '人设', input: [{ role: 'user' as const, content: '你好' }] }
  function mockStream(events: string, split = false) {
    vi.stubEnv('OMBRE_GATEWAY_TOKEN', 'synthetic-gateway-token')
    vi.stubEnv('HAVEN_GATEWAY_URL', 'https://haven.test')
    const encoded = new TextEncoder().encode(events)
    const response = new Response(new ReadableStream({ start(controller) {
      if (split) for (const byte of encoded) controller.enqueue(new Uint8Array([byte]))
      else controller.enqueue(encoded)
      controller.close()
    } }), { headers: { 'Content-Type': 'text/event-stream' } })
    const fetcher = vi.fn().mockResolvedValue(response)
    vi.stubGlobal('fetch', fetcher)
    return fetcher
  }
  it('only forwards requested public summaries to the thinking callback', async () => {
    mockStream('event: thinking\ndata: {"request_id":"r","text":"摘要"}\n\n'
      + 'event: completed\ndata: {"request_id":"r"}\n\n', true)
    const delta = vi.fn(), thinking = vi.fn()
    await streamGpt({ ...input, reasoning: { summary: 'auto' } }, new AbortController().signal, delta, thinking)
    expect(thinking).toHaveBeenCalledWith('摘要')
    expect(delta).not.toHaveBeenCalled()
  })
  it('decodes split UTF8/CRLF, ignores heartbeat and accepts only completed with actual usage', async () => {
    const fetcher = mockStream(': ping\r\n\r\nevent: delta\r\ndata: {"request_id":"r","text":"你好"}\r\n\r\n'
      + 'event: completed\r\ndata: {"request_id":"r","usage":{"input_tokens":12,"output_tokens":2}}\r\n\r\n', true)
    const delta = vi.fn()
    const result = await streamGpt(input, new AbortController().signal, delta)
    expect(delta).toHaveBeenCalledWith('你好')
    expect(result.usage?.input_tokens).toBe(12)
    expect(fetcher.mock.calls[0][0]).toBe('https://haven.test/gateway/api/gpt-subscription/responses')
    expect(JSON.parse(fetcher.mock.calls[0][1].body)).toEqual(input)
    expect(fetcher.mock.calls[0][1].headers.Authorization).toBe('Bearer synthetic-gateway-token')
  })
  it('does not turn EOF or a mismatched response into success', async () => {
    mockStream('event: delta\ndata: {"request_id":"r","text":"partial"}\n\n')
    const delta = vi.fn()
    await expect(streamGpt(input, new AbortController().signal, delta)).rejects.toMatchObject({ code: 'stream_interrupted' })
    expect(delta).toHaveBeenCalledWith('partial')
    mockStream('event: completed\ndata: {"request_id":"other"}\n\n')
    await expect(streamGpt(input, new AbortController().signal, vi.fn())).rejects.toMatchObject({ code: 'request_mismatch' })
  })
  it('preserves actionable subscription errors after partial output', async () => {
    mockStream('event: delta\ndata: {"request_id":"r","text":"partial"}\n\n'
      + 'event: error\ndata: {"request_id":"r","error":{"code":"subscription_sharing_usage_limit_exceeded","message":"查看额度","action":"usage_settings"}}\n\n')
    await expect(streamGpt(input, new AbortController().signal, vi.fn())).rejects.toBeInstanceOf(GptTransportError)
  })
})

describe('GPT context projection', () => {
  const session = { session_id: 's', persona_id: 'ombre', prompt_module_overrides: {}, context_revision: 3,
    rolling_context: { strategy: 'fixed_window' }, daily_review_enabled: true,
    daily_review_snapshot: [{ review_date: '2026-11-14', content: '昨天回顾' }], handoff_snapshot: {} } as unknown as HavenConversationSession
  const persona = { base_prompt: '我是言之', purpose: '陪伴', memory_entries: ['小羊的固定事实'], prompt_modules: [] } as unknown as HavenPersona
  const base = { persona, session, history: [], rollingAppend: '', recall: '', text: '新问题', now: new Date('2026-11-16T01:00:00Z') }

  it.each(['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.3-astra', 'gpt-6.10-sol', 'gpt-7-sol'])(
    'moves the complete window into a single leading developer message for %s', model => {
      const legacy = buildGptContext(base)
      const current = buildGptContext({ ...base, model })
      expect(current.input).toEqual([{ role: 'developer', content: legacy.auditParts.window }, ...legacy.input])
      expect(current.instructions).toBe(legacy.auditParts.capability)
      expect(current.sourceRounds).toEqual([null, null])
    },
  )

  it.each(['gpt-5.6-sol', 'gpt-6.1-sol', 'gpt-6-preview', 'other-6.2-sol'])(
    'keeps the legacy request unchanged for %s', model => {
      expect(buildGptContext({ ...base, model })).toEqual(buildGptContext(base))
    },
  )

  it('keeps rolling background stable across image, tool and wake capabilities and counts it toward capacity', () => {
    const input = { ...base, model: 'gpt-6.2-sol', rollingAppend: '固定背景'.repeat(1000),
      session: { ...session, rolling_context: { ...session.rolling_context, strategy: 'daily_rolling' as const } } }
    const chat = buildGptContext(input)
    const image = buildGptContext({ ...input, mcpEnabled: true, images: new Map([[null, ['data:image/png;base64,AAAA']]]) })
    const wake = buildGptContext({ ...input, wake: true })
    expect(chat.input[0].content).toContain(input.rollingAppend)
    expect(image.input[0]).toEqual(chat.input[0])
    expect(wake.input[0]).toEqual(chat.input[0])
    expect(image.instructions).toContain('图片')
    expect(image.instructions).toContain('MCP')
    expect(image.input.at(-1)).toMatchObject({ role: 'user', content: [{ type: 'input_text' }, { type: 'input_image' }] })
    expect(wake.instructions).toBe(chat.instructions)
    expect(wake.input.at(-1)?.content).toContain('主动唤醒')
    expect(wake.input.at(-1)).toMatchObject({ role: 'developer', content: expect.stringContaining(base.text) })
    expect(() => buildGptContext({ ...input, modelContextLimit: 2000 })).toThrow('请换窗继续')
  })

  it('injects persona, reviews, recall, history and timestamp without native tools or thinking', () => {
    const history = [{ user_text: '先前问题', assistant_text: '先前回答', source: 'cc',
      raw_json: JSON.stringify({ thinking: '秘密过程', tools: ['不转换'], recall: { additional_context: '先前召回' } }) }] as HavenTurn[]
    const result = buildGptContext({ persona, session, history, rollingAppend: '', recall: '本轮召回', text: '新问题' })
    expect(result.instructions).toContain('我是言之')
    expect(result.instructions).toContain('昨天回顾')
    expect(result.instructions).not.toContain('本轮召回')
    expect(result.input.at(-2)).toEqual({ role: 'developer', content: '<haven_recall_reference>\n本轮召回\n</haven_recall_reference>' })
    expect(result.input.map(m => m.content).join('\n')).toContain('先前召回')
    expect(result.input.at(-1)?.content).toContain('北京时间')
    expect(JSON.stringify(result)).not.toContain('秘密过程')
    expect(JSON.stringify(result)).not.toContain('不转换')
    expect(result.context.model_context_limit).toBeNull()
    expect(result.context.context_revision).toBe(3)
  })
  it('uses rolling background and enforces only a known model capacity without inventing 120k', () => {
    const rollingSession = { ...session, rolling_context: { ...session.rolling_context, strategy: 'daily_rolling' as const } }
    const result = buildGptContext({ persona, session: rollingSession, history: [], rollingAppend: '冻结钉选和所选日期回顾', recall: '', text: 'hi' })
    expect(result.instructions).toContain('冻结钉选和所选日期回顾')
    expect(result.instructions).not.toContain('昨天回顾')
    const large = { persona, session, history: [], rollingAppend: '', recall: '字'.repeat(200_000), text: 'hi' }
    expect(buildGptContext(large).context.application_input_budget).toBeNull()
    expect(buildGptContext({ ...large, modelContextLimit: 1_000_000 }).context.model_context_limit).toBe(1_000_000)
    expect(() => buildGptContext({ ...large, modelContextLimit: 128_000 })).toThrow('请换窗继续')
  })

  it.each(['', '第一轮召回'])('preserves the complete sent prefix with recall %j when a different recall follows', recall => {
    const first = buildGptContext({ persona, session, history: [], rollingAppend: '', recall, text: '第一问', now: new Date('2026-11-16T01:00:00Z') })
    const turn = { round_id: 1, source: 'gpt_subscription', user_text: '第一问', assistant_text: '第一答',
      raw_json: JSON.stringify({ recall: { additional_context: recall }, gpt_runtime_context: first.auditParts.current_time }) } as HavenTurn
    const next = buildGptContext({ persona, session, history: [turn], rollingAppend: '', recall: '不同的新召回', text: '第二问', now: new Date('2026-11-17T02:00:00Z') })
    expect(next.instructions).toBe(first.instructions)
    expect(next.input.slice(0, first.input.length)).toEqual(first.input)
    expect(next.sourceRounds).toEqual([...first.input.map(() => 1), 1, null, null])
    expect(next.input[first.input.length]).toEqual({ role: 'assistant', content: '第一答' })
    const withoutRuntime = buildGptContext({ persona, session,
      history: [{ ...turn, raw_json: JSON.stringify({ recall: { additional_context: recall } }) }],
      rollingAppend: '', recall: '不同的新召回', text: '第二问', now: new Date('2026-11-17T02:00:00Z') })
    expect(next.context.input_tokens_estimated).toBeGreaterThan(withoutRuntime.context.input_tokens_estimated)
  })

  it('never invents old timestamps or borrows metadata from other engines', () => {
    const history = [
      { source: 'gpt_subscription', raw_json: '{}' },
      { source: 'gpt_subscription', raw_json: '{bad' },
      { source: 'gpt_subscription', raw_json: JSON.stringify({ gpt_runtime_context: 123 }) },
      { source: 'gpt_subscription', raw_json: JSON.stringify({ gpt_runtime_context: 'x'.repeat(1025) }) },
      { source: 'cc', raw_json: JSON.stringify({ gpt_runtime_context: '不可借用的时间' }) },
    ].map((turn, i) => ({ ...turn, round_id: i + 1, user_text: `旧问题${i}`, assistant_text: '' })) as HavenTurn[]
    const result = buildGptContext({ persona, session, history, rollingAppend: '', recall: '', text: '新问题' })
    expect(result.input.slice(0, -1).map(message => message.content)).toEqual(history.map(turn => turn.user_text))
  })

  it('keeps all history at the message boundary and refuses overflow instead of silently trimming', () => {
    const history = Array.from({ length: 999 }, (_, i) => ({ round_id: i + 1,
      user_text: '问', assistant_text: '答', raw_json: '{}' })) as HavenTurn[]
    const result = buildGptContext({ persona, session, history, rollingAppend: '', recall: '本轮召回', text: '新问题' })
    expect(result.context.omitted_history_rounds).toBe(0)
    expect(result.context.included_history_rounds).toBe(999)
    expect(result.input).toHaveLength(2000)
    expect(result.sourceRounds).toHaveLength(result.input.length)
    expect(result.sourceRounds[0]).toBe(1)
    expect(result.sourceRounds.slice(-2)).toEqual([null, null])
    const modern = { ...base, model: 'gpt-6.2-astra', history }
    expect(buildGptContext(modern).input).toHaveLength(2000)
    expect(() => buildGptContext({ ...modern, recall: '本轮召回' })).toThrow('没有裁剪或压缩历史')
    expect(() => buildGptContext({ persona, session, history: [...history, history[0]], rollingAppend: '',
      recall: '本轮召回', text: '新问题' })).toThrow('没有裁剪或压缩历史')
  })
})
