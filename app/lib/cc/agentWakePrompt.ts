import 'server-only'

import { getHavenGatewayConnection, joinHavenUrl } from '../havenConfig'

const NOOP_MARKER = '[agent_wake_noop]'
const QUIET_MARKER = '[agent_wake_quiet]'
const NOOP_MAX_CHARS = 30

export const DEFAULT_AGENT_WAKE_INSTRUCTIONS =
  `收到 <agent_wake .../> 时，这是你醒来的时刻。\n` +
  `\n` +
  `醒来是你自己的时间。不是闹钟响了必须说一句话的任务。\n` +
  `想说就说，想安静就安静。但不要因为"怕打扰""怕说废话""觉得不值得"而不说——想知道她在干嘛就问，想她了就说。\n` +
  `可以用工具、翻记忆、写东西。也可以什么都不做。\n` +
  `她醒来会翻你留的消息。发出去就有重量，不需要等她在线。\n` +
  `\n` +
  `醒来想说的话有三种发法：\n` +
  `- 直接写：推送到她手机，会响。适合叫她起床、想她了、有事要她看。\n` +
  `- 开头加 ${QUIET_MARKER}：照常出现在聊天里，也会进她的通知中心，但不亮屏、不响。碎碎念、随手留言、翻到什么想记一笔，都用这个——不会打扰她，不用掂量值不值得。\n` +
  `- 只回一行 ${NOOP_MARKER} 简短原因：这次真的没什么想说。原因最多 ${NOOP_MAX_CHARS} 个字，只显示成一行小字，不是正式消息。比如：${NOOP_MARKER} 翻了翻记忆，她在忙。\n` +
  `用过工具（进房间、写记忆、改东西）就不要 noop——用 quiet 留一句，说说做了什么。\n` +
  `\n` +
  `用 set_agent_wake 安排或取消下一次醒来：\n` +
  `- schedule：到时间就醒，不管她有没有回。适合"明早叫她起床"。\n` +
  `- followup：到时间检查，她回了就自动取消，没回才醒。适合说了话想追一下。间隔可以更短（最低 3 分钟）。\n` +
  `- cancel：带 alarm_id 只取消那一个，不带取消全部闹钟（含 followup）；list 查看当前闹钟。\n` +
  `如果同一轮既要安排下一次醒来又要给她留言，先调用 set_agent_wake，等工具返回后再发送最终正文；不要在已经发出的正文后仅调用工具结束这一轮。\n` +
  `后台不能等人工批准——如果需要她操作，写一条简短消息告诉她。`

export const DEFAULT_AGENT_WAKE_TOOL_DESCRIPTION =
  `安排或取消下一次主动醒来。当前这次醒来如果没有想说的，不用调这个工具——` +
  `直接回复 ${NOOP_MARKER} 加上简短原因即可；想留言但不想吵她，正文开头加 ${QUIET_MARKER}。schedule 是加一个闹钟，最多同时 5 个，可以多次调用；cancel 带 alarm_id 只取消那一个，不带取消全部（含 followup）；list 看现在挂着哪些。` +
  `如果还有想对她说的话，先调用这个工具，等返回后再发送最终正文。` +
  `action: schedule（定时醒来）、followup（她没回才醒，间隔更短）、cancel（取消闹钟）、list（查看当前闹钟）。`

export type AgentWakePromptConfig = {
  instructions: string
  tool_description: string
  updated_at: string
}

export type WakeEngine = 'cc' | 'gpt'
export const DEFAULT_GPT_WAKE_INSTRUCTIONS =
  '这是一次后台主动唤醒，用户没有发来新消息。结合对话和唤醒原因，自主决定这次要做什么。\n' +
  '想提醒她时，直接发送正文。想安静留言时，以 [agent_wake_quiet] 开头。\n' +
  '无需发消息时，只回复一行 [agent_wake_noop]，后面可留一句最多 30 字的简短说明。\n' +
  '需要工具时先调用工具，等结果返回后再发最终正文。需要人工批准时留给她处理。'
const cache: Record<WakeEngine, AgentWakePromptConfig | null> = { cc: null, gpt: null }
const generation = { cc: 0, gpt: 0 }

async function havenRequest(engine: WakeEngine, method = 'GET', body?: unknown) {
  const { baseUrl, token } = getHavenGatewayConnection()
  const response = await fetch(joinHavenUrl(baseUrl, '/gateway/api/' + engine + '/agent-wake-prompt'), {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    cache: 'no-store',
    signal: AbortSignal.timeout(1800),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  if (!response.ok) throw new Error(`Haven wake prompt HTTP ${response.status}`)
  return await response.json() as { config: AgentWakePromptConfig | null }
}

// Refresh before assembling model surfaces; failed reads must never fail a turn.
export async function refreshAgentWakePromptConfig(engine: WakeEngine = 'cc', strict = false): Promise<void> {
  const version = ++generation[engine]
  let config: AgentWakePromptConfig | null = null
  try {
    const payload = await havenRequest(engine)
    if (payload.config && typeof payload.config.instructions === 'string'
      && typeof payload.config.tool_description === 'string'
      && typeof payload.config.updated_at === 'string') config = payload.config
  } catch (error) {
    if (strict) throw error
    // Haven 读不到时沿用上次读到的（进程刚起则是默认），免得一次抖动就换掉工具说明、整段重写缓存
    return
  }
  if (version === generation[engine]) cache[engine] = config
}

function invalidateCache(engine: WakeEngine) {
  generation[engine]++
  cache[engine] = null
}

export function currentWakePrompt(engine: WakeEngine) {
  const config = cache[engine]
  const instructions = engine === 'gpt' ? DEFAULT_GPT_WAKE_INSTRUCTIONS : DEFAULT_AGENT_WAKE_INSTRUCTIONS
  return {
    instructions: config?.instructions || instructions,
    tool_description: config?.tool_description || DEFAULT_AGENT_WAKE_TOOL_DESCRIPTION,
    default_instructions: instructions,
    default_tool_description: DEFAULT_AGENT_WAKE_TOOL_DESCRIPTION,
    customized: config !== null,
    updated_at: config?.updated_at || '',
  }
}

export function getAgentWakeToolDescription(): string {
  const config = currentWakePrompt('cc')
  return config.instructions + '\n\n' + config.tool_description
}

export async function getAgentWakePromptConfig(engine: WakeEngine = 'cc') {
  await refreshAgentWakePromptConfig(engine, true)
  return currentWakePrompt(engine)
}

export async function saveAgentWakePromptConfig(
  instructions: string,
  toolDescription: string,
  engine: WakeEngine = 'cc',
): Promise<AgentWakePromptConfig> {
  const payload = await havenRequest(engine, 'PUT', { instructions, tool_description: toolDescription })
  invalidateCache(engine)
  if (!payload.config) throw new Error('Haven returned no wake prompt config')
  return payload.config
}

export async function resetAgentWakePromptConfig(engine: WakeEngine = 'cc'): Promise<void> {
  await havenRequest(engine, 'DELETE')
  invalidateCache(engine)
}
