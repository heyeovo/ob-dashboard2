import 'server-only'
import { gptGateway } from '../gptSubscription/transport'
import { getConversationSession, listTurns, patchConversationSessionState } from '../havenTurns'
import { getPersona, buildPersonaAppend } from '../havenPersonas'
import { composeWindowPersonaAppend } from '../cc/windowPrompt'
import { hasHandoffChat } from '../cc/handoffSnapshot'
import { recallForPrompt } from '../havenRecall'
import { resolveRecallEnabled } from '../recallMode'
import { openGptTools } from '../gptSubscription/tools'
import { getGptModelCapabilities } from '../gptSubscription/modelCapabilities'
import type { WorkInput, WorkEvent } from './protocol'
import { WORK_MCP_TOOLS } from './protocol'
import { nativeVerdict, type ApprovalStatus } from './approval'

export async function workControl(body: Record<string, unknown>) {
  const response = await gptGateway('work', body, AbortSignal.timeout(45000))
  const data = await response.json()
  if (data.error === 'work_attachment_unavailable') throw new Error('附件已清除、不可读或不属于当前窗口，请重新选择。')
  if (!response.ok || !data.ok) throw new Error(typeof data.error === 'string' ? data.error : '工作服务暂不可用')
  return data
}
export async function startWork(input: WorkInput) {
  const current = await getConversationSession(input.session_id, { includeBucketExclusions: true })
  if (!current.ok || !current.session || current.session.deleted_at || current.session.persona_id !== input.persona_id) throw new Error('窗口不可用')
  if (hasHandoffChat(current.session.handoff_snapshot)) throw new Error('请新建独立的 GPT 工作窗口，不带入旧聊天记录')
  const history = await listTurns(input.session_id, { limit: 1, includeRaw: true })
  if (!history.ok) throw new Error('无法核对窗口历史')
  if (history.turns.length && (current.session.mode !== 'work' || current.session.local_engine_preference !== 'gpt_subscription'
      || (() => { try { return JSON.parse(history.turns[0].raw_json || '{}').runtime !== 'codex_app_server' } catch { return true } })())) {
    throw new Error('请新建独立的 GPT 工作窗口')
  }
  const capabilities = await getGptModelCapabilities(input.model)
  if (!capabilities || (input.effort && !capabilities.reasoningEfforts?.includes(input.effort))) throw new Error('请从当前账号模型列表保存有效的模型及力度')
  const saved = await patchConversationSessionState({ sessionId: input.session_id, personaId: input.persona_id,
    mode: 'work', localEnginePreference: 'gpt_subscription', gptSubscriptionOverrides: { model: input.model, ...(input.effort ? { effort: input.effort } : {}) },
    expectedStateVersion: current.session.state_version })
  if (!saved.ok || !saved.session) throw new Error(saved.error || '工作窗口保存失败')
  const persona = await getPersona(input.persona_id)
  if (!persona.ok || !persona.persona) throw new Error('无法读取人设')
  const instructions = composeWindowPersonaAppend(buildPersonaAppend(persona.persona, saved.session.prompt_module_overrides), saved.session, input.session_id, '')
  const recall = resolveRecallEnabled(undefined, saved.session.recall_mode, 'work')
    ? await recallForPrompt(input.text, { sessionId: input.session_id, excludeIds: current.bucketExclusionIds || [] }) : null
  if (recall && !recall.ok) throw new Error('记忆召回失败，尚未派发工作')
  const tools = await openGptTools(input.session_id, saved.session.mcp_overrides, AbortSignal.timeout(30000),
    { background: false, work: true, personaId: input.persona_id })
  try {
    const catalogue = tools.namespaces.flatMap(group => group.tools.map(tool => ({ type: 'function', name: tool.name,
      description: `${group.description} · ${tool.description}`, inputSchema: tool.parameters })))
    return await workControl({ ...input, action: 'start', developer_instructions: instructions,
      tools: WORK_MCP_TOOLS, mcp_catalog: catalogue, recall_reference: recall?.ok ? recall.additionalContext : '', recalled_ids: recall?.ok ? recall.recalledIds : [] })
  } finally { await tools.close() }
}

