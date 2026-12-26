'use client'
import { useCallback, useEffect, useRef } from 'react'
import type { useGptChat } from './useGptChat'
import type { CcMessage, CcAttachment, GptRequest } from './types'
import { ensureGptMessages } from './gptChatUi'
import { newTurnRequestId } from './engineRouting'
import { applyWorkEvents } from '../lib/gptWork/projection'
import type { WorkEvent } from '../lib/gptWork/protocol'
import { turnsToMessages, type HavenTurnRow } from './ccHistory'
import { mergeTurnMessages } from './turnRecovery'

type Options = Parameters<typeof useGptChat>[0]
const endpoint = '/api/cc-chat-gpt-work'
export function useGptWork(options: Options) {
  const current = useRef(options); current.current = options
  // A slow status read must never consume a send. Only admission locks a window.
  const active = useRef(new Map<string, { request: string; posting: boolean }>())
  const polling = useRef<{ session: string } | null>(null)
  const visible = useCallback((o: Options) => current.current.enabled && current.current.ready
    && current.current.sessionId === o.sessionId && o.currentSessionRef.current === o.sessionId, [])
  const tick = useCallback(async (id?: string) => {
    const o = current.current
    const turn = active.current.get(o.sessionId)
    if (!visible(o) || !o.sessionId || turn?.posting || polling.current?.session === o.sessionId
      || (id && turn && id !== turn.request) || document.visibilityState === 'hidden') return
    const poll = { session: o.sessionId }
    polling.current = poll
    const isCurrent = () => polling.current === poll && visible(o)
    const request = id || turn?.request
    try {
      const after = request ? o.messagesRef.current.find(m => m.requestId === request && m.role === 'assistant')?.gptWorkSeq || 0 : 0
      const response = await fetch(`${endpoint}?session_id=${encodeURIComponent(o.sessionId)}${request ? `&request_id=${encodeURIComponent(request)}&after_seq=${after}` : ''}`, { cache: 'no-store' })
      const data = await response.json()
      if (!isCurrent()) return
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
      if (request && requestId !== request) return
      active.current.set(o.sessionId, { request: requestId, posting: false })
      o.setMessages(messages => ensureGptMessages(messages, { request_id: requestId, text: data.active_turn.user_text }, data.active_turn.started_at))
      const events = (data.events || []) as WorkEvent[]
      o.setMessages(messages => messages.map(message => message.requestId === requestId && message.role === 'assistant'
        ? { ...applyWorkEvents(message, events), deliveryState: data.state === 'saved' ? 'saved' : data.state === 'unknown' ? 'persistence_unknown' : 'generating',
          streaming: !['saved', 'unknown', 'revoked'].includes(data.state),
          ...(data.state === 'unknown' ? { deliveryNote: '执行结果尚未确定，请核对原请求；不会自动重跑命令。' } : {}) } : message))
      o.refreshPermissions?.()
      const running = !['saved', 'unknown', 'revoked'].includes(data.state)
      o.setSending(running)
      if (data.state === 'saved') {
        const result = await fetch(`/api/cc-turns?session_id=${encodeURIComponent(o.sessionId)}&after_round_id=${Math.max(0, o.lastRoundIdRef.current - 1)}&limit=100&raw=1`, { cache: 'no-store' })
        const history = await result.json()
        if (!isCurrent()) return
        const turns = ((history.turns || []) as HavenTurnRow[]).filter(turn => turn.request_id === requestId)
        if (result.ok && turns.length) {
          o.setMessages(messages => mergeTurnMessages(messages, turnsToMessages(turns)))
          o.lastRoundIdRef.current = Math.max(o.lastRoundIdRef.current, ...turns.map(turn => turn.round_id || 0))
          active.current.delete(o.sessionId)
          o.saved()
        }
      }
    } catch {
      if (isCurrent() && request) {
        o.setSending(false)
        o.setMessages(messages => messages.map(message => message.requestId === request && message.role === 'assistant'
          ? { ...message, streaming: false, deliveryState: 'detached', deliveryNote: '连接断开，服务器保留原工作；回来后核对，不重复执行。' } : message))
      }
    } finally { if (polling.current === poll) polling.current = null }
  }, [visible])
  const send = useCallback(async (text: string, attachments: CcAttachment[], original?: GptRequest) => {
    const o = current.current
    if (!visible(o) || !o.sessionId) return
    if (original) { await tick(original.request_id); return }
    if (active.current.has(o.sessionId)) { o.setError('请先核对上一项工作的执行与保存状态。'); return }
    if (attachments.length) { o.setError('工作窗口首版请直接给出文件路径或文字指令。'); return }
    if (!text.trim()) return
    if (o.messagesRef.current.some(message => ['detached', 'persistence_unknown', 'not_saved'].includes(message.deliveryState || ''))) {
      o.setError('请先核对上一项工作的执行与保存状态。'); return
    }
    if (polling.current?.session === o.sessionId) polling.current = null
    const id = newTurnRequestId()
    const turn = { request: id, posting: true }
    active.current.set(o.sessionId, turn)
    o.setMessages(messages => ensureGptMessages(messages, { request_id: id, text }, Date.now()))
    o.setSending(true); o.setDraft(''); o.setError('')
    try {
      const response = await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ session_id: o.sessionId, persona_id: o.personaId, request_id: id, text,
          expected_last_round_id: o.lastRoundIdRef.current, model: o.model, ...(o.effort ? { effort: o.effort } : {}) }) })
      const data = await response.json()
      if (!response.ok || !data.ok) throw new Error(String(data.error || '工作未受理'))
      if (visible(o)) o.accepted()
    } catch (error) {
      if (!visible(o)) return
      o.setError((error as Error).message)
      // A failed HTTP acknowledgement may follow successful admission. Poll original ID only.
      o.setSending(false)
    } finally { turn.posting = false }
    if (visible(o)) await tick(id)
  }, [tick, visible])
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
