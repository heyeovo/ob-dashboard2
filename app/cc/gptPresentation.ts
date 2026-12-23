import type { GptUsage, GptError, GptDone, GptDisplayContext } from './types'

export function normalizeGptContext(value: unknown): GptDisplayContext | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const raw = value as Record<string, unknown>
  const number = (key: string) => typeof raw[key] === 'number' && Number.isFinite(raw[key])
    && Number(raw[key]) >= 0 ? Number(raw[key]) : null
  const context = { inputTokensEstimated: number('input_tokens_estimated'),
    applicationInputBudget: number('application_input_budget'), modelContextLimit: number('model_context_limit'),
    includedHistoryRounds: number('included_history_rounds'), omittedHistoryRounds: number('omitted_history_rounds'),
    ...(raw.input_tokens_actual !== undefined ? { inputTokensActual: number('input_tokens_actual'),
      outputTokensActual: number('output_tokens_actual') } : {}) }
  return Object.values(context).some(value => value !== null) ? context : null
}

/** Replayed done events use zero when the original duration is unavailable. */
export function normalizeGptElapsed(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null
}

export function gptTotalTokens(usage: GptUsage | null | undefined): number | null {
  return usage?.total_tokens ?? (usage?.input_tokens != null && usage.output_tokens != null
    ? usage.input_tokens + usage.output_tokens : null)
}

export function normalizeGptUsage(value: unknown): GptUsage | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const raw = value as Record<string, unknown>
  const number = (key: keyof GptUsage) => typeof raw[key] === 'number'
    && Number.isFinite(raw[key]) && Number(raw[key]) >= 0 ? Number(raw[key]) : null
  return { input_tokens: number('input_tokens'), output_tokens: number('output_tokens'),
    total_tokens: number('total_tokens'), cached_tokens: number('cached_tokens'), reasoning_tokens: number('reasoning_tokens') }
}

export function gptOutcomeNote(outcome: GptDone['outcome']): string {
  return outcome === 'completed' ? '已保存到 Haven'
    : outcome === 'cancelled' ? '已停止；部分回复已保存到 Haven' : '回复中断；已有内容已保存到 Haven'
}

export function isGptQuotaError(error: { message?: unknown; action?: unknown; code?: unknown }) {
  return error.action === 'usage_settings' || error.code === 'subscription_sharing_usage_limit_exceeded'
    || /sharing limit has been reached|subscription_sharing_usage_limit_exceeded/i.test(String(error.message || ''))
}

export function gptErrorNote(error: Pick<GptError, 'message' | 'action'> & { code?: string }): string {
  if (isGptQuotaError(error)) return 'ChatGPT 共享额度已用完，可在 ChatGPT 设置查看用量。重置时间未知。'
  const action = error.action === 'reconnect' ? '请在电脑管理工具重新授权，再通过 SSH 交接。'
    : error.action === 'enable_sharing' ? '请到 ChatGPT 设置开启共享授权。'
    : error.action === 'inspect' ? '请检查服务器配置并保留原授权文件。' : ''
  return [error.message, action].filter(Boolean).join(' ')
}
