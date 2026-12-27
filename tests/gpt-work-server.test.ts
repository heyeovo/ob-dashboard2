import { describe, beforeEach, it, expect, vi } from 'vitest'
const f = vi.hoisted(() => ({ session: vi.fn(), history: vi.fn(), patch: vi.fn(), persona: vi.fn(), recall: vi.fn(), tools: vi.fn(), gateway: vi.fn(), capabilities: vi.fn(), execute: vi.fn(), close: vi.fn() }))
vi.mock('server-only', () => ({}))
vi.mock('@/app/lib/gptSubscription/transport', () => ({ gptGateway: f.gateway }))
vi.mock('@/app/lib/gptSubscription/modelCapabilities', () => ({ getGptModelCapabilities: f.capabilities }))
vi.mock('@/app/lib/havenTurns', () => ({ getConversationSession: f.session, listTurns: f.history, patchConversationSessionState: f.patch }))
vi.mock('@/app/lib/havenPersonas', () => ({ getPersona: f.persona, buildPersonaAppend: () => 'persona' }))
vi.mock('@/app/lib/havenRecall', () => ({ recallForPrompt: f.recall }))
vi.mock('@/app/lib/gptSubscription/tools', () => ({ openGptTools: f.tools }))
import { startWork, serviceWorkTools, monitorWork, stopWorkMonitor } from '@/app/lib/gptWork/server'
import { WORK_MCP_TOOLS } from '@/app/lib/gptWork/protocol'
const input = { session_id: 's', persona_id: 'p', request_id: 'r', text: 'task', model: 'fixture', expected_last_round_id: 0 }
const setting = { persona_id: 'p', state_version: 1, mode: 'work', local_engine_preference: 'gpt_subscription', recall_mode: '', prompt_module_overrides: {} }
beforeEach(() => {
  vi.resetAllMocks()
  f.session.mockResolvedValue({ ok: true, session: { ...setting } })
  f.history.mockResolvedValue({ ok: true, turns: [] })
  f.patch.mockResolvedValue({ ok: true, session: { ...setting } })
  f.persona.mockResolvedValue({ ok: true, persona: {} })
  f.capabilities.mockResolvedValue({ reasoningEfforts: ['low'] })
  f.gateway.mockResolvedValue(Response.json({ ok: true, request_id: 'r', state: 'admitted' }))
  f.tools.mockResolvedValue({ namespaces: [{ description: 'MCP synthetic', tools: [{ name: 'mcp_enabled', description: 'echo', parameters: { type: 'object' } }] }], execute: f.execute, close: f.close })
  f.execute.mockResolvedValue([{ output: 'SYNTHETIC_RESULT' }])
})
describe('work server preparation and MCP continuity', () => {
  it('retries transient status reads without redispatching work', async () => {
    vi.useFakeTimers()
    try {
      f.gateway.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(Response.json({ ok: true, state: 'saved' }))
      monitorWork('s', 'r')
      await vi.advanceTimersByTimeAsync(5000)
      expect(f.gateway.mock.calls.map(call => call[1].action)).toEqual(['status', 'status'])
    } finally {
      stopWorkMonitor('s', 'r')
      vi.useRealTimers()
    }
  })
  it('defaults recall off, preserves native instructions and uses stable tool surface', async () => {
    await startWork(input)
    expect(f.tools.mock.calls[0][3]).toEqual({ background: false, work: true, personaId: 'p' })
    expect(f.recall).not.toHaveBeenCalled()
    const body = f.gateway.mock.calls[0][1]
    expect(body.developer_instructions).toContain('persona')
    expect(body.developer_instructions).toContain('session_id：s')
    expect(body.tools).toEqual(WORK_MCP_TOOLS)
    expect(body.mcp_catalog[0].name).toBe('mcp_enabled')
    expect(body).not.toHaveProperty('baseInstructions')
    expect(f.close).toHaveBeenCalledOnce()
  })
  it('appends selected fixed background once without recall or a prior chat', async () => {
    const session = { ...setting, handoff_snapshot: { content: 'SELECTED_FIXTURE', items: [{ kind: 'journal' }] } }
    f.session.mockResolvedValue({ ok: true, session })
    f.patch.mockResolvedValue({ ok: true, session })
    await startWork(input)
    const body = f.gateway.mock.calls[0][1]
    expect(body.developer_instructions.match(/SELECTED_FIXTURE/g)).toHaveLength(1)
    expect(body.developer_instructions).toContain('persona')
    expect(body.recall_reference).toBe('')
    expect(f.recall).not.toHaveBeenCalled()
    f.session.mockResolvedValue({ ok: true, session: { ...setting, handoff_snapshot: { items: [{ kind: 'chat' }] } } })
    await expect(startWork(input)).rejects.toThrow('旧聊天')
    expect(f.gateway).toHaveBeenCalledOnce()
  })
  it('only recalls when explicitly enabled and passes reference separately from user input', async () => {
    f.patch.mockResolvedValue({ ok: true, session: { ...setting, recall_mode: 'on' } })
    f.recall.mockResolvedValue({ ok: true, additionalContext: 'REFERENCE', recalledIds: ['bucket'] })
    await startWork(input)
    expect(f.gateway.mock.calls[0][1]).toMatchObject({ text: 'task', recall_reference: 'REFERENCE', recalled_ids: ['bucket'] })
  })
  it('rejects converting an existing ordinary chat before writing settings or dispatching', async () => {
    f.history.mockResolvedValue({ ok: true, turns: [{ raw_json: '{}' }] })
    f.session.mockResolvedValue({ ok: true, session: { ...setting, mode: 'chat' } })
    await expect(startWork(input)).rejects.toThrow('独立')
    expect(f.patch).not.toHaveBeenCalled()
    expect(f.gateway).not.toHaveBeenCalled()
  })
  it('claims once before MCP execution and returns native success response', async () => {
    f.gateway.mockImplementation(async (_op, body) => Response.json({ ok: true, action: body.action }))
    serviceWorkTools('s', 'r', [{ rpc_id: 1, message: { id: 1, method: 'item/tool/call', params: { callId: 'native_call', tool: 'haven_mcp_call', arguments: { name: 'mcp_enabled', arguments: { marker: 417 } } } } }])
    await vi.waitFor(() => expect(f.gateway.mock.calls.some(call => call[1].action === 'tool-result')).toBe(true))
    expect(f.gateway.mock.calls[0][1].action).toBe('tool-claim')
    expect(f.tools.mock.calls[0][3]).toEqual({ background: false, work: true, personaId: 'p' })
    expect(f.execute.mock.calls[0][2]()).toBeNull()
    expect(f.execute).toHaveBeenCalledOnce()
    expect(f.execute.mock.calls[0][0][0]).toMatchObject({ name: 'mcp_enabled', arguments: '{"marker":417}' })
    expect(f.gateway.mock.calls.at(-1)?.[1].result).toMatchObject({ success: true, contentItems: [{ type: 'inputText', text: 'SYNTHETIC_RESULT' }] })
  })
  it('never re-executes a tool after a durable claim conflict', async () => {
    f.gateway.mockResolvedValue(Response.json({ ok: false, error: 'claim_conflict' }, { status: 409 }))
    serviceWorkTools('s', 'r2', [{ rpc_id: 2, message: { id: 2, method: 'item/tool/call', params: { callId: 'call2', tool: 'haven_mcp_call', arguments: {} } } }])
    await vi.waitFor(() => expect(f.gateway).toHaveBeenCalled())
    await new Promise(resolve => setTimeout(resolve, 5))
    expect(f.execute).not.toHaveBeenCalled()
  })
})
