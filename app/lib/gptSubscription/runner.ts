import 'server-only'
import { createHash, randomUUID } from 'node:crypto'
import type { CcProcessEvent, CcToolEvent } from '@/app/cc/types'
import { getPersona } from '../havenPersonas'
import { recallForPrompt } from '../havenRecall'
import { estimateTextTokens, splitRecallModules } from '../recallDisplay'
import { resolveRecallEnabled } from '../recallMode'
import { beginAgentWakeRun, getAgentWakeSchedule, getConversationSession, getTurnByRequestId, listAllTurns, patchConversationSessionState,
  recordTurnStrict, type HavenTurn, type StrictRecordTurnInput } from '../havenTurns'
import { type BackgroundWakeInput, type BackgroundWakeResult } from '../cc/backgroundWakeTurn'
import { AGENT_WAKE_QUIET_MARKER, beginAgentWakeTurn, endAgentWakeTurn, parseAgentWakeNoop, parseAgentWakeQuiet,
  type AgentWakeDecision } from '../cc/agentWakeTool'
import { currentWakePrompt, refreshAgentWakePromptConfig } from '../cc/agentWakePrompt'
import { buildDisplaySegments } from '../cc/displaySegments'
import { appendTextProcess, appendThinkingProcess, closeThinkingProcess, enterRoom, leaveRoom, newTurnBucket } from '../cc/processCollector'
import { sealRoomVisits } from '../cc/room'
import { loadRollingWindowAppend, withRollingRoomDoors } from '../cc/windowPrompt'
import { createTurnBroadcast, finishTurn, publishTurn, turnStream, type TurnBroadcast } from '../cc/turnBroadcast'
import { drainRejection, trackDrainWork } from '../serverDrain'
import { buildGptContext } from './context'
import { getGptModelCapabilities } from './modelCapabilities'
import { fetchAttachmentResponse, resolveAttachments } from '../havenAttachments'
import { RAW_VOICE, VOICE_MODEL, WAV_LIMIT } from '../voice'
import { attachSend, detachSend, type CcSend } from '../ccChannel'
import { buildGptAudit, gptModelBodyHash } from './audit'
import { GPT_TOOL_STEPS, openGptTools } from './tools'
import { checkGptInputSize, GPT_REQUEST_BYTES, controlGptRequest, GptTransportError, streamGpt, voiceContent, type GptModelInput } from './transport'
import { GPT_ENGINE, gptError, type GptDone, type GptError, type GptEventMap, type GptRequest, type GptUsage } from './contract'

export const GPT_TURN_TIMEOUT_MS = 9 * 60_000
const HAVEN_RAW_CHAR_LIMIT = 200_000
type Job = {
  request: GptRequest; fingerprint: string; turn: TurnBroadcast; owner: string
  abort: AbortController; finishWork: () => void; draft?: StrictRecordTurnInput
  generationError?: GptError; done?: GptDone; admitted: boolean; wake?: BackgroundWakeInput
}
const root = globalThis as typeof globalThis & { __ob2_gpt_jobs?: Map<string, Job> }
const jobs = root.__ob2_gpt_jobs ||= new Map<string, Job>()

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable)
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value)
    .filter(([, v]) => v !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, stable(v)]))
  return value
}
export function requestFingerprint(request: GptRequest) {
  // Include all behavior-affecting explicit choices; absent choices stay absent on retry.
  return createHash('sha256').update(JSON.stringify(stable({ ...request, mode: 'chat',
    attachment_ids: request.attachment_ids?.length ? request.attachment_ids : undefined }))).digest('hex')
}
function raw(turn: HavenTurn): Record<string, unknown> {
  try { return JSON.parse(turn.raw_json || '{}') } catch { return {} }
}
function send<K extends keyof GptEventMap>(job: Job, event: K, value: GptEventMap[K]) { publishTurn(job.turn, event, value) }
function errorResponse(error: GptError, status = 409) { return Response.json({ ok: false, error }, { status }) }
function matches(turn: HavenTurn, job: Job) {
  return turn.source === GPT_ENGINE && turn.session_id === job.request.session_id
    && turn.persona_id === job.request.persona_id && raw(turn).gpt_request_fingerprint === job.fingerprint
}
function replay(job: Job, turn: HavenTurn) {
  const stored = raw(turn)
  send(job, 'start', { session_id: job.request.session_id, request_id: job.request.request_id, at: job.turn.startedAt, idempotent_replay: true })
  send(job, 'init', { engine: GPT_ENGINE, model: turn.model, session_id: turn.session_id, request_id: job.request.request_id })
  replayProcess(job, stored, turn.assistant_text)
  replayDone(job, turn, stored)
}
function replayProcess(job: Job, stored: Record<string, unknown>, assistantText: string) {
  if (stored.recall && typeof stored.recall === 'object') {
    const recall = stored.recall as GptEventMap['recall'] & { additional_context?: string }
    const modules = recall.modules ?? splitRecallModules(recall.additional_context || '', recall.card_count)
    send(job, 'recall', { ...recall, modules })
  }
  const tools = new Map((Array.isArray(stored.tools) ? stored.tools as CcToolEvent[] : []).map(tool => [tool.id, tool]))
  if (Array.isArray(stored.process) && stored.process.length) {
    let replayedText = false
    for (const event of stored.process as CcProcessEvent[]) {
      if (event.type === 'thinking') send(job, 'thinking', {
        id: event.id, text: event.text, startedAt: event.startedAt ?? job.turn.startedAt, durationMs: event.durationMs,
      })
      if (event.type === 'text') {
        send(job, 'delta', { id: event.id, text: event.text })
        replayedText = true
      }
      if (event.type === 'room') send(job, 'room_leave', event)
      if (event.type === 'tool') send(job, 'tool', tools.get(event.tool.id) || event.tool)
    }
    if (!replayedText && assistantText) send(job, 'delta', { id: 'text-0', text: assistantText })
  } else if (assistantText) send(job, 'delta', { id: 'text-0', text: assistantText })
}
function replayDone(job: Job, turn: HavenTurn, stored: Record<string, unknown>) {
  const outcome = stored.outcome === 'completed' ? 'completed' : stored.outcome === 'cancelled' ? 'cancelled' : 'failed'
  if (stored.generation_error) send(job, 'error', { ...stored.generation_error as GptError, partial_saved: true })
  const done: GptDone = { request_id: job.request.request_id, turn_id: turn.id, round_id: turn.round_id,
    user_message_id: turn.user_message_id || '', assistant_message_id: turn.assistant_message_id || '',
    idempotent_replay: true, engine: GPT_ENGINE, model: turn.model,
    usage: stored.usage as GptDone['usage'] || null, interrupted: outcome !== 'completed', outcome, elapsed_ms: 0 }
  job.done = done; send(job, 'done', done)
}

