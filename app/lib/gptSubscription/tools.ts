import 'server-only'
import { createHash, randomUUID } from 'node:crypto'
import type { CcToolEvent } from '@/app/cc/types'
import { roomFileList, roomResultText } from '../cc/room'
import { answerPermission, requestPermission } from '../ccChannel'
import { builtInMcpPermissionForTool } from '../cc/builtInMcp'
import { AGENT_WAKE_SERVER_NAME, AGENT_WAKE_SDK_TOOL_NAME, agentWakeMcpModelSurface, executeAgentWakeTool } from '../cc/agentWakeTool'
import { loadMcpConfig, readExistingMcpConfig } from '../ccMcp'
import { getAgentWakeSchedule, getConversationSession } from '../havenTurns'
import { createSelfhostMcpRuntime, mcpConfigDigest, type SelfhostMcpRuntime, type SelfhostMcpTool } from '../selfhost/mcp'
import { windowMcpConfig } from '../windowMcp'
import { currentWakePrompt } from '../cc/agentWakePrompt'
import { GPT_ENGINE } from './contract'
import { canonicalJson } from './audit'
import { GptTransportError, type GptToolItem, type GptToolNamespace } from './transport'

export const GPT_TOOL_STEPS = 4
const MAX_CALLS = 8
const RESULT_BYTES = 8192
const ARGUMENT_BYTES = 4096

const id = (prefix: string, name: string) => `${prefix}_${createHash('sha256').update(name).digest('hex').slice(0, 32)}`

function resultText(text: string) {
  const fits = (value: string) => Buffer.byteLength(JSON.stringify(value)) <= RESULT_BYTES
  if (fits(text)) return text
  const suffix = '\n（结果已截断）'
  const chars = Array.from(text.slice(0, RESULT_BYTES))
  let low = 0
  let high = chars.length
  while (low < high) {
    const middle = Math.ceil((low + high) / 2)
    if (fits(chars.slice(0, middle).join('') + suffix)) low = middle
    else high = middle - 1
  }
  return chars.slice(0, low).join('') + suffix
}

async function livePermission(runtime: SelfhostMcpRuntime, sessionId: string, tool: SelfhostMcpTool, signal: AbortSignal) {
  const [session, config] = await Promise.all([
    getConversationSession(sessionId, { signal }),
    loadMcpConfig().catch(() => null),
  ])
  if (!session.ok || !session.session || session.session.deleted_at || !config) return 'deny'
  const windowConfig = windowMcpConfig(config, session.session.mcp_overrides)
  if (tool.builtIn) return builtInMcpPermissionForTool(tool.name, windowConfig.builtIns, config.builtInPermissions) || 'deny'
  const previous = runtime.configuredServer?.(tool.serverName)
  const server = windowConfig.servers.find(item => item.name === tool.serverName)
  if (!previous || !server?.enabled || server.tools?.find(item => item.name === tool.name)?.enabled === false) return 'deny'
  const { transport, url, command, args, headers, env } = server
  if (canonicalJson({ transport, url, command, args, headers, env }) !== canonicalJson({
    transport: previous.transport, url: previous.url, command: previous.command, args: previous.args,
    headers: previous.headers, env: previous.env,
  })) return 'deny'
  return server.toolPermissions?.[tool.name] || server.permission
}

async function ask(sessionId: string, name: string, description: string, signal: AbortSignal) {
  signal.throwIfAborted()
  const id = randomUUID()
  const decision = requestPermission(sessionId, {
    id, toolName: name, kind: 'other', title: `${name} 需要你的批准`, description,
    filePath: '', command: '', diff: null, suggestions: [],
  })
  const cancel = () => answerPermission(sessionId, id, { behavior: 'deny', message: '本轮已停止，工具未执行。' })
  signal.addEventListener('abort', cancel, { once: true })
  if (signal.aborted) cancel()
  try { return await decision }
  finally { signal.removeEventListener('abort', cancel) }
}

// Keep model-visible definitions only. Never retain clients, credentials or tool results.
// Foreground and wake routes can be separate Next.js bundles within the same process.
type ToolSnapshot = { digest: string; expires: number; json: string }
const root = globalThis as typeof globalThis & { __gptToolSnapshots?: Map<string, ToolSnapshot> }
const snapshots = root.__gptToolSnapshots ||= new Map<string, ToolSnapshot>()

