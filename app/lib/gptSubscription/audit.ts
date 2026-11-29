import { createHash } from 'node:crypto'
import type { GptInput, GptModelInput } from './transport'
import type { GptAuditSnapshot } from './auditTypes'

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`).join(',')}}`
  return JSON.stringify(value)
}
const hash = (value: string) => createHash('sha256').update(value).digest('hex')
const digest = (value: string) => ({ hash: hash(value), bytes: Buffer.byteLength(value, 'utf8') })
export function gptModelBodyHash(input: GptModelInput) {
  return hash(canonicalJson({ ...input, store: false, stream: true }))
}

export function buildGptAudit(model: string, assembled: {
  instructions: string; input: GptInput[]; context: Record<string, unknown>
  auditParts: Record<string, string>; sourceRounds: Array<number | null>
}, payload?: GptModelInput): GptAuditSnapshot {
  let prefix = hash(assembled.instructions)
  const body = { ...(payload || { model, instructions: assembled.instructions, input: assembled.input }), store: false, stream: true }
  const entries = Object.entries(body)
  const settings = (accept: (key: string) => boolean) => digest(canonicalJson(Object.fromEntries(entries.filter(([key]) => accept(key)))))
  return {
    version: 1, algorithm: 'sha256-json-sorted-v1', model,
    body_hash: gptModelBodyHash(payload || { model, instructions: assembled.instructions, input: assembled.input }),
    instructions: digest(assembled.instructions),
    parts: Object.fromEntries(Object.entries(assembled.auditParts).map(([key, text]) => [key, digest(text)])),
    request_settings: {
      tools: settings(key => key === 'tools'),
      reasoning: settings(key => key === 'reasoning'),
      cache: settings(key => key.startsWith('prompt_cache_')),
      other: settings(key => !['model', 'instructions', 'input', 'tools', 'reasoning'].includes(key) && !key.startsWith('prompt_cache_')),
    },
    messages: assembled.input.map((message, index) => {
      const item = digest(canonicalJson(message))
      prefix = hash(`${prefix}\n${item.hash}`)
      return { ...item, role: message.role, source_round_id: assembled.sourceRounds[index], prefix_hash: prefix }
    }),
    context: assembled.context,
  }
}