async function persist(job: Job) {
  const request = job.request
  const result = await recordTurnStrict(job.draft!)
  if (!result.ok || !result.stored) {
    // Never mark generated output as successfully saved on an ambiguous network result.
    const unknown = result.httpStatus == null
    send(job, 'error', { ...gptError(request.request_id, result.code || (unknown ? 'persistence_unknown' : 'persistence_failed'),
      result.error || '回复已生成，但无法确认保存结果，请用同一发送标识重试', 'persistence', true),
    http_status: result.httpStatus, persistence_unknown: unknown, generated_not_saved: !unknown,
    expected_last_round_id: request.expected_last_round_id,
    actual_last_round_id: typeof result.details.actual_last_round_id === 'number' ? result.details.actual_last_round_id : undefined })
    return
  }
  const payload = job.draft!.raw
  const saved = (typeof payload === 'string' ? JSON.parse(payload) : payload) as Record<string, unknown>
  const outcome = saved.outcome as GptDone['outcome']
  if (job.generationError) send(job, 'error', { ...job.generationError, partial_saved: true })
  const done: GptDone = { request_id: request.request_id, turn_id: result.turnId, round_id: result.roundId,
    user_message_id: result.userMessageId, assistant_message_id: result.assistantMessageId,
    idempotent_replay: result.idempotentReplay, engine: GPT_ENGINE, model: job.draft!.model!,
    usage: saved.usage as GptDone['usage'], interrupted: outcome !== 'completed', outcome,
    elapsed_ms: Date.now() - job.turn.startedAt }
  job.done = done; send(job, 'done', done)
}

async function finish(job: Job) {
  if (job.admitted) {
    // Finish failure cannot turn a saved message into a failed message. Receipt remains fail-closed.
    await controlGptRequest({ action: 'finish', request_id: job.request.request_id,
      session_id: job.request.session_id, owner: job.owner }).catch(() => {})
  }
  finishTurn(job.turn); job.finishWork()
  // Keep drafts only as long as the shared event replay buffer (two minutes).
  const timer = setTimeout(() => { if (jobs.get(job.request.session_id) === job) jobs.delete(job.request.session_id) }, 120_000)
  timer.unref?.()
}

function generationFailure(job: Job, error: unknown, hasImage: boolean): GptError {
  if (job.abort.signal.aborted) return gptError(job.request.request_id, 'cancelled', '生成已停止', 'generation')
  if (error instanceof GptTransportError) return { ...gptError(job.request.request_id, error.code,
    hasImage && ['invalid_image', 'invalid_image_format', 'image_too_large', 'subscription_sharing_unsupported_capability'].includes(error.code)
      ? '当前模型拒绝了这次输入。请尝试换一张图片或选择支持图片的模型。'
      : error.message, 'generation', error.retryable), action: error.action, http_status: error.status,
    official_request_id: error.officialRequestId }
  return gptError(job.request.request_id, 'gpt_generation_failed', 'GPT 回复中断，已有文字会保留，请重试', 'generation', true)
}

function addUsage(previous: GptUsage | null, current: GptUsage | null): GptUsage | null {
  if (!previous || !current) return null
  const sum = (key: keyof GptUsage) => {
    const left = previous[key], right = current[key]
    return left === null || right === null ? null : left + right
  }
  return { input_tokens: sum('input_tokens'), output_tokens: sum('output_tokens'), total_tokens: sum('total_tokens'),
    cached_tokens: sum('cached_tokens'), reasoning_tokens: sum('reasoning_tokens') }
}

// null denotes the outgoing message. Only load images belonging to the selected GPT history.
async function resolveGptImages(request: GptRequest, history: HavenTurn[], signal: AbortSignal) {
  const images = new Map<number | null, string[]>()
  let bytes = 0
  async function load(ids: string[], turn?: HavenTurn) {
    if (!ids.length) return
    signal.throwIfAborted()
    const resolved = await resolveAttachments(ids, request.session_id, turn?.attachments)
      .catch(() => { throw gptError(request.request_id, 'attachment_unavailable',
        turn ? '无法读取历史图片，请清除失效附件或换窗继续' : '无法读取所选图片，请移除后重新选图') })
    const urls = ids.map((id, index) => {
      const item = resolved[index]
      if (item?.id !== id || item.kind !== 'image' || !item.base64 || Buffer.byteLength(item.base64, 'base64') > 2 * 1024 * 1024) {
        throw gptError(request.request_id, 'attachment_invalid', 'GPT 只支持压缩后每张不超过 2 MB 的 JPEG、PNG 或 WebP 图片')
      }
      const url = `data:${item.mime_type};base64,${item.base64}`
      bytes += url.length
      if (bytes >= GPT_REQUEST_BYTES - 1024) {
        throw gptError(request.request_id, 'attachment_context_limit', '图片超过发送上限，请减少图片或换窗继续。')
      }
      return url
    })
    images.set(turn?.round_id ?? null, urls)
  }
  await load(request.attachment_ids || [])
  for (const turn of history) {
    if (turn.source !== GPT_ENGINE) continue
    const ids = turn.attachments?.filter(item => item.kind === 'image' && !item.cleared).map(item => item.id)
    if (ids?.length) await load(ids, turn)
  }
  return images
}

