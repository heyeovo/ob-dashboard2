import { describe, it, expect } from 'vitest'
import { parseWorkInput, workApproval, type WorkEvent } from '@/app/lib/gptWork/protocol'
import { applyWorkEvents } from '@/app/lib/gptWork/projection'
import { parseGptRequest } from '@/app/lib/gptSubscription/contract'
import type { CcMessage } from '@/app/cc/types'
const input = { session_id: 's', persona_id: 'p', request_id: 'r', text: 'task', model: 'fixture', expected_last_round_id: 0 }
const event = (seq: number, method: string, params: Record<string, unknown>): WorkEvent => ({ seq, type: 'native', runtime: 'codex_app_server', request_id: 'r', message: { method, params } })
describe('independent GPT work protocol', () => {
  it('keeps normal chat work rejection and excludes caller-controlled proxy/ownership', () => {
    expect(parseWorkInput(input)).toEqual(input)
    const ids = ['a'.repeat(32), 'b'.repeat(32)]
    expect(parseWorkInput({ ...input, text: '', attachment_ids: ids }).attachment_ids).toEqual(ids)
    for (const attachment_ids of [null, ['../file'], [...ids, ...ids], ['a','b','c','d','e'].map(x => x.repeat(32))]) {
      expect(() => parseWorkInput({ ...input, attachment_ids })).toThrow()
    }
    expect(() => parseWorkInput({ ...input, profile_id: 'other' })).toThrow()
    expect(() => parseWorkInput({ ...input, proxy_url: 'http://attacker' })).toThrow()
    expect(() => parseGptRequest({ ...input, mode: 'work' })).toThrow()
  })
  it('projects native items in real order and replaces delta text with authoritative completion', () => {
    const initial: CcMessage = { id: 'a', role: 'assistant', text: '', createdAt: 1 }
    const result = applyWorkEvents(initial, [
      event(1, 'item/agentMessage/delta', { itemId: 'i1', delta: 'Checking' }),
      event(2, 'item/started', { item: { type: 'commandExecution', id: 'exec', command: 'cat synthetic.txt', cwd: '/workspaces/s' } }),
      event(3, 'item/completed', { item: { type: 'commandExecution', id: 'exec', command: 'cat synthetic.txt', exitCode: 0, aggregatedOutput: '417' } }),
      event(4, 'item/completed', { item: { type: 'agentMessage', id: 'i1', text: 'Checked' } }),
    ])
    expect(result.text).toBe('Checked')
    expect(result.process?.map(e => e.type)).toEqual(['text', 'tool'])
    expect(result.process?.[1]).toMatchObject({ tool: { result: '417', status: 'completed' } })
  })
  it('does not label missing transport usage zero or saved', () => {
    const result = applyWorkEvents({ id: 'a', role: 'assistant', text: '', createdAt: 1 }, [])
    expect(result.gptUsage).toBeUndefined()
    expect(result.deliveryState).toBeUndefined()
  })
  it('shows command and native file diff before approval with distinct RPC identity', () => {
    const bash = workApproval('s', 'r', { expires_at: 1000, message: { id: 73, method: 'item/commandExecution/requestApproval', params: { itemId: 'exec1', command: 'git push origin main', cwd: '/workspaces/s' } } })
    expect(bash).toMatchObject({ command: 'git push origin main', kind: 'bash', id: 'codex:r:73' })
    const file = workApproval('s', 'r', { expires_at: 1000, message: { id: 'rpc-file', method: 'item/fileChange/requestApproval', params: { itemId: 'file1' } }, item: { changes: [{ path: '/workspaces/s/test.txt', diff: '-old\n+new' }] } })
    expect(file?.diff).toMatchObject({ added: 1, removed: 1 })
    expect(file?.filePath).toBe('/workspaces/s/test.txt')
    expect(file?.id).not.toContain('file1')
  })
})
it.each(['commandExecution', 'fileChange'])('keeps declined %s out of successful results', type => {
  const result = applyWorkEvents({ id: 'a', role: 'assistant', text: '', createdAt: 1 }, [
    event(1, 'item/completed', { item: { type, id: 'denied', status: 'declined' } }),
  ])
  expect(result.process?.[0]).toMatchObject({ tool: { status: 'error', error: '已拒绝操作' } })
})