async function wakeDefinitions(key: string, overrides?: Record<string, boolean>): Promise<GptToolNamespace[]> {
  const snapshot = snapshots.get(key)
  if (!snapshot) return []
  if (snapshot.expires > Date.now()) {
    const config = await readExistingMcpConfig().catch(() => null)
    if (config && snapshot.expires > Date.now() && mcpConfigDigest(windowMcpConfig(config, overrides)) === snapshot.digest) {
      return JSON.parse(snapshot.json)
    }
  }
  snapshots.delete(key)
  return []
}

export async function openGptTools(sessionId: string, overrides: Record<string, boolean> | undefined,
  signal: AbortSignal, options: { background: boolean; work?: boolean; wakeMcp?: boolean; wakeDescription?: string; wakeStateKey?: string; personaId: string }) {
  const key = JSON.stringify([sessionId, options.personaId])
  const wakeOnly = options.background && !options.wakeMcp
  const runtime = wakeOnly ? null : await createSelfhostMcpRuntime(signal, overrides, { interactive: true, sessionId })
  // Native work events bypass the chat visitor's private Room projection.
  const available = (runtime?.tools || []).filter(tool => !options.work || tool.remoteName !== 'room')
  if (options.wakeStateKey) {
    const surface = agentWakeMcpModelSurface(options.wakeDescription ?? currentWakePrompt('gpt').tool_description)
    const tool = surface.tools[0]
    available.push({ name: AGENT_WAKE_SDK_TOOL_NAME, remoteName: tool.name, serverName: surface.name,
      description: tool.description, input_schema: tool.inputSchema, builtIn: true, saveResults: true })
  }
  const tools = new Map<string, SelfhostMcpTool>()
  const groups = new Map<string, GptToolNamespace>()
  const calls = new Set<string>()
  const attempted = new Set<string>()
  for (const tool of available) {
    const name = id('mcp', tool.name)
    const namespace = id('server', tool.serverName)
    const group = groups.get(namespace) || {
      type: 'namespace', name: namespace, description: `MCP · ${tool.serverName}`, tools: [],
    }
    // Descriptions carry the configured tool name so the model can select it by name.
    group.tools.push({ type: 'function', name, description: `${tool.remoteName} — ${tool.description || ''}`,
      parameters: tool.input_schema, strict: false })
    groups.set(namespace, group)
    tools.set(name, tool)
  }
  // A disabled wake may reuse descriptions for prefix stability, never executors.
  const namespaces = [...groups.values()]
  if (wakeOnly) {
    namespaces.unshift(...await wakeDefinitions(key, overrides))
  } else if (!options.background && !options.work) {
    snapshots.delete(key)
    if (runtime?.configDigest && runtime.tools.length) {
      const json = JSON.stringify(namespaces.filter(group => group.name !== id('server', AGENT_WAKE_SERVER_NAME)))
      if (Buffer.byteLength(json) <= 512 * 1024) {
        if (snapshots.size >= 32) snapshots.delete(snapshots.keys().next().value!)
        snapshots.set(key, { digest: runtime.configDigest, expires: Date.now() + 55 * 60_000, json })
      }
    }
  }
  return {
    namespaces,
    hasRoom: available.some(tool => tool.remoteName === 'room'),
    roomEnabled: available.some(tool => tool.remoteName === 'room' && tool.roomAllowed),
    warnings: runtime?.warnings || [],
    close: async () => runtime?.close(),
    async execute(items: GptToolItem[], emit: (tool: CcToolEvent, room: boolean) => void, activeRoom: () => string | null): Promise<GptToolItem[]> {
      const pending = items.filter(item => item.type === 'function_call')
      const batch = new Set<string>()
      for (const call of pending) {
        const callId = call.call_id
        if (typeof callId !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(callId)) {
          throw new GptTransportError('invalid_tool_call', 'GPT 工具调用标识无效')
        }
        if (batch.has(callId) || calls.has(callId)) {
          throw new GptTransportError('duplicate_tool_call', 'GPT 重复发送了同一个工具调用，已停止执行')
        }
        batch.add(callId)
      }
      const outputs: GptToolItem[] = []
      for (const call of pending) {
        signal.throwIfAborted()
        const callId = call.call_id as string
        calls.add(callId)
        const tool = typeof call.name === 'string' ? tools.get(call.name) : undefined
        const validNamespace = tool && (call.namespace === undefined || call.namespace === id('server', tool.serverName))
        const args = typeof call.arguments === 'string' ? call.arguments : ''
        let input: Record<string, unknown> | undefined
        const overCallLimit = calls.size > MAX_CALLS
        if (!overCallLimit && args && Buffer.byteLength(args) <= ARGUMENT_BYTES) {
          try {
            const parsed: unknown = JSON.parse(args)
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)
              && Buffer.byteLength(JSON.stringify(parsed)) <= ARGUMENT_BYTES) input = parsed as Record<string, unknown>
          } catch { /* Report malformed arguments through the existing tool card. */ }
        }
        const room = tool?.remoteName === 'room'
        const currentRoom = activeRoom()
        if (room && currentRoom && input && !input.room_id && ['write', 'leave', 'read', 'open'].includes(String(input.action))) {
          input.room_id = currentRoom
        }
        // Only the public action and its target belong on an open card or approval prompt.
        if (room && input?.action === 'open') {
          input = { action: 'open', ...(typeof input.room_id === 'string' ? { room_id: input.room_id } : {}),
            ...(typeof input.lock_until === 'string' ? { lock_until: input.lock_until } : {}) }
        }
        const event: CcToolEvent = {
          id: callId, name: tool?.name || '未知 MCP 工具', input: validNamespace ? input : undefined, status: 'running', startedAt: Date.now(),
        }
        emit(event, room)
        let result: string | undefined
        let error: string | undefined
        let status: CcToolEvent['status'] = 'denied'
        if (overCallLimit) error = '本轮工具调用已达上限，未执行。'
        else if (!tool || !validNamespace) error = '此 MCP 工具未启用或不属于当前服务，未执行。'
        else if (!input) error = 'MCP 工具参数无效或过大，未执行。'
        else if (options.wakeStateKey && tool.name === AGENT_WAKE_SDK_TOOL_NAME) {
          const reply = executeAgentWakeTool(options.wakeStateKey, input)
          status = reply.isError ? 'error' : 'completed'
          if (reply.isError) error = reply.content[0].text
          else result = reply.content[0].text
        } else if (runtime) {
          const key = canonicalJson({ name: tool.name, input })
          if (attempted.has(key) && !(room && ['list', 'read', 'leave'].includes(String(input.action)))) error = '本轮已经处理过同一个操作，未重复执行。'
          else {
            attempted.add(key)
            const permission = await livePermission(runtime, sessionId, tool, signal)
            signal.throwIfAborted()
            let allowed = permission === 'allow'
            if (options.background && allowed) {
              const latest = await getAgentWakeSchedule(sessionId, GPT_ENGINE, { signal })
              allowed = latest.ok && latest.schedule?.wake_mcp_enabled === true && latest.schedule.wake_enabled !== false
            }
            if (permission === 'ask' && !options.background && activeRoom() === null) {
              const decision = await ask(sessionId, tool.name, JSON.stringify(input, null, 2), signal)
              if (decision.behavior === 'deny') error = decision.message
              else allowed = await livePermission(runtime, sessionId, tool, signal) !== 'deny'
            }
            signal.throwIfAborted()
            if (allowed) {
              const reply = await runtime.callTool({ name: tool.name, input }, signal)
              if (signal.aborted) {
                emit({ ...event, status: 'error', error: '本轮已停止，工具执行状态可能需要核对。' }, room)
                signal.throwIfAborted()
              }
              status = reply.isError ? 'error' : 'completed'
              if (reply.isError) error = reply.text
              else result = reply.text
            } else error ||= '此 MCP 工具当前未获授权，未执行。'
          }
        }
        if (room && result) {
          result = roomResultText(result)
          if (input?.action === 'open' && result.startsWith('房间已打开')) {
            result += await roomFileList(/^房间已打开 \[(room_[a-zA-Z0-9]+)\]/.exec(result)?.[1] || '')
          }
        }
        const output = resultText(error || result || '工具完成。')
        emit({ ...event, status, durationMs: Date.now() - event.startedAt!,
          ...(error ? { error: output } : { result: room && input?.action === 'open' ? result : output }) }, room)
        outputs.push({ type: 'function_call_output', call_id: callId, output })
      }
      return outputs
    },
  }
}
