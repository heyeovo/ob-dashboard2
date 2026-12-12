import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { CcMessage } from '@/app/cc/types'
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
