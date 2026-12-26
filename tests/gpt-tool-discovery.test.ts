import { expect, it, vi } from 'vitest'
import { createSelfhostMcpRuntime } from '@/app/lib/selfhost/mcp'

const state = vi.hoisted(() => ({ active: 0, peak: 0, closed: 0 }))
vi.mock('@/app/lib/ccMcp', () => ({ loadMcpConfig: async () => ({
  servers: ['a', 'b', 'bad', 'c', 'd'].map(name => ({
    name, transport: 'http', enabled: true, permission: 'allow', tools: [],
  })),
}) }))
vi.mock('@/app/lib/windowMcp', () => ({ windowMcpConfig: (value: unknown) => value }))
vi.mock('@/app/lib/cc/builtInMcp', () => ({ builtInMcpServers: () => ({}) }))
vi.mock('@/app/lib/ccMcpDiscovery', () => ({
  createMcpTransport: (server: { name: string }) => server.name,
  safeMcpError: () => 'fixture',
}))
vi.mock('@modelcontextprotocol/sdk/client/index.js', () => ({
  Client: class {
    name = ''
    async connect(name: string) {
      this.name = name
      state.peak = Math.max(state.peak, ++state.active)
      await new Promise(resolve => setTimeout(resolve, name === 'a' ? 15 : 1))
      state.active--
      if (name === 'bad') throw new Error('synthetic')
    }
    async listTools() { return { tools: [{ name: this.name === 'a' ? 'room' : 'read' }] } }
    async close() { state.closed++ }
  },
}))

it('bounds parallel discovery and preserves config order, failure isolation and cleanup', async () => {
  const runtime = await createSelfhostMcpRuntime(undefined, {}, { interactive: true, sessionId: 'test' })
  expect(runtime.tools[0]).toMatchObject({ remoteName: 'room', roomAllowed: true })
  expect(state.peak).toBe(4)
  expect(runtime.tools.map(t => t.serverName)).toEqual(['a', 'b', 'c', 'd'])
  expect(runtime.warnings).toEqual([{ server: 'bad', error: 'fixture' }])
  await runtime.close()
  expect(state.closed).toBe(5)
})

it('keeps Room in chat and excludes it from work discovery and execution', async () => {
  const { openGptTools } = await import('@/app/lib/gptSubscription/tools')
  const signal = new AbortController().signal
  const chat = await openGptTools('chat', {}, signal, { background: false, personaId: 'p' })
  const work = await openGptTools('work', {}, signal, { background: false, personaId: 'p', work: true })
  try {
    expect(chat.roomEnabled).toBe(true)
    expect(work.hasRoom).toBe(false)
    const name = chat.namespaces[0].tools[0].name
    expect(work.namespaces.flatMap(group => group.tools.map(t => t.name))).not.toContain(name)
    const emit = vi.fn()
    await work.execute([{ type: 'function_call', call_id: 'r', name, arguments: '{}' }], emit, () => null)
    expect(emit.mock.calls.at(-1)?.[0].status).toBe('denied')
  } finally {
    await chat.close()
    await work.close()
  }
})
