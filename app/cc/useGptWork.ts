'use client'
import { useCallback, useEffect, useRef } from 'react'
import type { useGptChat } from './useGptChat'
import type { CcMessage, CcAttachment, GptRequest } from './types'
import { ensureGptMessages } from './gptChatUi'
import { newTurnRequestId } from './engineRouting'
import { applyWorkEvents } from '../lib/gptWork/projection'
import type { WorkEvent } from '../lib/gptWork/protocol'
import { turnAttachments, turnsToMessages, type HavenTurnRow } from './ccHistory'
import { mergeTurnMessages } from './turnRecovery'

type Options = Parameters<typeof useGptChat>[0]
const endpoint = '/api/cc-chat-gpt-work'
function hasSavedTurn(messages: CcMessage[], request: string) {
  return messages.some(m => m.requestId === request && m.role === 'assistant' && m.fromHistory && m.deliveryState === 'saved')
}

export function useGptWork(options: Options) {
  const current = useRef(options); current.current = options
  // A slow status read must never consume a send. Only admission locks a window.
  const active = useRef(new Map<string, { request: string; posting: boolean; accept?: () => void }>())
  const polling = useRef<{ session: string } | null>(null)
  const visible = useCallback((o: Options) => current.current.enabled && current.current.ready
    && current.current.sessionId === o.sessionId && o.currentSessionRef.current === o.sessionId, [])
  // History can arrive before a pending status response, including while the window is away.
  const settled = useCallback((o: Options, request: string) => {
    if (!hasSavedTurn(o.messagesRef.current, request)) return false
    if (active.current.get(o.sessionId)?.request === request) {
      active.current.get(o.sessionId)?.accept?.()
      active.current.delete(o.sessionId)
      o.setSending(false)
    }
    return true
  }, [])
  const tick = useCallback(async (id?: string) => {
    const o = current.current
    const turn = active.current.get(o.sessionId)
    if (!visible(o) || !o.sessionId || turn?.posting || polling.current?.session === o.sessionId
      || (id && turn && id !== turn.request) || document.visibilityState === 'hidden') return
    const request = id || turn?.request
    if (request && settled(o, request)) return
    const poll = { session: o.sessionId }
    polling.current = poll
    const isCurrent = () => polling.current === poll && visible(o)
    try {
      const after = request ? o.messagesRef.current.find(m => m.requestId === request && m.role === 'assistant')?.gptWorkSeq || 0 : 0
      const response = await fetch(`${endpoint}?session_id=${encodeURIComponent(o.sessionId)}${request ? `&request_id=${encodeURIComponent(request)}&after_seq=${after}` : ''}`, { cache: 'no-store' })
      const data = await response.json()
      if (!isCurrent() || (request && settled(o, request))) return
      if (!response.ok || !data.ok) throw new Error('无法核对工作状态')
      if (!data.active_turn) {
        if (request && data.state === 'missing') {
          const draft = o.messagesRef.current.find(message => message.requestId === request && message.role === 'user')?.text
          o.setMessages(messages => messages.filter(message => message.requestId !== request))
          if (draft) o.setDraft(draft)
          active.current.delete(o.sessionId); o.setSending(false)
        }
        return
      }
      const requestId = String(data.request_id)
      if ((request && requestId !== request) || settled(o, requestId)) return
      if (turn?.request === requestId) turn.accept?.()
      active.current.set(o.sessionId, { request: requestId, posting: false })
      const events = (data.events || []) as WorkEvent[]
      o.refreshPermissions?.()
      if (data.state === 'saved') {
        // A terminal event page can be partial. Only render the committed history.
        const result = await fetch(`/api/cc-turns?session_id=${encodeURIComponent(o.sessionId)}&after_round_id=${Math.max(0, o.lastRoundIdRef.current - 1)}&limit=100&raw=1`, { cache: 'no-store' })
        const history = await result.json()
        if (!isCurrent() || settled(o, requestId)) return
        const saved = (history.turns as HavenTurnRow[] | undefined)?.find(t => t.request_id === requestId && t.source === 'gpt_subscription')
        if (!result.ok || !saved) throw new Error('工作历史尚未同步')
        o.setMessages(messages => mergeTurnMessages(messages, turnsToMessages([saved])))
        o.lastRoundIdRef.current = Math.max(o.lastRoundIdRef.current, saved.round_id || 0)
        active.current.delete(o.sessionId)
        o.setSending(false)
        o.saved()
        return
      }
      const running = !['unknown', 'revoked'].includes(data.state)
      const attachments = turnAttachments(data.active_turn.attachments)
      o.setMessages(messages => hasSavedTurn(messages, requestId) ? messages :
        ensureGptMessages(messages, { request_id: requestId, text: data.active_turn.user_text }, data.active_turn.started_at)
          .map(message => message.requestId === requestId && message.role === 'assistant'
            ? { ...applyWorkEvents(message, events), deliveryState: running ? 'generating' : 'persistence_unknown',
              streaming: running, deliveryNote: running ? undefined : '执行结果尚未确定，请核对原请求；不会自动重跑命令。' }
            : message.requestId === requestId && message.role === 'user' && attachments.length
              ? { ...message, attachments } : message))
      o.setSending(running)
    } catch {
      if (isCurrent() && request && !settled(o, request)) {
        o.setSending(false)
        o.setMessages(messages => messages.map(message => message.requestId === request && message.role === 'assistant' && !message.fromHistory
          ? { ...message, streaming: false, deliveryState: 'detached', deliveryNote: '连接断开，服务器保留原工作；回来后核对，不重复执行。' } : message))
      }
    } finally { if (polling.current === poll) polling.current = null }
  }, [visible, settled])
  const send = useCallback(async (text: string, attachments: CcAttachment[], original?: GptRequest, onAccepted?: () => void, voiceId?: string) => {
    const o = current.current
    if (!visible(o) || !o.sessionId) return
    if (original) { await tick(original.request_id); return }
    const previous = active.current.get(o.sessionId)
    if (previous && !settled(o, previous.request)) { o.setError('请先核对上一项工作的执行与保存状态。'); return }
    if (!text.trim() && !attachments.length) return
    if (attachments.length > 4 || attachments.some(item => item.sessionId !== o.sessionId || item.cleared)) {
      o.setError('请重新选择当前窗口的附件，每轮最多四个。'); return
    }
    if (o.messagesRef.current.some(message => ['detached', 'persistence_unknown', 'not_saved'].includes(message.deliveryState || ''))) {
      o.setError('请先核对上一项工作的执行与保存状态。'); return
    }
    if (polling.current?.session === o.sessionId) polling.current = null
    const id = newTurnRequestId(voiceId)
    let accepted = false
    const turn = { request: id, posting: true, accept: () => {
      if (accepted) return
      accepted = true
      onAccepted?.()
    } }
    active.current.set(o.sessionId, turn)
    o.setMessages(messages => ensureGptMessages(messages, { request_id: id, text }, Date.now())
      .map(m => m.requestId === id && m.role === 'user' ? { ...m, attachments } : m))
    o.setSending(true); o.setDraft(''); o.setError('')
    try {
      const response = await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ session_id: o.sessionId, persona_id: o.personaId, request_id: id, text,
          ...(attachments.length ? { attachment_ids: attachments.map(item => item.id) } : {}),
          expected_last_round_id: o.lastRoundIdRef.current, model: o.model, ...(o.effort ? { effort: o.effort } : {}) }) })
      const data = await response.json()
      if (!response.ok || !data.ok) throw new Error(String(data.error || '工作未受理'))
      turn.accept()
      if (visible(o)) o.accepted()
    } catch (error) {
      if (!visible(o)) return
      o.setError((error as Error).message)
      // A failed HTTP acknowledgement may follow successful admission. Poll original ID only.
      o.setSending(false)
    } finally { turn.posting = false }
    if (visible(o)) await tick(id)
  }, [tick, visible, settled])
  const recover = useCallback(async (message?: CcMessage) => { await tick(message?.requestId) }, [tick])
  const stop = useCallback(async () => {
    const o = current.current
    const id = active.current.get(o.sessionId)?.request
    if (!id || !visible(o)) return
    try {
      const response = await fetch(endpoint, { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ session_id: o.sessionId, request_id: id }) })
      if (!response.ok) throw new Error('停止未确认，请核对原请求')
    } catch (error) { if (visible(o)) o.setError((error as Error).message) }
    if (visible(o) && active.current.get(o.sessionId)?.request === id) await tick(id)
  }, [tick, visible])
  useEffect(() => {
    if (!options.enabled || !options.ready) return
    const poll = () => { void tick() }
    const timer = window.setInterval(poll, 1500)
    const initial = window.setTimeout(poll, 0)
    window.addEventListener('focus', poll); document.addEventListener('visibilitychange', poll)
    return () => { clearInterval(timer); clearTimeout(initial); window.removeEventListener('focus', poll); document.removeEventListener('visibilitychange', poll) }
  }, [options.enabled, options.ready, options.sessionId, tick])
  return { send, recover, stop }
}