async function resolveNativeVoice(request: GptRequest, model: string) {
  const voiceId = /^voice-([0-9a-f]{32})$/.exec(request.request_id)?.[1]
  if (!voiceId || request.text !== RAW_VOICE) return
  if (model !== VOICE_MODEL || request.attachment_ids?.length) {
    throw gptError(request.request_id, 'attachment_invalid', '直发原声只支持 Astra 6.3 闲聊窗，不可混发图片')
  }
  const response = await fetchAttachmentResponse(voiceId, request.session_id)
  if (!response.ok || response.headers.get('x-ombre-attachment-kind') !== 'voice' || response.headers.get('content-type') !== 'audio/wav') {
    throw gptError(request.request_id, 'attachment_unavailable', '原声不可用，本轮未发送')
  }
  const bytes = await response.arrayBuffer()
  if (!bytes.byteLength || bytes.byteLength > WAV_LIMIT) throw gptError(request.request_id, 'attachment_invalid', '录音长度无效')
  return bytes
}

async function generate(job: Job, prepared: {
  session: NonNullable<Awaited<ReturnType<typeof getConversationSession>>['session']>
  persona: NonNullable<Awaited<ReturnType<typeof getPersona>>['persona']>
  history: HavenTurn[]; exclusions: string[]; rollingAppend: string; model: string
  images?: Parameters<typeof buildGptContext>[0]['images']
  voice?: ArrayBuffer
}) {
  const request = job.request
  let text = ''
  let usage: GptDone['usage'] = null
  let responseId: string | undefined
  let officialRequestId: string | undefined
  let outcome: GptDone['outcome'] = 'failed'
  let completedAt: string | undefined
  let startedModel = false
  const preparedAt = performance.now()
  const preflightMs = Math.max(0, Date.now() - job.turn.startedAt)
  let toolsAt = 0, toolsReadyAt = 0, catalogMs = 0, modelAt = 0
  let stepsBeforeText = 0
  let recallData: Record<string, unknown> = {}
  let context: Record<string, unknown> = {}
  let runtimeContext: string | undefined
  let toolRuntime: Awaited<ReturnType<typeof openGptTools>> | undefined
  let wakeStateKey: string | undefined
  let wakeOps: AgentWakeDecision[] = []
  let sampleSilence = false
  const toolEvents = new Map<string, CcToolEvent>()
  const bucket = newTurnBucket()
  const process: CcProcessEvent[] = []
  bucket.processEvents = process
  const room = bucket.room
  const exitRoom = () => {
    const door = leaveRoom(bucket, request.session_id, request.request_id, job.wake ? 'agent_wake' : 'chat')
    if (door) send(job, 'room_leave', door)
  }
  // Hold the adjacent summary until the first public delta or tool. Replay buffers
  // cannot retract bytes already delivered to a browser.
  let pendingSummary = ''
  const flushSummary = () => {
    if (pendingSummary) {
      const text = pendingSummary
      pendingSummary = ''
      recordThinking(text)
    }
  }
  let outputBytes = 0
  let stepStart = 0
  let summaryBytes = 0
  const showThinking = (text: string) => {
    if (!text || job.wake) return
    summaryBytes += Buffer.byteLength(text)
    if (summaryBytes > 128 * 1024) return // Never sacrifice the answer for a long summary.
    if (room.active) { appendThinkingProcess(bucket, text); return }
    if (toolRuntime?.hasRoom) { pendingSummary += text; return }
    recordThinking(text)
  }
  const recordThinking = (text: string) => {
    const last = process.at(-1)
    const current = last?.type === 'thinking' && last.durationMs == null
      ? last : { type: 'thinking' as const, id: `thinking-${process.length}`, startedAt: stepStart, text: '' }
    if (last !== current) process.push(current)
    current.text += text
    send(job, 'thinking', { id: current.id, startedAt: stepStart, text })
  }
  const finishThinking = () => {
    if (room.active) { closeThinkingProcess(bucket, Date.now()); return }
    flushSummary()
    const last = process.at(-1)
    if (last?.type !== 'thinking' || last.durationMs != null) return
    last.durationMs = Math.max(0, Date.now() - stepStart)
    send(job, 'thinking', { id: last.id, startedAt: stepStart, text: '', durationMs: last.durationMs })
  }
  const forwardPermission: CcSend = (event, value) => {
    if (room.active) return
    if (event === 'permission') send(job, event, value as GptEventMap['permission'])
    if (event === 'permission_resolved') send(job, event, value as GptEventMap['permission_resolved'])
  }
  const showTool = (tool: CcToolEvent, isRoom = false) => {
    const input = (tool.input || {}) as Record<string, unknown>
    const action = isRoom ? input.action : undefined
    if (tool.status === 'running') {
      if (action === 'open' || (isRoom && room.active && room.roomId && (action === 'enter'
        || (input.room_id && input.room_id !== room.roomId)))) exitRoom()
      if (isRoom && action !== 'open' && !room.active) {
        const { id, enteredAt, retractIds } = enterRoom(bucket, { room_id: input.room_id, title: action === 'enter' ? input.title : '' })
        send(job, 'room_enter', { id, enteredAt, retractIds })
        if (pendingSummary) { appendThinkingProcess(bucket, pendingSummary); pendingSummary = '' }
      }
      finishThinking()
    }
    if (room.active) {
      if (tool.status === 'running') {
        room.toolEvents.push(tool)
        room.process.push({ type: 'tool', id: 'process-' + tool.id, tool })
      } else {
        const started = room.toolEvents.find(item => item.id === tool.id)
        if (started) Object.assign(started, tool)
        if (isRoom && action !== 'list' && tool.result) {
          const header = tool.result.split('\n', 1)[0]
          const match = /^(?:进门|出门|房间|写入) \[(room_[a-zA-Z0-9]+)\] ([^·]*)/.exec(header)
          if (match) {
            room.roomId = match[1]
            if (action !== 'write') room.roomTitle = match[2].trim()
          }
          room.lockUntil = header.includes('锁已清除') ? '' : /锁至 ([0-9T:+.-]+)/.exec(header)?.[1] || room.lockUntil
        }
        if (action === 'leave') exitRoom()
      }
      return
    }
    toolEvents.set(tool.id, tool)
    if (tool.status === 'running') {
      process.push({ type: 'tool', id: `process-${tool.id}`, tool })
      send(job, 'tool', tool)
    } else send(job, 'tool_result', { id: tool.id, status: tool.status, result: tool.result,
      error: tool.error, durationMs: tool.durationMs || 0 })
  }
  const showDelta = (delta: string) => {
    if (!delta) return
    finishThinking()
    outputBytes += Buffer.byteLength(delta)
    if (outputBytes > 1024 * 1024) throw new GptTransportError('output_too_large', '回复过长，已停止并保留已有内容')
    if (room.active) { appendTextProcess(bucket, delta); return }
    if (!job.wake && !text && delta) {
      const first = performance.now()
      // Durations only. No request, session, account or content in diagnostics.
      console.info('[gpt-first-text]', {
        preflightMs, beforeToolsMs: Math.round(toolsAt - preparedAt),
        toolsMs: Math.round(toolsReadyAt - toolsAt), catalogMs,
        preparationMs: Math.round(modelAt - preparedAt),
        streamToTextMs: Math.round(first - modelAt), stepsBeforeText,
        totalMs: preflightMs + Math.round(first - preparedAt),
      })
    }
    text += delta
    const last = process.at(-1)
    if (last?.type === 'text') last.text += delta
    else process.push({ type: 'text', id: `text-${process.length}`, text: delta })
    send(job, 'delta', { id: 'text-0', text: delta })
  }
  const signal = job.abort.signal
  attachSend(request.session_id, forwardPermission)
  try {
    const recall = !job.wake && !prepared.voice && request.text.trim() && resolveRecallEnabled(request.recall, prepared.session.recall_mode, 'chat')
      ? await recallForPrompt(request.text, { sessionId: request.session_id, excludeIds: prepared.exclusions,
        maxChars: 80_000, signal: job.abort.signal }) : null
    const recalledText = recall?.ok ? recall.additionalContext : ''
    recallData = {
      ok: recall?.ok ?? true, injected: Boolean(recalledText), card_count: recall?.cardCount || 0,
      chars: recalledText.length, estimated_tokens: estimateTextTokens(recalledText),
      elapsed_ms: recall?.elapsedMs || 0, domains: recall?.domains || [],
      modules: recalledText ? splitRecallModules(recalledText, recall?.cardCount || 0) : [],
      recalled_ids: recall?.ok ? recall.recalledIds : [], excluded_count: prepared.exclusions.length,
      error: recall?.error || undefined,
    }
    send(job, 'recall', recallData as GptEventMap['recall'])
    recallData.additional_context = recalledText
    const schedule = (await getAgentWakeSchedule(request.session_id, GPT_ENGINE, { signal })).schedule
    signal.throwIfAborted()
    sampleSilence = schedule?.conversation_silence_enabled === true
    if (schedule && (schedule.agent_wake_enabled || schedule.alarms?.length || schedule.followup_at)) {
      wakeStateKey = `gpt:${job.owner}`
      beginAgentWakeTurn(wakeStateKey, job.wake ? 'background' : 'foreground',
        schedule.agent_wake_min_minutes, schedule.agent_wake_enabled, schedule.followup_min_minutes, schedule.alarms, schedule.followup_at)
    }
    if (job.wake || wakeStateKey) await refreshAgentWakePromptConfig('gpt')
    signal.throwIfAborted()
    const wakePrompt = currentWakePrompt('gpt')
    const wakeMcp = schedule?.wake_mcp_enabled === true
    toolsAt = performance.now()
    toolRuntime = await openGptTools(request.session_id, prepared.session.mcp_overrides, signal,
      { background: Boolean(job.wake), wakeStateKey, wakeMcp, wakeDescription: wakePrompt.tool_description, personaId: request.persona_id })
    signal.throwIfAborted()
    toolsReadyAt = performance.now()
    for (const warning of toolRuntime.warnings) {
      const tool = { id: randomUUID(), name: `MCP · ${warning.server}`, status: 'error' as const, error: warning.error }
      showTool({ ...tool, status: 'running' })
      showTool(tool)
    }
    const namespaces = toolRuntime?.namespaces || []
    const catalogAt = performance.now()
    const capabilities = await getGptModelCapabilities(prepared.model, signal)
    catalogMs = Math.round(performance.now() - catalogAt)
    const effort = request.effort ?? prepared.session.gpt_subscription_overrides?.effort ?? ''
    if (effort && !capabilities?.reasoningEfforts?.includes(effort)) {
      throw new GptTransportError('unsupported_effort', '当前模型未确认支持所选力度，请刷新模型列表或选择上游默认力度。')
    }
    if (toolRuntime.roomEnabled) {
      prepared.rollingAppend = await withRollingRoomDoors(prepared.session, request.session_id, prepared.rollingAppend)
    }
    const assembled = buildGptContext({ ...prepared, recall: recalledText, text: request.text,
      mcpEnabled: namespaces.length > 0, wake: Boolean(job.wake), wakeInstructions: wakePrompt.instructions, wakeMcp,
      modelContextLimit: capabilities?.contextWindow, toolDefinitions: namespaces })
    runtimeContext = assembled.auditParts.current_time
    context = assembled.context; send(job, 'context', context)
    const summary = !job.wake && capabilities?.reasoningEfforts?.length
      && (effort || capabilities.defaultReasoningEffort) !== 'none'
    let modelInput: GptModelInput = { model: prepared.model, instructions: assembled.instructions, input: assembled.input,
      ...(summary || effort ? { reasoning: { ...(effort ? { effort } : {}), ...(summary ? { summary: 'auto' as const } : {}) } } : {}),
      ...(namespaces.length ? { tools: namespaces, include: ['reasoning.encrypted_content'] } : {}) }
    if (prepared.voice) {
      const current = assembled.input.at(-1)
      if (current?.role !== 'user' || typeof current.content !== 'string') {
        throw new GptTransportError('attachment_invalid', '原声必须附在当前用户消息上')
      }
      current.content = voiceContent(current.content, prepared.voice)
    }
    if (prepared.images?.size || prepared.voice) checkGptInputSize({ ...modelInput, request_id: request.request_id })
    const audit = await controlGptRequest({ action: 'prepare', request_id: request.request_id,
      session_id: request.session_id, owner: job.owner, snapshot: buildGptAudit(prepared.model, assembled, modelInput) })
    if (!audit.ok) throw new GptTransportError(audit.code || 'audit_persistence_failed', '发送前审计记录未保存，本轮尚未发送', true)
    job.abort.signal.throwIfAborted()
    startedModel = true
    modelAt = performance.now()
    for (let step = 0; ; step++) {
      signal.throwIfAborted()
      stepsBeforeText = step
      stepStart = Date.now()
      const result = await streamGpt({ ...modelInput, request_id: request.request_id, ...(step ? { step } : {}) },
        signal, showDelta, showThinking)
      if (!result.continuation) finishThinking()
      usage = step ? addUsage(usage, result.usage) : result.usage
      // Cost usage sums tool steps; context occupancy describes only this model call.
      context = { ...context, input_tokens_actual: result.usage?.input_tokens ?? null,
        output_tokens_actual: result.usage?.output_tokens ?? null }
      responseId = result.responseId; officialRequestId = result.requestId
      if (!result.continuation) break
      if (!toolRuntime) throw new GptTransportError('tool_unavailable', '本轮没有可执行的 MCP 工具')
      if (step >= GPT_TOOL_STEPS) throw new GptTransportError('tool_limit', '本轮已达到 MCP 工具续接上限')
      const outputs = await toolRuntime.execute(result.continuation, showTool, () => room.active ? room.roomId : null)
      modelInput = { ...modelInput, input: [...modelInput.input, ...result.continuation, ...outputs],
        ...(step + 1 === GPT_TOOL_STEPS ? { tool_choice: 'none' } : {}) }
      signal.throwIfAborted()
      const next = await controlGptRequest({ action: 'prepare-tool-step', request_id: request.request_id,
        session_id: request.session_id, owner: job.owner, step: step + 1, body_hash: gptModelBodyHash(modelInput) })
      if (!next.ok) throw new GptTransportError(next.code || 'audit_persistence_failed', '工具结果已取得，但 GPT 无法继续本轮')
    }
    outcome = 'completed'
    completedAt = new Date().toISOString()
    send(job, 'context', context)
    send(job, 'usage', { usage })
  } catch (error) {
    finishThinking()
    job.generationError = generationFailure(job, error, Boolean(prepared.images?.size))
    if (room.active || room.visits.length) job.generationError.message = '本轮中断，房间过程不会显示在聊天中。'
    outcome = job.abort.signal.aborted ? 'cancelled' : 'failed'
    if (!startedModel || job.wake) { send(job, 'error', job.generationError); return }
  } finally {
    if (room.active) {
      for (const item of room.toolEvents) {
        if (item.status === 'running') Object.assign(item, { status: 'error', error: '本轮中断，执行状态未知。' })
      }
      exitRoom()
    }
    // A list-only call has no room to attach a visit to. Never pick an arbitrary door.
    room.visits = room.visits.filter(visit => Boolean(visit.room_id))
    await sealRoomVisits(bucket)
    for (const tool of toolEvents.values()) {
      if (tool.status === 'running') showTool({ ...tool, status: 'denied', error: '本轮中断，工具未执行。' })
    }
    detachSend(request.session_id, forwardPermission)
    if (wakeStateKey) wakeOps = endAgentWakeTurn(wakeStateKey)
    await toolRuntime?.close().catch(() => {})
  }
  if (job.wake && job.abort.signal.aborted) return
  const noop = job.wake ? parseAgentWakeNoop(text) : null
  const quiet = job.wake && !noop ? parseAgentWakeQuiet(text) : null
  const hasQuietMarker = Boolean(job.wake && text.trimStart().startsWith(AGENT_WAKE_QUIET_MARKER))
  const visibleText = noop ? '' : hasQuietMarker ? quiet?.text || '' : text
  const savedTools = [...toolEvents.values()]
  const savedProcess = (job.wake ? process.filter(event => event.type === 'tool' || event.type === 'room') : process).map(event => event.type === 'tool'
    ? { ...event, tool: { id: event.tool.id } } : event)
  const saveProcess = savedTools.length > 0 || savedProcess.some(event => event.type === 'thinking' || event.type === 'room')
  const rawRecord = { version: 1, engine: GPT_ENGINE, model: prepared.model, request_id: request.request_id,
    gpt_request_fingerprint: job.fingerprint, rolling_context_revision: prepared.session.context_revision,
    gpt_runtime_context: runtimeContext,
    ...(request.attachment_ids?.length ? { gpt_attachment_ids: request.attachment_ids } : {}),
    outcome, stop_reason: outcome, usage, response_id: responseId, official_request_id: officialRequestId,
    ...(noop ? { gpt_noop_history: true } : {}),
    display_segments: job.wake ? buildDisplaySegments(visibleText) : undefined,
    recall: recallData, context, generation_error: job.generationError,
    ...(saveProcess ? { tools: savedTools, process: savedProcess } : {}) }
  let rawPayload: typeof rawRecord | string = rawRecord
  if (saveProcess) {
    // Haven accepts pre-serialized JSON and replaces raw records beyond its character limit with a stub.
    rawPayload = JSON.stringify(rawRecord)
    if (rawPayload.length > HAVEN_RAW_CHAR_LIMIT) {
      // Drop duplicated display data first. The complete reply is stored separately as assistant_text.
      const compact = { ...rawRecord, display_segments: undefined,
        process: savedProcess.filter(event => event.type === 'tool' || event.type === 'room'), recall: { ...recallData, modules: undefined } }
      rawPayload = JSON.stringify(compact)
      if (rawPayload.length > HAVEN_RAW_CHAR_LIMIT) {
        // Preserve tool results if the serialized recall text would still overflow the record.
        rawPayload = JSON.stringify({ ...compact, recall: { ...compact.recall, additional_context: undefined } })
      }
    }
  }
  job.draft = {
    sessionId: request.session_id, requestId: request.request_id, personaId: request.persona_id,
    expectedLastRoundId: request.expected_last_round_id, userText: job.wake ? '' : request.text, assistantText: visibleText,
    attachmentIds: request.attachment_ids,
    model: prepared.model, source: GPT_ENGINE, client: `ob2-gpt/${request.persona_id}`, route: '/api/cc-chat-gpt',
    ...(job.wake ? {
      turnKind: 'agent_wake' as const,
      laneId: GPT_ENGINE,
      agentWakeUpdate: {
        model_activity_at: completedAt,
        cache_refresh_at: completedAt,
        wake_cause: job.wake.cause,
        wake_ops: wakeOps,
        agent_wake: {
          wake_id: request.request_id, cause: job.wake.cause, at: job.wake.at,
          status: noop?.status || '', ...(!noop ? { delivery: quiet ? 'quiet' : 'loud' } : {}),
        },
      },
      signal: job.abort.signal,
    } : outcome === 'completed' ? {
      laneId: GPT_ENGINE,
      agentWakeUpdate: {
        model_activity_at: completedAt,
        cache_refresh_at: completedAt,
        arm_long_silence: Boolean(text.trim()),
        sample_silence: sampleSilence,
        wake_ops: wakeOps,
      },
    } : {}),
    recalledBucketIds: recallData.recalled_ids as string[] || [], timeoutMs: 30_000,
    raw: rawPayload,
  }
  await persist(job)
}

