import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { CcMessage } from '@/app/cc/types'
import { turnsToMessages } from '@/app/cc/ccHistory'
import { useGptWork } from '@/app/cc/useGptWork'

// Keep hook refs across simulated window changes. recover() drives the same tick as the timer.
const hooks = vi.hoisted(() => ({ refs: [] as { current: unknown }[], index: 0 }))
vi.mock('react', async original => ({
  ...await original<typeof import('react')>(),
  useRef: (value: unknown) => hooks.refs[hooks.index++] ??= { current: value },
  useCallback: (fn: unknown) => fn,
  useEffect: () => {},
}))
const fetchMock = vi.fn<typeof fetch>()
const currentSessionRef = { current: '' }
function render(sessionId: string) {
  hooks.index = 0
  currentSessionRef.current = sessionId
  const messagesRef = { current: [] as CcMessage[] }
  const options = {
    enabled: true, ready: true, sessionId, currentSessionRef, messagesRef, mode: 'work',
    personaId: 'fixture', model: 'synthetic', lastRoundIdRef: { current: 0 }, abortRef: { current: null },
    accepted: vi.fn(), saved: vi.fn(), setError: vi.fn(), setSending: vi.fn(), setDraft: vi.fn(),
    requestContext: () => ({}),
    setMessages: (update: React.SetStateAction<CcMessage[]>) => {
      messagesRef.current = typeof update === 'function' ? update(messagesRef.current) : update
    },
  }
  return { ...options, ...useGptWork(options) }
}
function delay() {
  let resolve!: (response: Response) => void
  fetchMock.mockReturnValueOnce(new Promise<Response>(done => { resolve = done }))
  return (body: object) => resolve(Response.json(body))
}
function running(request_id: string) {
  return Response.json({ ok: true, request_id, state: 'running', active_turn: { user_text: 'task', started_at: 1 },
    events: [{ seq: 1, message: { method: 'item/agentMessage/delta', params: { itemId: 'a', delta: 'first' } } }] })
}
beforeEach(() => {
  hooks.refs = []
  vi.stubGlobal('document', { visibilityState: 'visible' })
  vi.stubGlobal('fetch', fetchMock.mockReset())
})
afterEach(() => { vi.unstubAllGlobals() })

it('sends once during a slow idle poll and ignores its late response', async () => {
  const a = render('A')
  const idle = delay()
  const poll = a.recover()
  const admit = delay()
  const sending = a.send('task', [])
  await a.send('task', [])
  await a.recover()
  expect(fetchMock).toHaveBeenCalledTimes(2)
  expect(fetchMock.mock.calls[1][1]?.method).toBe('POST')
  const id = a.messagesRef.current[0].requestId!
  fetchMock.mockResolvedValueOnce(running(id))
  admit({ ok: true })
  await sending
  idle({ ok: true, request_id: 'stale', active_turn: { user_text: 'old' }, state: 'running' })
  await poll
  expect(fetchMock.mock.calls[2][0]).toContain('request_id=' + id)
  expect(a.messagesRef.current.map(m => m.text)).toEqual(['task', 'first'])
  expect(a.accepted).toHaveBeenCalledOnce()
  expect(a.setSending).toHaveBeenLastCalledWith(true)
})

it.each([true, false])('isolates late acknowledgments (ok=%s) and can send in another window', async ok => {
  const a = render('A')
  const admitA = delay()
  const sendingA = a.send('task', [])
  const id = a.messagesRef.current[0].requestId!
  const b = render('B')
  const admitB = delay()
  const sendingB = b.send('another', [])
  admitA({ ok, error: 'old error' })
  await sendingA
  expect(a.accepted).not.toHaveBeenCalled()
  expect(a.setError.mock.calls).toEqual([['']])
  expect(a.setSending.mock.calls).toEqual([[true]])
  expect(fetchMock).toHaveBeenCalledTimes(2)
  fetchMock.mockResolvedValueOnce(running(b.messagesRef.current[0].requestId!))
  admitB({ ok: true })
  await sendingB
  expect(b.accepted).toHaveBeenCalledOnce()
  expect(b.messagesRef.current[0].text).toBe('another')
  const back = render('A')
  fetchMock.mockResolvedValueOnce(running(id))
  await back.recover()
  expect(fetchMock.mock.calls.at(-1)?.[0]).toContain('session_id=A&request_id=' + id)
  expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(2)
})

it('replays from zero when the old projection is gone and ignores overlapping event pages', async () => {
  const a = render('A')
  fetchMock.mockResolvedValueOnce(running('r')).mockResolvedValueOnce(running('r')).mockResolvedValueOnce(running('r'))
  await a.recover()
  await a.recover()
  expect(fetchMock.mock.calls[1][0]).toContain('after_seq=1')
  expect(a.messagesRef.current[1].text).toBe('first')
  render('B')
  const back = render('A')
  await back.recover()
  expect(fetchMock.mock.calls[2][0]).toContain('after_seq=0')
  expect(back.messagesRef.current[1].text).toBe('first')
})

