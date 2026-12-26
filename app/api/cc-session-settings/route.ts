import { NextRequest } from 'next/server'
import { applyRuntimeSettings, getSessionStats, peekSession } from '@/app/lib/ccSession'
import { getConversationSession, listTurns, patchConversationSessionState } from '@/app/lib/havenTurns'
import { hasHandoffChat, type HandoffSnapshot } from '@/app/lib/cc/handoffSnapshot'
import { isDeepStrictEqual } from 'node:util'
import { ccLaneId } from '@/app/lib/cc/ccOptions'
import { getGptModelCapabilities } from '@/app/lib/gptSubscription/modelCapabilities'

// 「本窗口设置」里能中途改的那几项（5.2）。
//
//   cc:       { session_id, engine: 'cc', persona_id, cred, provider_id?, model, effort, thinking }
//   selfhost: { session_id, engine: 'selfhost', persona_id, provider_id, model }
//
// 这里只保存选择。下一轮由 runTurn 在 API 之间复制有效历史，凭据和原生会话仍独立。
// Pro 仍使用自己的接续点。

export const runtime = 'nodejs'

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max']

export async function POST(request: NextRequest) {
  let body: Record<string, unknown>
  try {
    body = (await request.json()) as Record<string, unknown>
  } catch {
    return Response.json({ ok: false, error: '请求体不是 JSON' }, { status: 400 })
  }

  const sessionId = String(body.session_id || '').trim()
  if (!sessionId) return Response.json({ ok: false, error: 'session_id 为空' }, { status: 400 })

  if (body.engine === 'gpt_subscription') {
    const personaId = String(body.persona_id || '').trim()
    const model = typeof body.model === 'string' ? body.model.trim() : ''
    const creating = body.background_snapshot !== undefined
    if (creating && (body.handoff_snapshot !== undefined || body.from_session_id != null
      || body.chat_turns !== undefined || (body.mode !== 'chat' && body.mode !== 'work'))) {
      return Response.json({ ok: false, error: '新对话只能带入所选背景' }, { status: 400 })
    }
    if (!personaId || (!model && !(creating && body.model === '' && !body.effort)) || model.length > 200) {
      return Response.json({ ok: false, error: 'GPT 线路需要 persona_id 和有效 model' }, { status: 400 })
    }
    const current = await getConversationSession(sessionId)
    if (!current.ok) return Response.json({ ok: false, error: current.error }, { status: 502 })
    const mode = body.mode === undefined ? current.session?.mode || 'chat' : body.mode
    if (mode !== 'chat' && mode !== 'work') return Response.json({ ok: false, error: '模式无效' }, { status: 400 })
    if (mode === 'work' && body.handoff_snapshot !== undefined) {
      return Response.json({ ok: false, error: 'GPT 换窗只新建闲聊窗口' }, { status: 400 })
    }
    if (mode === 'work' && hasHandoffChat(current.session?.handoff_snapshot)) {
      return Response.json({ ok: false, error: '带有旧聊天记录的窗口不能改为 GPT 工作窗口' }, { status: 409 })
    }
    const effort = body.effort === undefined
      ? (current.session?.gpt_subscription_overrides?.model === model ? current.session.gpt_subscription_overrides.effort || '' : '')
      : body.effort
    if (typeof effort !== 'string' || !['', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(effort)) {
      return Response.json({ ok: false, error: 'GPT 力度无效' }, { status: 400 })
    }
    if (effort && !(await getGptModelCapabilities(model))?.reasoningEfforts?.includes(effort)) {
      return Response.json({ ok: false, error: '当前模型未确认支持所选力度，请刷新模型列表' }, { status: 400 })
    }
    const snapshot = (creating ? body.background_snapshot : body.handoff_snapshot) as Partial<HandoffSnapshot> | undefined
    if (snapshot !== undefined) {
      if (!snapshot || snapshot.version !== 1 || typeof snapshot.content !== 'string'
        || !Array.isArray(snapshot.items) || !snapshot.stats || typeof snapshot.stats !== 'object'
        || Array.isArray(snapshot.stats)) {
        return Response.json({ ok: false, error: '换窗资料无效' }, { status: 400 })
      }
      if (creating && (hasHandoffChat(snapshot) || snapshot.items.some(item =>
        !item || !['daily_review', 'pinned', 'recent', 'feel', 'journal'].includes(item.kind)))) {
        return Response.json({ ok: false, error: '新对话不能带入旧窗口聊天记录' }, { status: 400 })
      }
      if (current.session) {
        const saved = current.session
        if (!saved.deleted_at && saved.persona_id === personaId && saved.local_engine_preference === 'gpt_subscription'
          && (saved.gpt_subscription_overrides?.model || '') === model && saved.mode === mode
          && (saved.gpt_subscription_overrides?.effort || '') === effort
          && isDeepStrictEqual(saved.handoff_snapshot, snapshot)) {
          return Response.json({ ok: true, applied: false, session: saved })
        }
        return Response.json({ ok: false, error: '目标窗口已存在，未覆盖设置' }, { status: 409 })
      }
    }
    if (creating || mode !== (current.session?.mode || 'chat')) {
      const history = await listTurns(sessionId, { limit: 1 })
      if (!history.ok || history.turns.length) return Response.json({ ok: false, error: '请新建独立窗口' }, { status: 409 })
    }
    const result = await patchConversationSessionState({
      sessionId, personaId, localEnginePreference: 'gpt_subscription',
      ...(body.mode === undefined ? {} : { mode }),
      gptSubscriptionOverrides: model ? { model, ...(effort ? { effort } : {}) } : {}, expectedStateVersion: current.session?.state_version ?? 0,
      ...(snapshot === undefined ? {} : { mode, dailyReviewEnabled: false, handoffSnapshot: snapshot as HandoffSnapshot }),
    })
    if (!result.ok) return Response.json({ ok: false, error: result.error }, { status: result.httpStatus || 502 })
    return Response.json({ ok: true, applied: false, session: result.session })
  }

  if (body.engine === 'cc') {
    const personaId = String(body.persona_id || '').trim()
    const cred = body.cred === 'subscription' ? 'subscription' : body.cred === 'api' ? 'api' : ''
    const providerId = String(body.provider_id || '').trim()
    const model = String(body.model || '').trim()
    const effort = String(body.effort || '').trim()
    const thinking = body.thinking !== false
    if (!personaId || !cred || (cred === 'api' && (!providerId || !model))) {
      return Response.json(
        { ok: false, error: 'CC 线路需要 persona_id、credential、model，API 线路还需要 provider_id' },
        { status: 400 },
      )
    }
    if (effort && !EFFORTS.includes(effort)) {
      return Response.json({ ok: false, error: `effort 只能是 ${EFFORTS.join(' / ')}` }, { status: 400 })
    }

    const current = await getConversationSession(sessionId)
    if (!current.ok) {
      return Response.json({ ok: false, error: current.error || '读取本窗口设置失败' }, { status: 502 })
    }
    const existing = current.session?.cc_overrides || {}
    const subscription = { ...(existing.subscription || {}) }
    const api = { ...(existing.api || {}) }
    const routeSettings = { model, effort, thinking }
    if (cred === 'subscription') Object.assign(subscription, routeSettings)
    else Object.assign(api, routeSettings, { provider_id: providerId })
    const result = await patchConversationSessionState({
      sessionId,
      personaId,
      ccOverrides: { active_cred: cred, subscription, api },
      expectedStateVersion: current.session?.state_version ?? 0,
    })
    if (!result.ok) {
      return Response.json(
        { ok: false, error: result.error || '保存 CC 线路失败' },
        { status: result.httpStatus || 502 },
      )
    }

    const live = peekSession(sessionId)
    const laneId = ccLaneId(cred, providerId)
    if (!live || live.resumeKey !== `${sessionId}::${laneId}`) {
      return Response.json({ ok: true, applied: false, session: result.session })
    }
    const runtime = await applyRuntimeSettings(sessionId, { ...(model ? { model } : {}), effort, thinking })
    if (!runtime.ok) return Response.json({ ok: false, error: runtime.error }, { status: 409 })
    return Response.json({ ok: true, applied: true, session: result.session, stats: getSessionStats(sessionId) })
  }

  if (body.engine === 'selfhost') {
    const personaId = String(body.persona_id || '').trim()
    const providerId = String(body.provider_id || '').trim()
    const model = String(body.model || '').trim()
    if (!personaId || !providerId || !model) {
      return Response.json(
        { ok: false, error: '自建引擎需要 persona_id、provider_id 和 model' },
        { status: 400 },
      )
    }

    // Haven 的 selfhost_overrides 是整对象替换。先读后合并，不能在换模型时
    // 顺手抹掉本窗口已有的历史预算、回复预留等覆盖项。
    const current = await getConversationSession(sessionId)
    if (!current.ok) {
      return Response.json({ ok: false, error: current.error || '读取本窗口设置失败' }, { status: 502 })
    }
    const existing = current.session?.selfhost_overrides || {}
    const result = await patchConversationSessionState({
      sessionId,
      personaId,
      selfhostOverrides: { ...existing, provider_id: providerId, model },
      expectedStateVersion: current.session?.state_version ?? 0,
    })
    if (!result.ok) {
      return Response.json(
        { ok: false, error: result.error || '保存本窗口自建模型失败' },
        { status: result.httpStatus || 502 },
      )
    }
    return Response.json({ ok: true, applied: true, session: result.session })
  }

  // 进程不在时不新建 —— 那会白付一次缓存写入，而且用户要的只是"改个设置"。
  // 前端会把新设置留在本地，下一句话带过去（那时候本来就要起进程）。
  if (!peekSession(sessionId)) {
    return Response.json({
      ok: true,
      applied: false,
      note: '这个对话的进程已经不在了，新设置会在你下一句话时生效',
      stats: getSessionStats(sessionId),
    })
  }

  const patch: { model?: string; effort?: string; thinking?: boolean } = {}
  if ('model' in body) patch.model = String(body.model || '').trim()
  if ('effort' in body) {
    const effort = String(body.effort || '').trim()
    if (effort && !EFFORTS.includes(effort)) {
      return Response.json({ ok: false, error: `effort 只能是 ${EFFORTS.join(' / ')}` }, { status: 400 })
    }
    patch.effort = effort
  }
  if ('thinking' in body) patch.thinking = body.thinking !== false

  const res = await applyRuntimeSettings(sessionId, patch)
  if (!res.ok) return Response.json({ ok: false, error: res.error }, { status: 409 })
  return Response.json({ ok: true, applied: true, stats: getSessionStats(sessionId) })
}