export async function startGptTurn(request: GptRequest, signal: AbortSignal): Promise<Response> {
  const fingerprint = requestFingerprint(request)
  const previous = jobs.get(request.session_id)
  if (previous && previous.request.request_id === request.request_id) {
    if (previous.fingerprint !== fingerprint) return errorResponse(gptError(request.request_id, 'request_id_reused', '同一发送标识不能用于不同内容'))
    if (!previous.turn.done || previous.done) {
      if (previous.turn.truncated) return errorResponse(gptError(request.request_id, 'stream_buffer_lost', '实时缓冲已超限，请等待保存后重新读取历史'))
      return turnStream(previous.turn, signal)
    }
    // Persistence retry reuses generated text, never the model.
    if (previous.draft) return retryPersistence(previous, signal)
  }
  if (previous && !previous.turn.done) return errorResponse(gptError(request.request_id, 'conversation_busy', '这个窗口正在生成，请接回或停止当前回复'))
  if (previous?.draft && !previous.done) return errorResponse(gptError(request.request_id, 'persistence_pending', '上一条回复尚未确认保存，请先核对或重试保存'))
  const rejected = drainRejection(request.session_id)
  if (rejected) return rejected
  const abort = new AbortController()
  const turn = createTurnBroadcast({ engine: GPT_ENGINE, requestId: request.request_id, sessionId: request.session_id,
    userText: request.text, attachmentIds: request.attachment_ids || [], startedAt: Date.now() }, async () => { abort.abort() })
  if (!turn) return errorResponse(gptError(request.request_id, 'conversation_busy', '这个窗口已有进行中的回复'))
  turn.controller.signal.addEventListener('abort', () => abort.abort(), { once: true })
  const job: Job = { request, fingerprint, turn, owner: randomUUID().replaceAll('-', ''), abort,
    finishWork: trackDrainWork({ sessionId: request.session_id, requestId: request.request_id, stop: () => abort.abort() }), admitted: false }
  jobs.set(request.session_id, job)
  const timer = setTimeout(() => abort.abort(), GPT_TURN_TIMEOUT_MS); timer.unref?.()
  let handedOff = false
  try {
    const saved = await getTurnByRequestId(request.request_id, { signal: abort.signal })
    if (!saved.ok) throw gptError(request.request_id, 'haven_read_failed', '无法核对已保存记录，请稍后重试', 'preflight', true)
    if (saved.found && saved.turn) {
      if (!matches(saved.turn, job)) throw gptError(request.request_id, 'request_id_reused', '同一发送标识已用于其他消息')
      replay(job, saved.turn)
      return turnStream(turn, signal)
    }
    const [sessionResult, history, persona] = await Promise.all([
      getConversationSession(request.session_id, { includeBucketExclusions: true, includeContextDays: true, signal: abort.signal }),
      listAllTurns(request.session_id, { includeRaw: true, signal: abort.signal }),
      getPersona(request.persona_id, { signal: abort.signal }),
    ])
    if (!sessionResult.ok || !history.ok || !persona.ok || !persona.persona) throw gptError(request.request_id, 'haven_context_failed', '读取窗口、人设或历史失败，请稍后重试', 'preflight', true)
    const old = sessionResult.session
    if (old?.persona_id && old.persona_id !== request.persona_id) throw gptError(request.request_id, 'conversation_persona_conflict', '这个窗口属于另一个协作者')
    if (old?.deleted_at) throw gptError(request.request_id, 'conversation_deleted', '这个窗口已删除')
    const actual = history.turns.at(-1)?.round_id || 0
    if (actual !== request.expected_last_round_id) throw { ...gptError(request.request_id, 'conversation_conflict', '另一端产生了新消息，请刷新后重试'),
      expected_last_round_id: request.expected_last_round_id, actual_last_round_id: actual }
    const model = request.model || old?.gpt_subscription_overrides?.model || ''
    if (!model) throw gptError(request.request_id, 'model_not_configured', '请先选择 GPT 模型')
    const initialized = await patchConversationSessionState({ sessionId: request.session_id, personaId: request.persona_id,
      localEnginePreference: GPT_ENGINE,
      gptSubscriptionOverrides: { model, ...(request.effort !== undefined
        ? { effort: request.effort } : old?.gpt_subscription_overrides?.effort
          ? { effort: old.gpt_subscription_overrides.effort } : {}) }, mode: 'chat',
      dailyReviewEnabled: request.include_daily_review ?? old?.daily_review_enabled ?? false,
      initializeDailyReviewSnapshot: request.include_daily_review ?? old?.daily_review_enabled ?? false,
      handoffSnapshot: request.handoff_snapshot, expectedStateVersion: old?.state_version ?? 0 })
    if (!initialized.ok || !initialized.session) throw gptError(request.request_id, 'haven_session_failed', '窗口设置已变化或无法保存，请刷新后重试', 'preflight', true)
    const session = initialized.session
    const rolling = session.rolling_context.strategy === 'daily_rolling'
      ? await loadRollingWindowAppend(request.session_id, session, sessionResult.contextDays, { includeRooms: false, loadedTurns: history.turns })
      : { content: '', history: history.turns, pinnedBucketIds: [] }
    // Session/rolling preparation failures must not consume non-repeatable admission.
    // Keep admission immediately before handing off generation; an admitted request
    // still cannot repeat a model call, including after a process restart.
    if (request.attachment_ids?.length && history.turns.some(turn =>
      turn.attachments?.some(item => request.attachment_ids?.includes(item.id)))) {
      throw gptError(request.request_id, 'attachment_already_sent', '该图片已发送过，请重新选图')
    }
    const images = await resolveGptImages(request, rolling.history, job.abort.signal)
    const voice = await resolveNativeVoice(request, model)
    job.abort.signal.throwIfAborted()
    const claim = await controlGptRequest({ action: 'claim', request_id: request.request_id, session_id: request.session_id,
      fingerprint, owner: job.owner, user_activity: true })
    if (!claim.ok) throw gptError(request.request_id, claim.code || 'request_admission_failed',
      claim.code === 'request_already_admitted' ? '该请求已执行或正在另一实例收尾，请读取历史；不要重复发送' : '这个窗口正在处理另一条消息，请稍后重试')
    job.admitted = true
    send(job, 'start', { session_id: request.session_id, request_id: request.request_id, at: turn.startedAt })
    send(job, 'init', { engine: GPT_ENGINE, model, session_id: request.session_id, request_id: request.request_id })
    handedOff = true
    void generate(job, { session, persona: persona.persona, history: rolling.history, rollingAppend: rolling.content,
      exclusions: [...new Set([...sessionResult.bucketExclusionIds, ...rolling.pinnedBucketIds])], model, images, voice })
      .catch(() => send(job, 'error', { ...gptError(request.request_id, 'persistence_unknown', '无法确认保存结果，请用同一发送标识核对', 'persistence', true), persistence_unknown: true }))
      .finally(async () => { clearTimeout(timer); await finish(job) })
    return turnStream(turn, signal)
  } catch (error) {
    const value = error as GptError
    const payload = value.stage ? value : gptError(request.request_id, 'gpt_preflight_failed', 'GPT 请求准备失败，请稍后重试', 'preflight', true)
    send(job, 'error', payload)
    return errorResponse(payload, payload.retryable ? 502 : payload.code === 'model_not_configured' ? 400 : 409)
  } finally {
    if (!handedOff) { clearTimeout(timer); await finish(job) }
  }
}

