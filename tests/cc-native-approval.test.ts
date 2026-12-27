import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ReactElement } from 'react'
import { CcPermCard } from '@/app/cc/CcPermCard'
import { useCcChat } from '@/app/cc/useCcChat'
import type { CcPermRequest } from '@/app/cc/types'
import { workApproval } from '@/app/lib/gptWork/protocol'
import { buildHandoffSnapshot } from '@/app/lib/cc/handoffSnapshot'

// Rerender the same keyed card and hook without mounting timers or external services.
const hooks = vi.hoisted(() => ({ index: 0, slots: [] as unknown[] }))
vi.mock('react', async original => ({
  ...await original<typeof import('react')>(),
  useRef: (current: unknown) => hooks.slots[hooks.index++] ??= { current },
  useState: (initial: unknown) => {
    const index = hooks.index++
    if (!(index in hooks.slots)) hooks.slots[index] = typeof initial === 'function' ? initial() : initial
    return [hooks.slots[index], (value: unknown) => {
      hooks.slots[index] = typeof value === 'function' ? value(hooks.slots[index]) : value
    }]
  },
  useCallback: (fn: unknown) => fn,
  useEffect: () => {},
}))

type Button = ReactElement<{ children: string; disabled: boolean; onClick: () => Promise<void> }>
function buttons(node: unknown): Button[] {
  if (Array.isArray(node)) return node.flatMap(buttons)
  if (!node || typeof node !== 'object' || !('props' in node)) return []
  const el = node as Button
  return el.type === 'button' ? [el] : buttons(el.props.children)
}
const fetchMock = vi.fn<typeof fetch>()
const status = (...pending: CcPermRequest[]) => Response.json({ ok: true, pending })
const posts = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST')
function render() {
  hooks.index = 0
  const chat = useCcChat('fixture')
  const file = workApproval(chat.sessionId, 'request', { expires_at: 2000000000,
    message: { id: 'rpc:1', method: 'item/fileChange/requestApproval', params: {} } })!
  const card = (request = file) => buttons(CcPermCard({ request, onAnswer: chat.answerPermission }))
  return { chat, file, card }
}
beforeEach(async () => {
  hooks.slots = []
  vi.stubGlobal('window', { location: { href: 'http://localhost/cc' }, history: { replaceState: vi.fn() } })
  vi.stubGlobal('fetch', fetchMock.mockReset())
  fetchMock.mockResolvedValueOnce(Response.json({ ok: true, models: [{ slug: 'fixture' }] }))
    .mockResolvedValueOnce(Response.json({ ok: true }))
  await render().chat.startWithHandoff({ engine: 'gpt_subscription', mode: 'work',
    snapshot: buildHandoffSnapshot([]), chatTurns: [], fromSessionId: null })
  fetchMock.mockClear()
})
afterEach(() => { vi.unstubAllGlobals() })

it('only offers one-time decisions for native operations without a rule, preserving CC and MCP suggestions', () => {
  const { card, file } = render()
  const command = { ...file, kind: 'bash' as const, suggestions: [
    { type: 'addRules', behavior: 'allow', rules: [{ toolName: 'Bash', ruleContent: 'test' }] },
  ] }
  const labels = (req: CcPermRequest) => card(req).map(b => b.props.children)
  expect(labels(file)).toEqual(['仅这次批准', '拒绝'])
  expect(labels(command)).toEqual(['仅这次批准', '拒绝'])
  expect(labels({ ...file, id: 'cc-file' })).toContain('本次对话都放行')
  expect(labels({ ...command, id: 'cc-bash' })).toContain('始终允许')
  expect(labels({ ...file, id: 'mcp', kind: 'other' })).toEqual(['仅这次批准', '拒绝'])
})

it.each([['本次对话允许', 'session'], ['始终允许', 'always']])('passes %s only for an explicit rule', async (label, scope) => {
  const { file, card } = render()
  fetchMock.mockResolvedValueOnce(Response.json({ ok: true })).mockResolvedValueOnce(status())
  const selected = card({ ...file, nativeRule: 'fixture' }).find(b => b.props.children === label)!
  await selected.props.onClick()
  expect(JSON.parse(String(posts()[0][1]?.body))).toMatchObject({ decision: 'accept', scope })
})

it.each(['offline', 'http'])('unlocks the same pending RPC after %s failure and accepts one explicit retry', async failure => {
  const { chat, file, card } = render()
  if (failure === 'offline') fetchMock.mockRejectedValueOnce(new Error('offline'))
  else fetchMock.mockResolvedValueOnce(Response.json({ ok: false }, { status: 409 }))
  fetchMock.mockResolvedValueOnce(status(file))
  const [yes, no] = card()
  await Promise.all([yes.props.onClick(), no.props.onClick()])
  expect(posts()).toHaveLength(1)
  expect(render().chat.error).toContain('重试')
  expect(render().chat.pending[0].id).toBe(file.id)
  const retry = render().card()
  expect(retry.every(b => !b.props.disabled)).toBe(true)
  fetchMock.mockResolvedValueOnce(Response.json({ ok: true })).mockResolvedValueOnce(status())
  await Promise.all([retry[1].props.onClick(), retry[1].props.onClick()])
  expect(posts()).toHaveLength(2)
  expect(JSON.parse(String(posts()[1][1]?.body))).toEqual({ action: 'reply', session_id: chat.sessionId,
    request_id: 'request', rpc_id: 'rpc:1', decision: 'decline' })
  expect(render().chat.pending).toEqual([])
  expect(render().chat.error).toBe('')
  expect(render().card().every(b => b.props.disabled)).toBe(true)
})

it('checks uncertain delivery before retrying and never posts again if the approval is gone', async () => {
  fetchMock.mockRejectedValueOnce(new Error('lost acknowledgment')).mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(status())
  await render().card()[0].props.onClick()
  expect(render().card()[0].props.disabled).toBe(false)
  await render().card()[0].props.onClick()
  expect(posts()).toHaveLength(1)
  expect(render().chat.error).toBe('')
  expect(render().chat.pending).toEqual([])
})

it('does not resurrect a confirmed approval from a slow poll', async () => {
  const { chat, file, card } = render()
  let finish!: (value: Response) => void
  fetchMock.mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve }))
    .mockResolvedValueOnce(Response.json({ ok: true })).mockResolvedValueOnce(status())
  const old = chat.refreshPending()
  await card()[0].props.onClick()
  finish(status(file))
  await old
  expect(render().chat.pending).toEqual([])
  expect(posts()).toHaveLength(1)
})

it('ignores a failed response after switching windows', async () => {
  const { chat, card } = render()
  let fail!: (reason: Error) => void
  fetchMock.mockReturnValueOnce(new Promise<Response>((_, reject) => { fail = reject }))
  const reply = card()[0].props.onClick()
  chat.startNewSession()
  fail(new Error('old window'))
  await reply
  expect(render().chat.sessionId).not.toBe(chat.sessionId)
  expect(render().chat.error).toBe('')
  expect(fetchMock).toHaveBeenCalledTimes(1)
})
