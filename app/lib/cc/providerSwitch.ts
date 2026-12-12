import { randomUUID } from 'node:crypto'
import type { SessionStoreEntry } from '@anthropic-ai/claude-agent-sdk'
import type { HavenConversationSession, HavenTurn } from '@/app/lib/havenTurns'
import type { TurnConfig } from './ccOptions'
import {
  captureLocalTranscript, cloneRollingTranscriptForSession, openRollingHistoryResume,
  RollingSeedStore, seedDiagnostic, stripStaleSystemReminders, transcriptEnvelopes,
  type RollingHistorySeed,
} from './rollingHistory'
import {
  createArchiveRevisionSeed, markArchiveEntries, readRollingArchive,
} from './rollingArchive'

type Lanes = HavenConversationSession['cc_lanes']

/** Use the last committed lane in this window, never the browser's last selection. */
export function latestApiSource(lanes: Lanes | undefined, target: string) {
  if (!target.startsWith('api:') || !lanes) return null
  const [latest, second] = Object.entries(lanes)
    .filter(([, lane]) => Number(lane.seen_round_id) > 0)
    .sort((a, b) => Number(b[1].seen_round_id) - Number(a[1].seen_round_id))
  if (!latest || latest[0] === target || !latest[0].startsWith('api:')) return null
  const [laneId, lane] = latest
  const through = Number(lane.seen_round_id)
  if (!Number.isSafeInteger(through) || through === Number(second?.[1].seen_round_id)) return null
  const sessionId = String(lane.cc_session_id || '').trim()
  if (!sessionId) throw new Error('上一条中转线路缺少会话记录，请先切回原线路检查。')
  return { laneId, sessionId, through, revision: Number(lane.context_revision || 0) }
}

export type ApiSource = NonNullable<ReturnType<typeof latestApiSource>>

/** A signature belongs to the original upstream. Keep text, media and paired tools intact. */
function portableEntries(entries: SessionStoreEntry[]) {
  let removed = 0
  const portable = entries.flatMap(entry => {
    if (entry.type !== 'assistant') return [entry]
    const message = entry.message as Record<string, unknown> | undefined
    if (!Array.isArray(message?.content)) return [entry]
    const content = message.content.filter(block => {
      const thinking = block?.type === 'thinking' || block?.type === 'redacted_thinking'
      if (thinking) removed++
      return !thinking
    })
    return content.length ? [{ ...entry, message: { ...message, content } }] : []
  })
  return { entries: portable, removed }
}

function sanitize(entries: SessionStoreEntry[]) {
  // Never relink the prefix before a compaction boundary to the active conversation.
  const boundary = entries.findLastIndex(e => e.type === 'system' && e.subtype === 'compact_boundary')
  const active = entries.slice(boundary + 1).filter(e =>
    !e.isSidechain && ['user', 'assistant', 'attachment'].includes(String(e.type)))
  const result = portableEntries(stripStaleSystemReminders(active).entries)
  if (!result.entries.some(e => e.type === 'user')) {
    throw new Error('没有可接续的中转站原生消息，已保留原会话。')
  }
  return result
}

// Native logs can include an attempted turn after the last saved answer. Do not
// replay it as conversation, or pair it with the next provider's new question.
function committedPrefix(entries: SessionStoreEntry[], uuid: string) {
  if (!uuid) return entries
  const { envelopes } = transcriptEnvelopes(entries)
  const i = envelopes.findIndex(group => group.entries.some(e => e.uuid === uuid || e.ob2ArchiveUuid === uuid))
  if (i < 0 || !envelopes[i + 1]) return entries
  return entries.slice(0, entries.indexOf(envelopes[i + 1].entries[0]))
}