async function retryPersistence(previous: Job, signal: AbortSignal) {
  const rejected = drainRejection(previous.request.session_id)
  if (rejected) return rejected
  const turn = createTurnBroadcast({ ...previous.turn, startedAt: Date.now() }, async () => {})
  if (!turn) return errorResponse(gptError(previous.request.request_id, 'conversation_busy', '窗口正在处理另一条消息'))
  const job: Job = { ...previous, turn, finishWork: trackDrainWork({ sessionId: previous.request.session_id,
    requestId: previous.request.request_id }) }
  jobs.set(job.request.session_id, job)
  send(job, 'start', { session_id: job.request.session_id, request_id: job.request.request_id, at: turn.startedAt })
  try {
    const saved = await getTurnByRequestId(job.request.request_id)
    if (saved.ok && saved.found && saved.turn) {
      if (matches(saved.turn, job)) replay(job, saved.turn)
      else send(job, 'error', gptError(job.request.request_id, 'request_id_reused', '发送标识已用于其他消息'))
    } else if (saved.ok) {
      send(job, 'init', { engine: GPT_ENGINE, model: job.draft!.model!, session_id: job.request.session_id, request_id: job.request.request_id })
      const raw = job.draft!.raw
      replayProcess(job, typeof raw === 'string' ? JSON.parse(raw) : raw, job.draft!.assistantText)
      await persist(job)
    } else send(job, 'error', { ...gptError(job.request.request_id, 'persistence_unknown', '无法核对保存结果，请稍后重试', 'persistence', true), persistence_unknown: true })
  } catch {
    send(job, 'error', { ...gptError(job.request.request_id, 'persistence_unknown', '无法确认保存结果，请稍后重试', 'persistence', true), persistence_unknown: true })
  } finally { await finish(job) }
  return turnStream(turn, signal)
}

