import type { CcToolEvent, CcPermRequest, CcDiffPreview } from '@/app/cc/types'

export const WORK_RUNTIME = 'codex_app_server' as const
/** Stable native surface; the current enabled catalogue is reference data, never permission. */
export const WORK_MCP_TOOLS = [
  { type: 'function', name: 'haven_mcp_catalog', description: '读取当前窗口已启用的 MCP 工具及参数定义；配置可能随时变化。', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { type: 'function', name: 'haven_mcp_call', description: '调用当前已启用并获授权的 MCP 工具。先按 catalogue 的 name 和参数定义选择；只有真实成功返回才算完成。',
    inputSchema: { type: 'object', properties: { name: { type: 'string' }, arguments: { type: 'object', additionalProperties: true } }, required: ['name', 'arguments'], additionalProperties: false } },
]
export type WorkEvent = {
  seq: number; type: string; request_id: string; runtime: typeof WORK_RUNTIME
  message?: { id?: number | string; method: string; params?: Record<string, unknown> }
  [key: string]: unknown
}
export type WorkInput = { session_id: string; persona_id: string; request_id: string; text: string; model: string;
  effort?: string; attachment_ids?: string[]; expected_last_round_id: number }
export function workApproval(session: string, request: string, approval: {
  message?: WorkEvent['message']; expires_at: number; item?: Record<string, unknown>
}): CcPermRequest | null {
  const message = approval.message
  if (!message || message.id === undefined || !['item/commandExecution/requestApproval', 'item/fileChange/requestApproval'].includes(message.method)) return null
  const p = message.params || {}
  const item = approval.item || {}
  const command = String(p.command || item.command || '')
  const changes = Array.isArray(item.changes) ? item.changes as Array<{ path?: string; diff?: string }> : []
  const path = changes.map(c => c.path || '').filter(Boolean).join(', ') || String(p.grantRoot || p.cwd || item.cwd || '')
  const raw = changes.map(c => `--- ${c.path || ''}\n${c.diff || ''}`).join('\n').split('\n')
  const diff: CcDiffPreview | null = changes.length ? { path, added: raw.filter(l => l.startsWith('+') && !l.startsWith('+++')).length,
    removed: raw.filter(l => l.startsWith('-') && !l.startsWith('---')).length, truncated: raw.length > 250,
    lines: raw.slice(0, 250).map(line => ({ tag: line.startsWith('+') && !line.startsWith('+++') ? '+' : line.startsWith('-') && !line.startsWith('---') ? '-' : ' ', text: /^[+-]/.test(line) && !/^(---|\+\+\+)/.test(line) ? line.slice(1) : line })),
    note: changes.length > 1 ? `共 ${changes.length} 个文件` : '' } : null
  return { id: `codex:${request}:${encodeURIComponent(JSON.stringify(message.id))}`, sessionId: session,
    toolName: message.method.includes('commandExecution') ? 'Bash' : 'Edit', kind: message.method.includes('commandExecution') ? 'bash' : 'edit',
    title: 'GPT 工作操作需要批准', description: String(p.reason || ''), command, filePath: path, diff,
    suggestions: [], createdAt: (approval.expires_at - 600) * 1000, expiresAt: approval.expires_at * 1000 }
}
export function parseWorkInput(value: unknown): WorkInput {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('工作请求无效')
  const b = value as Record<string, unknown>
  const allowed = ['session_id', 'persona_id', 'request_id', 'text', 'model', 'effort', 'expected_last_round_id', 'attachment_ids']
  if (Object.keys(b).some(key => !allowed.includes(key))) throw new Error('工作请求包含不支持的字段')
  const ids = b.attachment_ids === undefined ? [] : b.attachment_ids
  if (!Array.isArray(ids) || ids.length > 4 || new Set(ids).size !== ids.length
    || ids.some(id => typeof id !== 'string' || !/^[a-f0-9]{32}$/.test(id))) throw new Error('请重新选择附件，每轮最多四个')
  for (const key of ['session_id', 'persona_id', 'model']) {
    if (typeof b[key] !== 'string' || !b[key].trim() || b[key].length > 200) throw new Error('请保存窗口及模型设置')
  }
  if (typeof b.request_id !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(b.request_id)) throw new Error('请求标识无效')
  if (typeof b.text !== 'string' || (!b.text.trim() && !ids.length) || b.text.length > 100000) throw new Error('请输入工作指令（最多十万字）')
  if (!Number.isSafeInteger(b.expected_last_round_id) || Number(b.expected_last_round_id) < 0) throw new Error('历史轮次无效')
  if (b.effort !== undefined && (typeof b.effort !== 'string' || !['', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(b.effort))) throw new Error('力度无效')
  return b as WorkInput
}

export function nativeTool(event: WorkEvent): CcToolEvent | null {
  const p = event.message?.params || {}
  const item = p.item as Record<string, unknown> | undefined
  if (!item || !['commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall', 'plan'].includes(String(item.type))) return null
  const complete = event.message?.method === 'item/completed'
  const declined = item.status === 'declined'
  const failed = declined || item.status === 'failed' || item.success === false || (typeof item.exitCode === 'number' && item.exitCode !== 0)
  const contents = Array.isArray(item.contentItems) ? item.contentItems.map(part => part.text || '').join('\n') : undefined
  return { id: String(item.id), name: item.type === 'commandExecution' ? 'Bash' : item.type === 'fileChange' ? 'Edit' : String(item.displayName || item.tool || item.type),
    input: item.type === 'commandExecution' ? { command: item.command, cwd: item.cwd } : item.displayArguments || item.arguments || item.changes || item,
    status: complete ? failed ? 'error' : 'completed' : 'running',
    result: typeof item.aggregatedOutput === 'string' ? item.aggregatedOutput : contents ?? (complete ? JSON.stringify(item.result || item.changes || '') : undefined),
    ...(failed ? { error: declined ? '已拒绝操作' : '工具执行失败，请核对输出' } : {}), durationMs: typeof item.durationMs === 'number' ? item.durationMs : undefined }
}
