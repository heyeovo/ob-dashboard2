import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import CcTopbar from '@/app/cc/CcTopbar'
import type { CcChatScope } from '@/app/cc/CcChatScope'

// Render the expanded picker, which the closed header tests never mount.
vi.mock('react', async importOriginal => {
  const react = await importOriginal<typeof import('react')>()
  return { ...react, useState: (initial: unknown) => react.useState(initial === false ? true : initial) }
})
vi.mock('@/app/lib/chatDisplayPreferences', () => ({
  useChatDisplayPreferences: () => ({ showRuntimeInfo: false }),
}))

function expanded(mode: 'chat' | 'work', reasoningEfforts?: string[], engine = 'gpt_subscription') {
  const scope = {
    chat: {
      effectiveEngine: engine, mode, gptModel: 'test-sol', gptEffort: '',
      gptAccount: { ready: true, models: { ok: true, models: [
        { slug: 'test-sol', reasoningEfforts, defaultReasoningEffort: reasoningEfforts?.[0] },
      ] } },
      pick: { kind: 'subscription', model: 'test-cc', effort: 'medium' },
      upstream: { subscriptionModels: ['test-cc'] }, stats: { turnCount: 1 },
    },
    people: { active: { name: 'Name', initial: 'N' } }, metrics: {},
  } as unknown as CcChatScope
  return renderToStaticMarkup(createElement(CcTopbar, { scope }))
}

it.each(['chat', 'work'] as const)('opens the GPT picker in a %s window without losing the default effort', mode => {
  const html = expanded(mode, ['medium', 'xhigh'])
  expect(html).toContain('role="menu"')
  expect(html).toContain(`>${mode.toUpperCase()}</span>`)
  expect(html).toContain('GPT 订阅 · test-sol · Medium（默认）')
  expect(html).toContain('>上游默认</button>')
  expect(html).toContain('>Medium</button>')
  expect(html).toContain('>XHigh</button>')
})

it('offers the upstream default when the model has no effort list', () => {
  expect(expanded('chat')).toContain('>上游默认</button>')
})

it('preserves the CC picker labels without adding a GPT default', () => {
  const html = expanded('work', undefined, 'cc')
  expect(html).toContain('>Medium</button>')
  expect(html).toContain('>XHigh</button>')
  expect(html).not.toContain('上游默认')
})
