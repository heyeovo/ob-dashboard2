import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ReactElement } from 'react'
import CcHandoffDialog, { type HandoffPayload } from '@/app/cc/CcHandoffDialog'
import { useCcChat } from '@/app/cc/useCcChat'
import { newClaudePick, newGptPick, recentWindowModels } from '@/app/cc/windowChoices'
import { EMPTY_UPSTREAM, pickFromConfig } from '@/app/cc/upstream'
import type { CcSessionListItem } from '@/app/cc/types'
import { buildHandoffSnapshot } from '@/app/lib/cc/handoffSnapshot'

// Replay state updates without a DOM. Only the dialog's synthetic background load is mounted.
const hooks = vi.hoisted(() => ({ states: [] as unknown[], refs: [] as { current: unknown }[],
  effects: [] as (() => void)[], state: 0, ref: 0 }))
vi.mock('react', async original => ({
  ...await original<typeof import('react')>(),
  useRef: (current: unknown) => hooks.refs[hooks.ref++] ??= { current },
  useState: (initial: unknown) => {
    const index = hooks.state++
    if (!(index in hooks.states)) hooks.states[index] = typeof initial === 'function' ? initial() : initial
    return [hooks.states[index], (value: unknown) => {
      hooks.states[index] = typeof value === 'function' ? value(hooks.states[index]) : value
    }]
  },
  useCallback: (fn: unknown) => fn,
  useMemo: (fn: () => unknown) => fn(),
  useEffect: (fn: () => void) => { hooks.effects.push(fn) },
}))
const fetchMock = vi.fn<typeof fetch>()
const selected = buildHandoffSnapshot([{ kind: 'pinned', id: 'item', title: 'fixture', content: 'SELECTED' }])
const catalogue = { ok: true as const, models: [{ slug: 'gpt-fixture', displayName: 'GPT', reasoningEfforts: ['low'] }] }
function resetRender() { hooks.ref = hooks.state = 0; hooks.effects = [] }
beforeEach(() => {
  hooks.states = []; hooks.refs = []; resetRender()
  vi.stubGlobal('fetch', fetchMock.mockReset())
  vi.stubGlobal('window', { location: { href: 'http://localhost/cc' }, history: { replaceState: vi.fn() } })
})
afterEach(() => { vi.unstubAllGlobals() })

type Element = ReactElement<{ children?: unknown; onClick?: () => void; disabled?: boolean; 'aria-pressed'?: boolean }>
function buttons(node: unknown): Element[] {
  if (Array.isArray(node)) return node.flatMap(buttons)
  if (!node || typeof node !== 'object' || !('props' in node)) return []
  const element = node as Element
  return element.type === 'button' ? [element] : buttons(element.props.children)
}
it('keeps selected background while switching both rows and only offers CHAT on GPT handoff', async () => {
  fetchMock.mockImplementation(async url => Response.json(String(url).includes('buckets')
    ? [{ id: 'item', title: 'fixture', pinned: true, content: 'SELECTED' }] : []))
  const onConfirm = vi.fn()
  const render = (fromSessionId: string | null = null) => {
    resetRender()
    const all = buttons(CcHandoffDialog({ currentEngine: 'gpt_subscription', currentMode: 'work',
      fromSessionId, personaId: 'p', onConfirm, onClose: vi.fn() }))
    return (title: string) => all.find(b => b.props.children === title)?.props
  }
  expect(render()('GPT')?.['aria-pressed']).toBe(true)
  hooks.effects[0]()
  await vi.waitFor(() => expect(render()('开始新对话')?.disabled).toBe(false))
  expect(render()('工作')?.['aria-pressed']).toBe(true)
  render()('Claude')?.onClick?.()
  render()('闲聊')?.onClick?.()
  expect(render()('Claude')?.['aria-pressed']).toBe(true)
  render()('工作')?.onClick?.()
  render()('GPT')?.onClick?.()
  render()('开始新对话')?.onClick?.()
  expect(onConfirm.mock.calls[0][0]).toMatchObject({ engine: 'gpt_subscription', mode: 'work',
    fromSessionId: null, chatTurns: [], snapshot: selected })
  expect(fetchMock).toHaveBeenCalledTimes(3)
  expect(render('source')('Claude')).toBeUndefined()
  await Promise.resolve()
  render('source')('换窗开始')?.onClick?.()
  expect(onConfirm.mock.calls[1][0]).toMatchObject({ mode: 'chat', fromSessionId: 'source' })
})