export async function replyToWork(session: string, request: string, rpc: number | string,
  decision: 'accept' | 'decline', scope: 'once' | 'session' | 'always' = 'once') {
  const reply = { action: 'reply', session_id: session, request_id: request, rpc_id: rpc, decision }
  if (scope === 'once') return workControl(reply)
  if (decision !== 'accept' || !['session', 'always'].includes(scope)) throw new Error('授权范围无效')
  // 重读 Haven 的原生 RPC。浏览器不能提供规则、命令、路径或授权键。
  const status: ApprovalStatus = await workControl({ action: 'status', session_id: session, request_id: request })
  const pending = status.pending?.find(p => p.rpc_id === rpc)
  const rule = pending && nativeVerdict(status, pending).rule
  if (!rule) throw new Error('该操作不能保存授权，请刷新审批卡')
  return workControl({ ...reply, grant: { ...rule, scope } })
}

export async function serviceNativeApprovals(session: string, request: string, status: ApprovalStatus, signal: AbortSignal) {
  for (const rpc of status.pending || []) {
    if (signal.aborted) return
    if (!nativeVerdict(status, rpc).auto) continue
    // Haven 对 pending → answered 做原子检查。失败后仅在新状态仍为 pending 时重试。
    try { await replyToWork(session, request, rpc.rpc_id, 'accept') } catch { /* 下次轮询核对 */ }
  }
}

// Durable claim precedes MCP execution. Another server or a restart cannot retry a side effect.
const servicing = new Set<string>()
const monitors = new Map<string, AbortController>()
export function monitorWork(session: string, request: string) {
  const key = `${session}/${request}`
  if (monitors.has(key)) return
  const abort = new AbortController()
  monitors.set(key, abort)
  void (async () => {
    try {
      let failures = 0
      while (!abort.signal.aborted) {
        let status
        try {
          status = await workControl({ action: 'status', session_id: session, request_id: request })
          failures = 0
        } catch (error) {
          if (++failures > 4) throw error
          await new Promise(resolve => setTimeout(resolve, 1000 * 2 ** (failures - 1)))
          continue
        }
        if (abort.signal.aborted) break
        if (['saved', 'revoked', 'missing', 'unknown'].includes(status.state)) break
        serviceWorkTools(session, request, status.pending || [], abort.signal)
        await serviceNativeApprovals(session, request, status, abort.signal)
        await new Promise(resolve => setTimeout(resolve, 1000))
      }
    } catch { /* Original request remains in Haven; reconnect reads it without dispatching. */ }
    finally { abort.abort(); monitors.delete(key) }
  })()
}
export function stopWorkMonitor(session: string, request: string) { monitors.get(`${session}/${request}`)?.abort() }
export function serviceWorkTools(session: string, request: string, pending: Array<{ rpc_id: string | number; message?: WorkEvent['message'] }>, parent?: AbortSignal) {
  for (const rpc of pending) {
    const native = rpc.message?.method === 'item/tool/call' ? rpc.message : undefined
    if (!native) continue
    const key = `${session}/${request}/${rpc.rpc_id}`
    if (servicing.has(key)) continue
    servicing.add(key)
    void (async () => {
      let tools: Awaited<ReturnType<typeof openGptTools>> | undefined
      try {
        await workControl({ action: 'tool-claim', session_id: session, request_id: request, rpc_id: rpc.rpc_id })
        const current = await getConversationSession(session)
        if (!current.ok || !current.session || current.session.deleted_at || !current.session.persona_id) return
        const timeout = AbortSignal.timeout(10 * 60 * 1000)
        const signal = parent ? AbortSignal.any([parent, timeout]) : timeout
        tools = await openGptTools(session, current.session.mcp_overrides, signal,
          { background: false, work: true, personaId: current.session.persona_id })
        const p = native.params || {}
        let text: string
        let failed = false
        if (p.tool === 'haven_mcp_catalog') {
          text = JSON.stringify(tools.namespaces.flatMap(group => group.tools.map(tool => ({ name: tool.name,
            description: `${group.description} · ${tool.description}`, inputSchema: tool.parameters }))))
        } else if (p.tool === 'haven_mcp_call' && p.arguments && typeof p.arguments === 'object') {
          const args = p.arguments as Record<string, unknown>
          const outputs = await tools.execute([{ type: 'function_call', call_id: String(p.callId), name: String(args.name), arguments: JSON.stringify(args.arguments) }], tool => { if (tool.status === 'error' || tool.status === 'denied') failed = true }, () => null)
          text = String(outputs[0]?.output || '工具未返回结果')
        } else { failed = true; text = '未启用此工具或参数无效，未执行。' }
        await workControl({ action: 'tool-result', session_id: session, request_id: request, rpc_id: rpc.rpc_id,
          result: { success: !failed, contentItems: [{ type: 'inputText', text }] } })
      } catch { /* A claimed tool with unknown result is NEVER automatically re-executed. */ }
      finally { await tools?.close(); servicing.delete(key) }
    })()
  }
}
