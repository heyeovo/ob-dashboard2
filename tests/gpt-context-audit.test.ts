import { describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { buildGptAudit } from '@/app/lib/gptSubscription/audit'
import { compareGptAudits, type GptAuditData } from '@/app/lib/gptSubscription/auditTypes'
import GptContextAudit from '@/app/workbench/GptContextAudit'
import { buildGptContext } from '@/app/lib/gptSubscription/context'
import type { HavenTurn, HavenConversationSession } from '@/app/lib/havenTurns'
import type { HavenPersona } from '@/app/lib/havenPersonas'
import type { GptModelInput } from '@/app/lib/gptSubscription/transport'

const f = vi.hoisted(() => ({ turns: vi.fn(), gateway: vi.fn() }))
vi.mock('@/app/lib/havenTurns', () => ({ listTurns: f.turns }))
vi.mock('@/app/lib/gptSubscription/transport', async original => ({
  ...await original<typeof import('@/app/lib/gptSubscription/transport')>(), gptGateway: f.gateway,
}))
import { readGptAudit } from '@/app/lib/gptSubscription/auditRead'

function assembled() {
  return { instructions: '背景😀\n', input: [{ role: 'user' as const, content: '你好' }],
    context: { context_revision: 0, input_tokens_estimated: 10, included_history_rounds: 0, omitted_history_rounds: 0 },
    sourceRounds: [null], auditParts: { persona: '人设', window: '背景😀\n', background: '背景', capability: '', recall: '', current_text: '你好', current_time: '现在' } }
}

describe('GPT context evidence', () => {
  it.each([
    { model: 'test-model', sources: [1, 1, 1, null, null] },
    { model: 'gpt-6.2-sol', sources: [null, 1, 1, 1, null, null] },
  ])('keeps $model prefix evidence after persistence and changing recall/time', ({ model, sources }) => {
    const persona = { base_prompt: '固定人设', purpose: '', memory_entries: [], prompt_modules: [] } as unknown as HavenPersona
    const session = { session_id: 's', persona_id: 'ombre', prompt_module_overrides: {}, context_revision: 0,
      rolling_context: { strategy: 'fixed_window' }, daily_review_enabled: false, handoff_snapshot: {} } as unknown as HavenConversationSession
    const first = buildGptContext({ model, persona, session, history: [], rollingAppend: '', recall: '原召回', text: '原问题', now: new Date('2026-11-16T01:00:00Z') })
    const stored = JSON.stringify({ gpt_runtime_context: first.auditParts.current_time, recall: { additional_context: '原召回' } })
    const next = buildGptContext({ model, persona, session, history: [{ round_id: 1, source: 'gpt_subscription',
      user_text: '原问题', assistant_text: '原回答', raw_json: stored } as HavenTurn], rollingAppend: '', recall: '新召回', text: '新问题', now: new Date('2026-11-17T01:00:00Z') })
    const before = buildGptAudit(model, first)
    const after = buildGptAudit(model, next)
    expect(after.instructions).toEqual(before.instructions)
    expect(after.parts.recall).not.toEqual(before.parts.recall)
    expect(after.parts.current_time).not.toEqual(before.parts.current_time)
    expect(after.messages.slice(0, before.messages.length).map(message => message.prefix_hash))
      .toEqual(before.messages.map(message => message.prefix_hash))
    expect(after.messages.map(message => message.source_round_id)).toEqual(sources)
    expect(JSON.stringify(after)).not.toMatch(/固定人设|原问题|原召回|北京时间/)
  })
  it('is deterministic, body-free and covers role, order, model and final route options', () => {
    const input = assembled()
    const first = buildGptAudit('test-model', input)
    // Shared with the Python request_hash fixture and the final SDK boundary test.
    expect(first.body_hash).toBe('4ce2163a5107216540247e8e6257f2d082ea0dd2f6887ced7ff847d13c7d0cee')
    expect(buildGptAudit('test-model', input)).toEqual(first)
    expect(JSON.stringify(first)).not.toContain('背景')
    expect(first.instructions.bytes).toBe(Buffer.byteLength(input.instructions))
    expect(buildGptAudit('other-model', input).body_hash).not.toBe(first.body_hash)
    const altered = structuredClone(input); altered.input[0].content = '不同'
    expect(buildGptAudit('test-model', altered).messages[0].hash).not.toBe(first.messages[0].hash)
  })
  it('compares the common prefix instead of treating a growing full-body hash as a prefix change', () => {
    const first = buildGptAudit('test-model', assembled())
    const input = assembled(); input.input.push({ role: 'user', content: '下一条' }); input.sourceRounds.push(null)
    const next = buildGptAudit('test-model', input)
    expect(first.body_hash).not.toBe(next.body_hash)
    expect(next.messages[0].prefix_hash).toBe(first.messages[0].prefix_hash)
    expect(compareGptAudits(first, next)).toContain('前 1 条消息一致')
    next.messages[0].hash = 'f'.repeat(64)
    expect(compareGptAudits(first, next)).toContain('第 1 条首次不同')
    expect(compareGptAudits(null, next)).toContain('缺少发送前记录')
  })
  it('identifies changed instructions without confusing revision zero with missing data', () => {
    const first = buildGptAudit('test-model', assembled())
    const input = assembled(); input.instructions += '新背景'; input.auditParts.background = '新背景'
    expect(compareGptAudits(first, buildGptAudit('test-model', input))).toContain('背景')
    expect(first.context.context_revision).toBe(0)
  })
  it('separates request settings from growing messages and identifies each changed setting', () => {
    const input = assembled()
    const payload: GptModelInput = { model: 'test-model', instructions: input.instructions, input: input.input,
      reasoning: { effort: 'low' }, tools: [{ type: 'namespace', name: 'private_namespace', description: 'private_description', tools: [
        { type: 'function', name: 'first', description: 'private_tool_description', parameters: { type: 'object' }, strict: false },
        { type: 'function', name: 'second', description: '', parameters: { type: 'object' }, strict: false },
      ] }] }
    const before = buildGptAudit(payload.model, input, payload)
    const longer = { ...payload, input: [...payload.input, { role: 'user' as const, content: 'next private message' }] }
    expect(buildGptAudit(payload.model, input, longer).request_settings).toEqual(before.request_settings)
    expect(compareGptAudits(before, buildGptAudit(payload.model, input, longer))).toContain('工具定义、推理设置、缓存设置及其他请求选项一致')
    const cachePayload = { ...payload, prompt_cache_key: 'private_cache_key' }
    const cases: Array<['tools' | 'reasoning' | 'cache' | 'other', string, GptModelInput]> = [
      ['tools', '工具定义', { ...payload, tools: [{ ...payload.tools![0], tools: [...payload.tools![0].tools].reverse() }] }],
      ['tools', '工具定义', { ...payload, tools: [{ ...payload.tools![0], description: 'changed description' }] }],
      ['reasoning', '推理设置', { ...payload, reasoning: { effort: 'high' } }],
      ['cache', '缓存设置', cachePayload],
      ['other', '其他请求选项', { ...payload, tool_choice: 'none' as const }],
    ]
    for (const [key, label, changed] of cases) {
      const after = buildGptAudit(payload.model, input, changed)
      expect(after.request_settings![key]).not.toEqual(before.request_settings![key])
      expect(compareGptAudits(before, after)).toContain(`请求设置变化：${label}`)
      expect(JSON.stringify(after)).not.toMatch(/private_namespace|private_description|private_tool_description|private_cache_key|changed description/)
    }
    const changedSchema = structuredClone(payload)
    changedSchema.tools![0].tools[0].parameters = { properties: { secret: { type: 'string' } }, type: 'object' }
    const reorderedSchema = structuredClone(changedSchema)
    reorderedSchema.tools![0].tools[0].parameters = { type: 'object', properties: { secret: { type: 'string' } } }
    expect(buildGptAudit(payload.model, input, changedSchema).request_settings!.tools).not.toEqual(before.request_settings!.tools)
    expect(buildGptAudit(payload.model, input, changedSchema).request_settings)
      .toEqual(buildGptAudit(payload.model, input, reorderedSchema).request_settings)
  })
  it('preserves omitted settings and reports old records as unknown instead of unchanged', () => {
    const input = assembled()
    const before = buildGptAudit('test-model', input)
    const explicit = buildGptAudit('test-model', input, { model: 'test-model', instructions: input.instructions, input: input.input, tools: [] })
    expect(explicit.request_settings!.tools).not.toEqual(before.request_settings!.tools)
    const old = structuredClone(before); delete old.request_settings
    expect(compareGptAudits(old, before)).toContain('请求设置未记录，无法比较')
    expect(compareGptAudits(before, old)).toContain('请求设置未记录，无法比较')
    expect(compareGptAudits(old, old)).toContain('请求设置未记录，无法比较')
    expect(compareGptAudits(old, before)).toContain('前 1 条消息一致')
    const changes = structuredClone(explicit); changes.instructions.hash = 'e'.repeat(64)
    expect(compareGptAudits(before, changes)).toContain('请求设置变化：工具定义')
  })
  it('reads actual old usage, joins durable evidence, and never returns private turn bodies', async () => {
    const evidence = { request_id: 'r', session_id: 's', prepared_at: '2026-11-16T00:00:00Z', snapshot: buildGptAudit('test-model', assembled()) }
    f.turns.mockResolvedValue({ ok: true, turns: [{ id: 2, round_id: 1, request_id: 'r', created_at: evidence.prepared_at,
      model: 'test-model', user_text: 'private正文', raw_json: JSON.stringify({ usage: { input_tokens: 100, cached_tokens: 0 }, context: { context_revision: 0 } }) }] })
    f.gateway.mockResolvedValue(Response.json({ ok: true, records: [], matched_records: [evidence], before_cursor: null }))
    const data = await readGptAudit('s', { title: '测试', context_revision: 1 } as never, new URLSearchParams())
    expect(data.turns[0].usage?.cached_tokens).toBe(0)
    expect(data.turns[0].evidence).toEqual(evidence)
    expect(JSON.stringify(data)).not.toContain('private正文')
    expect(f.gateway).toHaveBeenLastCalledWith('chat-requests', expect.objectContaining({ request_ids: ['r'] }))
  })
  it('distinguishes unreadable evidence from genuinely unrecorded old requests', async () => {
    f.turns.mockResolvedValue({ ok: true, turns: [{ id: 1, round_id: 1, request_id: 'r', raw_json: '{}', created_at: '', model: '' }] })
    f.gateway.mockRejectedValue(new Error('secret'))
    const data = await readGptAudit('s', { title: '', context_revision: 0 } as never, new URLSearchParams())
    expect(data.records_error).toContain('读取失败')
    const html = renderToStaticMarkup(createElement(GptContextAudit, { initial: data, onRefresh: () => {} }))
    expect(html).toContain('记录读取失败'); expect(html).not.toContain('secret')
  })
  it('renders zero as real zero and unknown values separately', () => {
    const data: GptAuditData = { ok: true, engine: 'gpt_subscription', session_id: 's', title: '测试', context_revision: 0,
      records_error: null, before_cursor: null, before_turn_id: null, has_more_turns: false,
      turns: [{ request_id: 'old', round_id: 1, created_at: '', model: 'test-model', usage: { input_tokens: 100, cached_tokens: 0 }, context: {}, evidence: null }] }
    const html = renderToStaticMarkup(createElement(GptContextAudit, { initial: data, onRefresh: () => {} }))
    expect(html).toContain('未记录'); expect(html).toContain('未提供'); expect(html).toContain('>0<')
    expect(html).not.toContain('Claude 工具')
  })
})

it.each([true, false])('retains noop as assistant history for wake=%s', wake => {
    const persona = { base_prompt: '固定人设', purpose: '', memory_entries: [], prompt_modules: [] } as unknown as HavenPersona
    const session = { session_id: 's', persona_id: 'ombre', prompt_module_overrides: {}, context_revision: 0,
      rolling_context: { strategy: 'fixed_window' }, daily_review_enabled: false, handoff_snapshot: {} } as unknown as HavenConversationSession
    const context = buildGptContext({ persona, session, history: [{
      round_id: 1, source: 'gpt_subscription', turn_kind: 'agent_wake', user_text: '', assistant_text: '',
      raw_json: JSON.stringify({ agent_wake: { outcome: 'noop', status: '旧原因' } }) } as HavenTurn,
      { round_id: 2, source: 'gpt_subscription',
      turn_kind: 'agent_wake', user_text: '', assistant_text: '',
      raw_json: JSON.stringify({ gpt_noop_history: true, agent_wake: { outcome: 'noop', status: '在忙' } }) } as HavenTurn],
      rollingAppend: '', recall: '', text: 'now', wake })
    expect(context.input[0]).toEqual({ role: 'assistant', content: '[agent_wake_noop] 在忙' })
})