export async function getGptTurn(sessionId: string, requestId: string, signal: AbortSignal, afterSeq: number) {
  const job = jobs.get(sessionId)
  if (job?.request.request_id === requestId) {
    if (afterSeq > job.turn.seq) return errorResponse(gptError(requestId, 'stream_cursor_invalid', '事件位置不匹配，请重新核对历史'))
    if (job.turn.truncated) return errorResponse(gptError(requestId, 'stream_buffer_lost', '实时缓冲已超限，请等待保存后重新读取历史'))
    return turnStream(job.turn, signal, afterSeq)
  }
  const saved = await getTurnByRequestId(requestId)
  if (!saved.ok) return errorResponse(gptError(requestId, 'haven_read_failed', '无法读取聊天记录', 'preflight', true), 502)
  if (saved.found && saved.turn?.session_id === sessionId && saved.turn.source === GPT_ENGINE) {
    // Snapshot is canonical Haven text, not replayed deltas with a reset sequence.
    return Response.json({ ok: true, status: 'saved', turn: saved.turn })
  }
  const receipt = await controlGptRequest({ action: 'status', request_id: requestId, session_id: sessionId })
  return Response.json({ ok: receipt.ok, status: receipt.status === 'finished' ? 'finished_without_turn' : receipt.status || 'not_found',
    retry_after_ms: receipt.status === 'running' ? 5000 : null }, { status: receipt.ok ? 200 : 409 })
}