const savedRow = {
  id: 9, round_id: 3, request_id: 'r', source: 'gpt_subscription', client: 'ob2-gpt-work',
  user_text: 'task', assistant_text: 'first\n\nsecond', created_at: '2026-12-26T12:00:00Z',
}
function savedStatus() {
  return Response.json({ ok: true, request_id: 'r', state: 'saved', active_turn: { user_text: 'task', started_at: 1 },
    events: [{ seq: 2, message: { method: 'item/agentMessage/delta', params: { itemId: 'a', delta: ' partial' } } }] })
}

it('keeps a single stable pair until committed history replaces the live reply, then allows the next request', async () => {
  const a = render('A')
  fetchMock.mockResolvedValueOnce(running('r')).mockResolvedValueOnce(savedStatus())
  await a.recover()
  const keys = a.messagesRef.current.map(m => m.id)
  const history = delay()
  const poll = a.recover()
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3))
  expect(a.messagesRef.current.map(m => m.text)).toEqual(['task', 'first'])
  history({ ok: true, turns: [savedRow] })
  await poll
  expect(a.messagesRef.current.map(m => m.renderKey)).toEqual(keys)
  expect(a.messagesRef.current.map(m => m.text)).toEqual(['task', savedRow.assistant_text])
  expect(a.messagesRef.current[1].revealDisplaySegments).toBeFalsy()
  expect(a.lastRoundIdRef.current).toBe(3)
  expect(a.saved).toHaveBeenCalledOnce()
  fetchMock.mockResolvedValueOnce(Response.json({ ok: true })).mockResolvedValueOnce(Response.json({ ok: true, state: 'missing' }))
  await a.send('next', [])
  expect(JSON.parse(String(fetchMock.mock.calls[3][1]?.body))).toMatchObject({ expected_last_round_id: 3, text: 'next' })
})

it('never applies late native deltas or a disconnect over restored history on re-entry', async () => {
  const a = render('A')
  fetchMock.mockResolvedValueOnce(running('r'))
  await a.recover()
  render('B')
  const back = render('A')
  const late = delay()
  const poll = back.recover()
  back.messagesRef.current = turnsToMessages([savedRow])
  const restored = back.messagesRef.current
  late(await running('r').json())
  await poll
  expect(back.messagesRef.current).toBe(restored)
  await back.recover(restored[1])
  expect(fetchMock).toHaveBeenCalledTimes(2)
  expect(back.setSending).toHaveBeenLastCalledWith(false)
})

it('keeps the original request locked while history is missing, then retries read-only', async () => {
  const a = render('A')
  fetchMock.mockResolvedValueOnce(running('r')).mockResolvedValueOnce(savedStatus())
    .mockResolvedValueOnce(Response.json({ ok: true, turns: [{ ...savedRow, request_id: 'other' }] }))
    .mockResolvedValueOnce(savedStatus()).mockResolvedValueOnce(Response.json({ ok: true, turns: [savedRow] }))
  await a.recover()
  await a.recover()
  expect(a.messagesRef.current[1].deliveryState).toBe('detached')
  await a.send('next', [])
  await a.recover()
  expect(fetchMock.mock.calls.every(([, init]) => !init?.method)).toBe(true)
  expect(a.messagesRef.current[1].deliveryState).toBe('saved')
  expect(a.messagesRef.current).toHaveLength(2)
})

it('keeps mixed drafts until confirmed and sends only ordered IDs, even without text', async () => {
  const a = render('A')
  const accepted = vi.fn()
  const items = (['file','image'] as const).map((kind, i) => ({ id: String(i).repeat(32), sessionId: 'A',
    kind, filename: 'private-name', byteSize: 10, sha256: '', mimeType: '' }))
  const admit = delay()
  const sending = a.send('', items, undefined, accepted)
  expect(accepted).not.toHaveBeenCalled()
  const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body))
  expect(body.attachment_ids).toEqual(items.map(item => item.id))
  expect(JSON.stringify(body)).not.toContain('private-name')
  expect(a.messagesRef.current[0].attachments).toEqual(items)
  fetchMock.mockResolvedValueOnce(running(body.request_id))
  admit({ ok: true })
  await sending
  expect(accepted).toHaveBeenCalledOnce()
})

it('retains attachments after rejection and restores the unsent text', async () => {
  const a = render('A')
  const accepted = vi.fn()
  fetchMock.mockResolvedValueOnce(Response.json({ ok: false, error: 'expired' }, { status: 409 }))
    .mockResolvedValueOnce(Response.json({ ok: true, state: 'missing' }))
  await a.send('draft', [{ kind: 'image', id: 'a'.repeat(32), sessionId: 'A', filename: 'a.png',
    byteSize: 10, sha256: '', mimeType: 'image/png' }], undefined, accepted)
  expect(accepted).not.toHaveBeenCalled()
  expect(a.setDraft).toHaveBeenLastCalledWith('draft')
  expect(a.messagesRef.current).toEqual([])
})
