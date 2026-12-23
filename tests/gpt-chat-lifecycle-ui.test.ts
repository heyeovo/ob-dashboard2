import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useGptChat } from '@/app/cc/useGptChat'
import type { CcMessage } from '@/app/cc/types'

const pictures = ['d', 'a', 'c', 'b'].map(key => ({ id: key.repeat(32), sessionId: 's',
  filename: `${key}.png`, kind: 'image' as const, mimeType: 'image/png', byteSize: 10, sha256: key.repeat(64) }))

function harness() {
  const messagesRef = { current: [] as CcMessage[] }
  const errors: string[] = []
  let chat!: ReturnType<typeof useGptChat>
  const options: Parameters<typeof useGptChat>[0] = { sessionId: 's', personaId: 'p', enabled: true, ready: true,
    model: 'chosen-model', mode: 'chat', messagesRef, currentSessionRef: { current: 's' },
    abortRef: { current: null }, lastRoundIdRef: { current: 7 },
    setMessages: apply => { messagesRef.current = typeof apply === 'function' ? apply(messagesRef.current) : apply },
    setSending: () => {}, setError: value => { if (typeof value === 'string') errors.push(value) }, setDraft: () => {},
    requestContext: () => ({ include_daily_review: false }), accepted: vi.fn(), saved: vi.fn() }
  function Mount() { chat = useGptChat(options); return null }
  renderToStaticMarkup(createElement(Mount))
  return { chat, options, errors, get messages() { return messagesRef.current } }
}
afterEach(() => vi.unstubAllGlobals())
describe('GPT browser lifecycle wiring', () => {
  it('sends text and pictures during a slow poll and ignores its late active turn', async () => {
    vi.stubGlobal('document', { visibilityState: 'visible' })
    let finishPoll!: (response: Response) => void
    let accept!: (response: Response) => void
    const fetcher = vi.fn((_url: string, init: RequestInit) => new Promise<Response>(resolve => {
      if (init.method === 'POST') accept = resolve
      else finishPoll = resolve
    }))
    vi.stubGlobal('fetch', fetcher)
    const h = harness()
    const clear = vi.fn()
    const poll = h.chat.recover()
    await h.chat.recover()
    const sending = h.chat.send('比较', pictures, undefined, clear)
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(fetcher.mock.calls[0][1].signal?.aborted).toBe(true)
    expect(JSON.parse(String(fetcher.mock.calls[1][1].body))).toMatchObject({
      text: '比较', attachment_ids: pictures.map(p => p.id),
    })
    finishPoll(Response.json({ ok: true, active_turn: { request_id: 'old', user_text: 'old' } }))
    await poll
    await h.chat.send('重复', pictures, undefined, clear)
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(h.messages).toHaveLength(2)
    expect(clear).not.toHaveBeenCalled()
    accept(new Response('event: done\ndata: {"round_id":8,"outcome":"completed"}\n\n',
      { headers: { 'Content-Type': 'text/event-stream' } }))
    await sending
    expect(clear).toHaveBeenCalledTimes(1)
  })
  it('rejects work mode and missing model before a request', async () => {
    const fetcher = vi.fn(); vi.stubGlobal('fetch', fetcher)
    const h = harness()
    h.options.mode = 'work'; await h.chat.send('hello', [])
    h.options.mode = 'chat'; h.options.model = ''; await h.chat.send('hello', [])
    expect(fetcher).not.toHaveBeenCalled()
    expect(h.errors.join(' ')).toMatch(/工作模式.*模型/)
  })
  it('sends an image without text and keeps it on the pending user message', async () => {
    const fetcher = vi.fn(async (_url: string, _init: RequestInit) =>
      Response.json({ error: { code: 'persistence_unknown', message: 'save unknown' } }, { status: 502 }))
    vi.stubGlobal('fetch', fetcher)
    const h = harness()
    const image = { id: 'a'.repeat(32), sessionId: 's', filename: 'fixture.png',
      kind: 'image' as const, mimeType: 'image/png', byteSize: 10, sha256: 'b'.repeat(64) }
    await h.chat.send('', [image])
    expect(JSON.parse(String(fetcher.mock.calls[0][1].body))).toMatchObject({ text: '', attachment_ids: [image.id] })
    expect(h.messages[0].attachments).toEqual([image])
  })

  it.each(['HTTP 409', 'SSE'])('releases the pending draft after a %s image context rejection', async transport => {
    const values = new Map<string, string>()
    vi.stubGlobal('window', { sessionStorage: { getItem: (key: string) => values.get(key) || null,
      setItem: (key: string, value: string) => values.set(key, value), removeItem: (key: string) => values.delete(key) } })
    const error = { code: 'attachment_context_limit', message: '图片超出本轮上下文' }
    vi.stubGlobal('fetch', vi.fn(async () => transport === 'HTTP 409'
      ? Response.json({ error }, { status: 409 })
      : new Response(`id: 1\nevent: error\ndata: ${JSON.stringify(error)}\n\n`, { headers: { 'Content-Type': 'text/event-stream' } })))
    const h = harness()
    h.options.setDraft = vi.fn()
    const clear = vi.fn()
    await h.chat.send('比较', pictures, undefined, clear)
    if (transport === 'HTTP 409') expect(clear).not.toHaveBeenCalled()
    expect(h.options.setDraft).toHaveBeenLastCalledWith('比较')
    expect(h.errors.at(-1)).toBe(error.message)
    expect(h.messages).toHaveLength(0)
    expect(values.size).toBe(0)
  })
  it('preserves the complete body and request ID on uncertain save retry', async () => {
    const bodies: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (_url, init) => {
      bodies.push(init.body)
      return Response.json({ error: { code: 'persistence_unknown', message: 'save unknown' } }, { status: 502 })
    }))
    const h = harness()
    await h.chat.send('original text', pictures)
    const original = h.messages[1].gptRetryRequest!
    h.options.model = 'changed-model'
    h.options.lastRoundIdRef.current = 99
    await h.chat.send('different input', [], original)
    expect(bodies[1]).toBe(bodies[0])
    expect(JSON.parse(bodies[0])).toMatchObject({ text: 'original text', expected_last_round_id: 7,
      model: 'chosen-model', include_daily_review: false, mode: 'chat', attachment_ids: pictures.map(item => item.id) })
    expect(h.messages).toHaveLength(2)
  })
  it('network failure detaches without cancelling the server and blocks a new ID', async () => {
    const fetcher = vi.fn(async () => { throw new Error('offline') }); vi.stubGlobal('fetch', fetcher)
    const h = harness()
    await h.chat.send('hello', [])
    expect(h.messages[1]).toMatchObject({ deliveryState: 'detached', gptRetryRequest: { text: 'hello' } })
    await h.chat.send('another generation', [])
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(fetcher.mock.calls.some(call => (call as unknown[])[1] && ((call as unknown[])[1] as RequestInit).method === 'DELETE')).toBe(false)
  })
  it('reloaded requests are checked with GET only, never reconstructed for POST', async () => {
    vi.stubGlobal('document', { visibilityState: 'visible' })
    const fetcher = vi.fn(async () => Response.json({ ok: true, status: 'finished_without_turn' }))
    vi.stubGlobal('fetch', fetcher)
    const h = harness()
    const pending: CcMessage = { id: 'a', role: 'assistant', text: 'partial', createdAt: 1,
      engine: 'gpt_subscription', requestId: 'old', deliveryState: 'persistence_unknown' }
    h.options.messagesRef.current = [pending]
    await h.chat.recover(pending)
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(fetcher.mock.calls[0]).toBeDefined()
    expect(h.messages[0].gptRetryRequest).toBeUndefined()
    expect(h.messages[0].deliveryState).toBe('persistence_unknown')
  })
  it('stops only the exact active request and waits for its saved cancelled outcome', async () => {
    let controller!: ReadableStreamDefaultController<Uint8Array>
    const stream = new ReadableStream<Uint8Array>({ start(value) { controller = value } })
    const calls: Array<{ url: string; init: RequestInit }> = []
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      calls.push({ url, init })
      return init.method === 'DELETE' ? Response.json({ ok: true, cancel_requested: true })
        : new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } })
    }))
    const h = harness()
    const sending = h.chat.send('hello', [])
    await Promise.resolve(); await Promise.resolve()
    const request = h.messages[1].gptRetryRequest!
    await h.chat.stop()
    expect(calls[1]).toMatchObject({ url: '/api/cc-chat-gpt', init: { method: 'DELETE' } })
    expect(JSON.parse(calls[1].init.body as string)).toEqual({ session_id: 's', request_id: request.request_id })
    expect(h.messages[1].deliveryState).not.toBe('saved')
    controller.enqueue(new TextEncoder().encode(`id: 1\nevent: done\ndata: ${JSON.stringify({ request_id: request.request_id,
      turn_id: 8, round_id: 8, user_message_id: 'u8', assistant_message_id: 'a8', model: 'chosen-model',
      outcome: 'cancelled', interrupted: true, usage: null })}\n\n`))
    controller.close(); await sending
    expect(h.messages[1]).toMatchObject({ deliveryState: 'saved', interrupted: true, gptOutcome: 'cancelled' })
  })
  it('a failed stop does not claim cancellation', async () => {
    const h = harness()
    h.options.messagesRef.current = [{ id: 'a', role: 'assistant', text: '', createdAt: 1,
      engine: 'gpt_subscription', requestId: 'r', deliveryState: 'detached' }]
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ok: false }, { status: 409 })))
    await h.chat.stop()
    expect(h.messages[0].deliveryState).toBe('detached')
    expect(h.errors.join(' ')).toContain('未确认停止')
  })
  it('restores the full retry envelope after reload while using GET to reconcile', async () => {
    const values = new Map<string, string>()
    vi.stubGlobal('window', { sessionStorage: { getItem: (key: string) => values.get(key) || null,
      setItem: (key: string, value: string) => values.set(key, value), removeItem: (key: string) => values.delete(key) } })
    vi.stubGlobal('document', { visibilityState: 'visible' })
    const fetcher = vi.fn(async (_url: string, init: RequestInit) => init.method === 'POST'
      ? Response.json({ error: { code: 'persistence_unknown', message: 'save unknown' } }, { status: 502 })
      : Response.json({ ok: true, status: 'finished_without_turn' }))
    vi.stubGlobal('fetch', fetcher)
    const first = harness(); await first.chat.send('', pictures)
    const original = first.messages[1].gptRetryRequest
    const reloaded = harness(); await reloaded.chat.recover()
    expect(reloaded.messages[1].gptRetryRequest).toEqual(original)
    expect(reloaded.messages[0].attachments?.map(item => item.id)).toEqual(pictures.map(item => item.id))
    expect(fetcher.mock.calls[1][1].method).toBe('GET')
    await reloaded.chat.recover()
    expect(fetcher).toHaveBeenCalledTimes(2)
  })
})