const chat = () => { resetRender(); return useCcChat('p', false) }
const payload: HandoffPayload = { engine: 'gpt_subscription', mode: 'work', snapshot: selected, chatTurns: [], fromSessionId: null }
it.each(['chat', 'work'] as const)('creates GPT and Claude %s windows without mutating the source', async mode => {
  fetchMock.mockResolvedValueOnce(Response.json(catalogue)).mockResolvedValueOnce(Response.json({ ok: true }))
  chat().startNewSession()
  const source = chat().sessionId
  await chat().startWithHandoff({ ...payload, mode })
  const gpt = chat()
  expect(gpt).toMatchObject({ effectiveEngine: 'gpt_subscription', gptModel: 'gpt-fixture', mode, messages: [] })
  expect(gpt.sessionId).not.toBe(source)
  const sent = JSON.parse(String(fetchMock.mock.calls[1][1]?.body))
  expect(sent).toMatchObject({ session_id: gpt.sessionId, background_snapshot: selected, mode, model: 'gpt-fixture' })
  expect(sent).not.toHaveProperty('handoff_snapshot')
  await gpt.startWithHandoff({ ...payload, engine: 'cc', mode })
  expect(chat()).toMatchObject({ effectiveEngine: 'cc', gptModel: '', mode, messages: [] })
  expect(chat().pick.model).not.toBe('gpt-fixture')
  expect(chat().sessionId).not.toBe(gpt.sessionId)
  expect(fetchMock).toHaveBeenCalledTimes(2)
})
it('opens configuration in the new window if no GPT model is available and retries the same save', async () => {
  chat().startNewSession()
  const source = chat().sessionId
  fetchMock.mockResolvedValueOnce(Response.json({ ok: false })).mockRejectedValueOnce(new Error('lost'))
    .mockResolvedValueOnce(Response.json({ ok: false })).mockResolvedValueOnce(Response.json({ ok: true }))
  await expect(chat().startWithHandoff(payload)).rejects.toThrow('lost')
  expect(chat().sessionId).toBe(source)
  expect(await chat().startWithHandoff({ ...payload, snapshot: structuredClone(selected) })).toBe('configure-gpt')
  expect(fetchMock.mock.calls[1][1]?.body).toBe(fetchMock.mock.calls[3][1]?.body)
  expect(chat()).toMatchObject({ effectiveEngine: 'gpt_subscription', gptModel: '', mode: 'work', gptReady: false })
})
it('limits recent models to the same engine and persona, dropping stale providers and efforts', () => {
  const sessions = [{ source: 'cc', persona_id: 'p', model: 'claude-recent' },
    { source: 'cc', persona_id: 'other', model: 'other' }, { source: 'selfhost', model: 'other-engine' }] as CcSessionListItem[]
  const recent = recentWindowModels(sessions, 'p', 'cc')
  expect(recent).toEqual(['claude-recent'])
  const config = { ...EMPTY_UPSTREAM, defaultKind: 'subscription' as const, subscriptionModels: ['default', 'claude-recent'] }
  expect(newClaudePick(config, { ...pickFromConfig(config), model: 'removed' }, recent).model).toBe('claude-recent')
  expect(newGptPick(catalogue, { model: 'gpt-fixture', effort: 'low' }, [])).toEqual({ model: 'gpt-fixture', effort: 'low' })
  expect(newGptPick(catalogue, { model: 'gpt-fixture', effort: 'high' }, [])).toEqual({ model: 'gpt-fixture', effort: '' })
  expect(newGptPick(null, undefined, recent)).toEqual({ model: '', effort: '' })
})