export async function prepareApiSwitch(
  windowId: string, source: ApiSource, config: TurnConfig, checkpoint?: HavenTurn,
): Promise<{ seed: RollingHistorySeed | null; archive?: SessionStoreEntry[] }> {
  if (windowId !== config.sessionId || source.laneId === config.laneId ||
      !source.laneId.startsWith('api:') || config.cred !== 'api' || !config.laneId.startsWith('api:')) {
    throw new Error('中转站切换的窗口或线路不匹配')
  }
  const raw = checkpoint?.raw_json ? JSON.parse(checkpoint.raw_json) : null
  if (checkpoint && (checkpoint.session_id !== windowId || checkpoint.round_id !== source.through ||
      checkpoint.source !== 'cc' || raw?.cred_mode === 'subscription' ||
      (raw?.cc_lane_id && raw.cc_lane_id !== source.laneId))) {
    throw new Error('上一条中转线路和已保存的对话不一致，请刷新窗口后重试。')
  }
  const lastUuid = String(raw?.cc_turn_uuid || '')
  const rolling = config.rollingHistory !== undefined
  const sourceId = source.sessionId
  const key = { havenSessionId: windowId, laneId: source.laneId }
  const storedArchive = rolling ? await readRollingArchive(key) : null
  let entries = await captureLocalTranscript(sourceId, config.cwd)
  if (!entries?.length && rolling) {
    const stored = openRollingHistoryResume(sourceId)
    if (stored) entries = await stored.sessionStore.load({ projectKey: '', sessionId: sourceId })
  }
  if (!entries?.length && !storedArchive?.length) {
    throw new Error('未找到上一条中转线路的原生对话，已停止切换。请切回原线路检查上下文。')
  }

  entries = committedPrefix(entries || [], lastUuid)
  let archive: SessionStoreEntry[] | undefined
  let revisionDiagnostic: RollingHistorySeed['diagnostic']
  if (rolling) {
    const saved = committedPrefix(storedArchive || [], lastUuid)
    const marked = markArchiveEntries(saved, entries)
    entries = marked.entries
    // Include the source archive even for dates currently hidden. Only the active
    // revision goes to the SDK. The target archive is updated after a successful turn.
    const all = storedArchive
      ? [...saved, ...marked.appended]
      : marked.entries.filter(e => e.ob2ArchiveUuid)
    archive = portableEntries(all).entries
    if (source.revision !== config.contextRevision || !entries.length) {
      const seed = createArchiveRevisionSeed(archive, config.rollingContext || {
        timezone: 'Asia/Shanghai', day_start_hour: 4, day_modes: {},
      }, config.rollingHistory || [], {
        cwd: config.cwd, fallbackModel: config.sdkModel || config.model, sourceSessionId: sourceId,
      })
      if (!seed) return { seed: null, archive }
      revisionDiagnostic = seed.diagnostic
      entries = seed.entries
    }
  }

  const active = sanitize(entries)
  const resumeFrom = randomUUID()
  const copy = cloneRollingTranscriptForSession(active.entries, resumeFrom)
  return {
    archive,
    seed: {
      resumeFrom, entries: copy, source: 'provider_switch',
      sessionStore: new RollingSeedStore(resumeFrom, copy),
      diagnostic: seedDiagnostic(copy, {
        sourceSessionId: sourceId,
        sourceEntryCount: revisionDiagnostic?.sourceEntryCount ?? entries.length,
        days: revisionDiagnostic?.days,
        bodyRestoredTurnCount: revisionDiagnostic?.bodyRestoredTurnCount ?? 0,
        imagePrunedBlockCount: revisionDiagnostic?.imagePrunedBlockCount ?? 0,
        memoryRecallPrunedBlockCount: revisionDiagnostic?.memoryRecallPrunedBlockCount ?? 0,
        attachmentPrunedBlockCount: revisionDiagnostic?.attachmentPrunedBlockCount ?? 0,
        retainedEnvelopeCount: transcriptEnvelopes(copy).envelopes.length,
        thinkingPrunedBlockCount: active.removed,
      }),
    },
  }
}