export function stopGptTurn(sessionId: string, requestId: string) {
  const job = jobs.get(sessionId)
  if (!job || job.request.request_id !== requestId) return { ok: false, code: 'active_request_not_found' }
  if (!job.turn.done) job.abort.abort()
  return { ok: true, cancel_requested: !job.turn.done, request_id: requestId }
}

export function stopGptBackgroundWake(sessionId: string) {
  const job = jobs.get(sessionId)
  if (job?.wake && !job.turn.done) job.abort.abort()
}

export function gptActiveTurn(sessionId: string) {
  const job = jobs.get(sessionId)
  return job && !job.wake && !job.turn.done ? { request_id: job.request.request_id, user_text: job.request.text,
    engine: GPT_ENGINE, started_at: job.turn.startedAt } : null
}

export async function runGptBackgroundWake(input: BackgroundWakeInput, text: string): Promise<BackgroundWakeResult> {
  const { sessionId, wakeId, leaseOwner } = input
  if (!wakeId || !leaseOwner || input.laneId !== GPT_ENGINE) {
    return { status: 'superseded', reason: 'claimed_lane_is_not_active' }
  }
  const previous = jobs.get(sessionId)
  if (previous && (!previous.turn.done || (previous.draft && !previous.done))) {
    return { status: 'deferred', reason: 'session_blocked' }
  }
  const replay = await getTurnByRequestId(wakeId)
  if (!replay.ok) return { status: 'failed', error: replay.error }
  if (replay.found && replay.turn) {
    return replay.turn.session_id === sessionId && replay.turn.turn_kind === 'agent_wake'
      && replay.turn.source === GPT_ENGINE
      ? { status: 'completed', turnId: replay.turn.id, laneId: GPT_ENGINE, replayed: true }
      : { status: 'superseded', reason: 'wake_id_reused_for_another_turn' }
  }
  const abort = new AbortController()
  const turn = createTurnBroadcast({ engine: GPT_ENGINE, requestId: wakeId, sessionId,
    userText: '', attachmentIds: [], startedAt: Date.now() }, async () => { abort.abort() })
  if (!turn) return { status: 'deferred', reason: 'turn_running' }
  let job: Job | undefined
  const timer = setTimeout(() => abort.abort(), 330_000)
  timer.unref?.()
  const release = trackDrainWork({ sessionId, requestId: wakeId, stop: () => abort.abort() })
  try {
    const [sessionResult, history] = await Promise.all([
      getConversationSession(sessionId, { includeBucketExclusions: true, includeContextDays: true, signal: abort.signal }),
      listAllTurns(sessionId, { includeRaw: true, signal: abort.signal }),
    ])
    if (!sessionResult.ok || !history.ok) return { status: 'failed', error: '读取 GPT 窗口失败' }
    const session = sessionResult.session
    if (!session || session.deleted_at || session.local_engine_preference !== GPT_ENGINE || session.mode !== 'chat') {
      return { status: 'superseded', reason: 'claimed_lane_is_not_active' }
    }
    const model = session.gpt_subscription_overrides?.model
    if (!model) return { status: 'deferred', reason: 'session_blocked' }
    const request: GptRequest = { session_id: sessionId, request_id: wakeId, persona_id: session.persona_id,
      expected_last_round_id: history.turns.at(-1)?.round_id || 0, text, model }
    const wakeJob: Job = { request, fingerprint: requestFingerprint(request), turn, owner: randomUUID().replaceAll('-', ''),
      abort, finishWork: release, admitted: false, wake: input }
    job = wakeJob
    jobs.set(sessionId, job)
    const persona = await getPersona(session.persona_id, { signal: abort.signal })
    if (!persona.ok || !persona.persona) return { status: 'failed', error: '读取 GPT 窗口的协作者失败' }
    const rolling = session.rolling_context?.strategy === 'daily_rolling'
      ? await loadRollingWindowAppend(sessionId, session, sessionResult.contextDays, { includeRooms: false, loadedTurns: history.turns })
      : { content: '', history: history.turns, pinnedBucketIds: [] }
    abort.signal.throwIfAborted()
    let images: Awaited<ReturnType<typeof resolveGptImages>>
    try {
      images = await resolveGptImages(request, rolling.history, abort.signal)
    } catch (error) {
      if (abort.signal.aborted) return { status: 'superseded', reason: 'cancelled' }
      return { status: 'failed', error: (error as GptError).message || '读取 GPT 历史图片失败' }
    }
    abort.signal.throwIfAborted()
    const begun = await beginAgentWakeRun({ sessionId, laneId: GPT_ENGINE, wakeId, leaseOwner,
      scheduleVersion: input.scheduleVersion || 0, signal: abort.signal })
    if (!begun.ok) return { status: 'failed', error: begun.error }
    if (begun.status === 'limit_reached') return { status: 'deferred', reason: 'session_blocked' }
    if (begun.status === 'duplicate') return { status: 'in_progress', reason: 'duplicate_callback' }
    if (begun.status !== 'started') return { status: 'superseded', reason: 'schedule_superseded' }
    const claim = await controlGptRequest({ action: 'claim', request_id: wakeId, session_id: sessionId,
      fingerprint: job.fingerprint, owner: job.owner, wake: true, expected_state_version: session.state_version })
    if (claim.code === 'conversation_busy') return { status: 'deferred', reason: 'turn_running' }
    if (!claim.ok) return { status: 'superseded', reason: claim.code || 'schedule_superseded' }
    job.admitted = true
    await generate(job, { session, persona: persona.persona, history: rolling.history,
      rollingAppend: rolling.content, exclusions: [], model, images })
    if (job.done) return { status: 'completed', turnId: job.done.turn_id, laneId: GPT_ENGINE }
    const error = job.generationError
    if (abort.signal.aborted) return { status: 'superseded', reason: 'cancelled' }
    if (error?.action === 'reconnect' || error?.action === 'enable_sharing') {
      return { status: 'failed', error: error.message, failureKind: 'authentication' }
    }
    if (error?.action === 'usage_settings') {
      return { status: 'failed', error: error.message, failureKind: 'pro_limit' }
    }
    return { status: 'failed', error: error?.message || 'GPT 主动唤醒未保存到 Haven' }
  } finally {
    if (job) {
      await finish(job)
      if (jobs.get(sessionId) === job) jobs.delete(sessionId)
    } else {
      finishTurn(turn)
      release()
    }
    clearTimeout(timer)
  }
}
