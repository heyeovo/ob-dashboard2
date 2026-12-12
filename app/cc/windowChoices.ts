import type { CcEngine, CcSessionListItem, GptModelsResponse } from './types'
import type { CcMode } from '@/app/lib/ccModes'
import { modelsFor, pickFromConfig, type CcUpstreamConfig, type CcUpstreamPick } from './upstream'

export function seg(on: boolean) {
  return `flex-1 rounded-[var(--radius-md)] border px-2 py-1.5 text-meta transition-colors disabled:opacity-50 ${
    on
      ? 'border-[var(--color-primary)] bg-[var(--color-primary-muted)] text-[var(--color-text-heading)]'
      : 'border-[var(--color-border)] bg-[var(--color-surface)] text-[var(--color-text-secondary)]'
  }`
}

export function windowHint(engine: CcEngine, mode: CcMode) {
  if (engine === 'gpt_subscription') return mode === 'work'
    ? 'Codex 可在独立工作区读写文件、运行命令。自动召回默认关闭。'
    : '使用 GPT 订阅聊天，不启动 Codex。'
  if (engine === 'selfhost') return '使用自建引擎，沿用本窗的记忆召回设置。'
  return mode === 'work'
    ? 'Claude Code 可读写文件、运行命令。自动召回默认关闭。'
    : '使用 Claude 聊天，不启用 Claude Code 的文件和命令工具。'
}

export function recentWindowModels(sessions: CcSessionListItem[], persona: string, engine: CcEngine) {
  return sessions.filter(s => s.source === engine && (!s.persona_id || s.persona_id === persona) && !s.deleted_at && s.model)
    .sort((a, b) => b.last_at.localeCompare(a.last_at)).map(s => s.model)
}

export function newClaudePick(config: CcUpstreamConfig, previous: CcUpstreamPick | undefined, recent: string[]) {
  if (previous && modelsFor(config, previous.kind, previous.providerId).includes(previous.model)) return previous
  const fallback = pickFromConfig(config)
  const candidates = modelsFor(config, fallback.kind, fallback.providerId)
  const model = recent.find(name => candidates.includes(name))
    || (candidates.includes(fallback.model) ? fallback.model : candidates[0])
  return model ? { ...fallback, model } : fallback
}

export type GptPick = { model: string; effort: string }
export function newGptPick(catalogue: GptModelsResponse | null, previous: GptPick | undefined, recent: string[]): GptPick {
  const models = catalogue?.ok ? catalogue.models.filter(m => m.slug?.trim()) : []
  const match = models.find(m => m.slug === previous?.model)
  if (match && previous) return { model: match.slug,
    effort: match.reasoningEfforts?.includes(previous.effort) ? previous.effort : '' }
  return { model: recent.find(name => models.some(m => m.slug === name)) || models[0]?.slug || '', effort: '' }
}
