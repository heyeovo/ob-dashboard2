import type { CcMessage, CcProcessEvent } from '@/app/cc/types'
import { nativeTool, type WorkEvent } from './protocol'
import { buildStableDisplaySegments } from '../cc/displaySegments'

export function applyWorkEvents(message: CcMessage, events: WorkEvent[]): CcMessage {
  const items = { ...message.gptWorkItems }
  let process: CcProcessEvent[] = [...message.process || []]
  let next = { ...message, gptWorkItems: items }
  for (const event of events) {
    // Keep the cursor with its projection. A window restored without its draft must replay from zero.
    if (event.seq <= (next.gptWorkSeq || 0)) continue
    next.gptWorkSeq = event.seq
    const method = event.message?.method
    const p = event.message?.params || {}
    const item = p.item as Record<string, unknown> | undefined
    if (method === 'item/agentMessage/delta' && typeof p.delta === 'string') {
      const key = String(p.itemId)
      items[key] = (items[key] || '') + p.delta
      const index = process.findIndex(e => e.type === 'text' && e.id === key)
      if (index < 0) process.push({ type: 'text', id: key, text: items[key] })
      else process[index] = { type: 'text', id: key, text: items[key] }
    }
    if (method === 'item/completed' && item?.type === 'agentMessage') {
      const key = String(item.id)
      items[key] = String(item.text || '')
      const index = process.findIndex(e => e.type === 'text' && e.id === key)
      const text: CcProcessEvent = { type: 'text', id: key, text: items[key] }
      if (index < 0) process.push(text); else process[index] = text
    }
    const tool = nativeTool(event)
    if (tool) {
      const index = process.findIndex(e => e.type === 'tool' && e.id === tool.id)
      const entry: CcProcessEvent = { type: 'tool', id: tool.id, tool }
      if (index < 0) process.push(entry); else process[index] = entry
    }
    if (method === 'item/commandExecution/outputDelta') {
      process = process.map(entry => entry.type === 'tool' && entry.id === p.itemId
        ? { ...entry, tool: { ...entry.tool, result: (entry.tool.result || '') + String(p.delta || '') } } : entry)
    }
    if (event.type === 'transport_error') next = { ...next, deliveryNote: `工作已停止：${event.code || '传输异常'}；正在核对保存。`, interrupted: true }
    if (event.type === 'save_error') next = { ...next, deliveryNote: '工作结果正在重试保存；不会重新执行命令。' }
    if (event.type === 'inference_completed') {
      if (event.prewarm) continue
      const input = (next.gptUsage?.input_tokens || 0) + Number(event.input_tokens)
      const output = (next.gptUsage?.output_tokens || 0) + Number(event.output_tokens)
      next = { ...next, gptUsage: { input_tokens: input, output_tokens: output,
        cached_tokens: (next.gptUsage?.cached_tokens || 0) + Number(event.cached_tokens), total_tokens: input + output, reasoning_tokens: null } }
    }
  }
  const text = Object.values(items).join('\n\n')
  return { ...next, text, process, displaySegments: buildStableDisplaySegments(text, false).segments }
}
