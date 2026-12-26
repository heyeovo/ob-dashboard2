import { describe, expect, it, vi } from 'vitest'
import * as havenTurns from '@/app/lib/havenTurns'
import { loadMcpConfig } from '@/app/lib/ccMcp'
import { DEFAULT_WEB_SETTINGS } from '@/app/cc/webSettings'
import {
  buildCcOptions,
  cacheRelevantFingerprint,
  CACHE_STABLE_WEB_TOOLS,
  claudeToolAudit,
  sdkModelForProvider,
  setTurnWebSettings,
  setWriteDirs,
  thinkingConfigForModel,
  type TurnConfig,
} from '@/app/lib/cc/ccOptions'
import {
  AGENT_WAKE_SERVER_NAME,
  beginAgentWakeTurn,
  endAgentWakeTurn,
} from '@/app/lib/cc/agentWakeTool'

function config(mode: TurnConfig['mode']): TurnConfig {
  return {
    sessionId: 'prompt-test',
    mode,
    personaAppend: '统一的协作者基础提示词',
    systemPromptKey: 'prompt-key',
    modelSurfaceKey: 'surface-key',
    mcpDefinitionKey: 'mcp-v1',
    cwd: 'C:\\workspace',
    additionalDirectories: [],
    sdkModel: 'test-model',
    effort: '',
    thinking: true,
    sdkMcpServers: {},
    disabledTools: [],
    webSettings: DEFAULT_WEB_SETTINGS,
    permanentAllowRules: [],
    cred: 'api',
    laneId: 'api:default',
    envOverrides: {},
    model: 'test-model',
    providerId: '',
    providerLabel: '',
  }
}

describe('cc 基础提示词渠道一致性', () => {
  it('订阅固定模型不改写，API 中转仍使用 1M 映射', () => {
    expect(sdkModelForProvider('claude-opus-4-6', 'subscription')).toBe('claude-opus-4-6')
    expect(sdkModelForProvider('provider-opus-4-6', 'api')).toBe('opus[1m]')
  })

  it('为 4.6+ 显式开启 adaptive thinking，并兼容旧模型', () => {
    expect(thinkingConfigForModel('claude-opus-4-6', true)).toEqual({
      type: 'adaptive', display: 'summarized',
    })
    expect(thinkingConfigForModel('opus[1m]', true)).toEqual({
      type: 'adaptive', display: 'summarized',
    })
    expect(thinkingConfigForModel('claude-opus-4-5-20251101', true)).toEqual({
      type: 'enabled', budgetTokens: 10_000, display: 'summarized',
    })
    for (const m of ['claude-fable-5-2', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-mythos-5']) {
      expect(thinkingConfigForModel(m, true)).toEqual({ type: 'adaptive', display: 'summarized' })
    }
    expect(thinkingConfigForModel('claude-haiku-4-5', true)).toEqual({
      type: 'enabled', budgetTokens: 10_000, display: 'summarized',
    })
    expect(thinkingConfigForModel('unknown-provider-model', true)).toBeUndefined()
    expect(thinkingConfigForModel('claude-opus-4-6', false)).toEqual({ type: 'disabled' })
  })

  it('把显式 thinking 配置交给 Agent SDK', () => {
    const adaptive = config('chat')
    adaptive.sdkModel = 'claude-opus-4-6'
    expect(buildCcOptions(adaptive, null).thinking).toEqual({
      type: 'adaptive', display: 'summarized',
    })
    adaptive.thinking = false
    expect(buildCcOptions(adaptive, null).thinking).toEqual({ type: 'disabled' })
  })

  it('闲聊模式只注入一次协作者配置', () => {
    expect(buildCcOptions(config('chat'), null).systemPrompt).toEqual({
      type: 'custom',
      prompt: '统一的协作者基础提示词',
      snapshot: false,
    })
  })

  it('CC 记忆只给工作模式，闲聊关掉', () => {
    expect((buildCcOptions(config('chat'), null).settings as { autoMemoryEnabled?: boolean }).autoMemoryEnabled).toBe(false)
    expect(buildCcOptions(config('work'), null).settings).not.toHaveProperty('autoMemoryEnabled')
  })

  it('工作模式把同一份配置追加到 Claude Code 预设', () => {
    expect(buildCcOptions(config('work'), null).systemPrompt).toEqual({
      type: 'preset',
      preset: 'claude_code',
      append: '统一的协作者基础提示词',
      snapshot: false,
    })
  })

  it('续接原会话时仍允许两种模式读取最新提示词', () => {
    for (const mode of ['chat', 'work'] as const) {
      const next = config(mode)
      next.personaAppend = '更新后的协作者提示词'
      expect(buildCcOptions(next, 'existing-claude-session')).toMatchObject({
        resume: 'existing-claude-session',
        systemPrompt: { snapshot: false },
      })
    }
  })

  it('固定注入进程内 wake 工具，不随普通 MCP 清单变化', () => {
    const options = buildCcOptions(config('chat'), null)
    expect(options.mcpServers).toHaveProperty(AGENT_WAKE_SERVER_NAME)
  })

  it("yanzhi's files 只注入闲聊模式，工作模式不重复加载", () => {
    expect(buildCcOptions(config('chat'), null).mcpServers).toHaveProperty('yanzhi')
    expect(buildCcOptions(config('work'), null).mcpServers).not.toHaveProperty('yanzhi')
  })

  it("yanzhi's files 默认自动允许，不弹批准卡", async () => {
    const sessionSpy = vi.spyOn(havenTurns, 'getConversationSession').mockResolvedValue({ ok: true, session: { mcp_overrides: {} } } as never)
    vi.stubEnv('OMBRE_GATEWAY_TOKEN', 'test-token')
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ config: { version: 1, servers: [], builtIns: {} } }))))
    await loadMcpConfig()
    const options = buildCcOptions(config('chat'), null)
    const preTool = options.hooks?.PreToolUse?.[0]?.hooks?.[0]
    const decision = await preTool!(
      { hook_event_name: 'PreToolUse', tool_name: 'mcp__yanzhi__files', tool_input: { action: 'list' } } as never,
      undefined,
      { signal: new AbortController().signal },
    )
    expect(decision).toMatchObject({
      hookSpecificOutput: { permissionDecision: 'allow' },
    })
    sessionSpy.mockRestore()
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
  })

  it('闲聊模式不注入文件和命令工具，工作模式保持完整工具', () => {
    const chat = config('chat')
    const work = config('work')
    expect(buildCcOptions(chat, null).tools).toEqual(CACHE_STABLE_WEB_TOOLS)
    expect(buildCcOptions(chat, null).allowedTools).toEqual(['WebSearch'])
    expect(claudeToolAudit('chat').tools.map(tool => tool.name)).toEqual(CACHE_STABLE_WEB_TOOLS)
    expect(buildCcOptions(work, null).tools).toEqual(expect.arrayContaining([
      ...CACHE_STABLE_WEB_TOOLS, 'Read', 'Grep', 'Glob', 'Write', 'Edit', 'Bash',
    ]))
    expect(claudeToolAudit('work').tools.map(tool => tool.name)).toEqual(buildCcOptions(work, null).tools)
    expect(cacheRelevantFingerprint(chat).toolsHash)
      .not.toBe(cacheRelevantFingerprint(work).toolsHash)
    expect(cacheRelevantFingerprint(chat).modelSurfaceHash)
      .toBe(cacheRelevantFingerprint(work).modelSurfaceHash)
  })

  it('联网开关不改变同一模式的 cache-relevant 工具定义或 fingerprint', () => {
    const enabled = config('chat')
    const disabled = config('chat')
    disabled.webSettings = { ...DEFAULT_WEB_SETTINGS, searchEnabled: false, fetchEnabled: false }
    expect(buildCcOptions(enabled, null).tools).toEqual(CACHE_STABLE_WEB_TOOLS)
    expect(buildCcOptions(disabled, null).tools).toEqual(buildCcOptions(enabled, null).tools)
    expect(buildCcOptions(enabled, null).allowedTools).toEqual(['WebSearch'])
    expect(buildCcOptions(disabled, null).allowedTools).toEqual(buildCcOptions(enabled, null).allowedTools)
    expect(cacheRelevantFingerprint(enabled)).toEqual(cacheRelevantFingerprint(disabled))
  })

  it('模型可见 MCP 定义变化只改变 request-prefix，不触发 transcript 迁移', () => {
    const before = config('chat')
    const after = config('chat')
    after.mcpDefinitionKey = 'mcp-v2-with-new-instructions'
    expect(cacheRelevantFingerprint(before).mcpToolsHash)
      .not.toBe(cacheRelevantFingerprint(after).mcpToolsHash)
    expect(cacheRelevantFingerprint(before).modelSurfaceHash)
      .toBe(cacheRelevantFingerprint(after).modelSurfaceHash)
    expect(cacheRelevantFingerprint(before).sdkCacheRelevantOptionsHash)
      .not.toBe(cacheRelevantFingerprint(after).sdkCacheRelevantOptionsHash)
  })

  it('模型变化只改变进程选项指纹，不改变模型表面指纹', () => {
    const before = config('chat')
    const after = config('chat')
    after.sdkModel = 'another-model'
    expect(cacheRelevantFingerprint(before).modelSurfaceHash)
      .toBe(cacheRelevantFingerprint(after).modelSurfaceHash)
    expect(cacheRelevantFingerprint(before).sdkCacheRelevantOptionsHash)
      .not.toBe(cacheRelevantFingerprint(after).sdkCacheRelevantOptionsHash)
  })

  it('前台关闭联网和后台 wake 都在运行时拒绝 WebSearch', async () => {
    const options = buildCcOptions(config('chat'), null)
    const preTool = options.hooks?.PreToolUse?.[0]?.hooks?.[0]
    expect(preTool).toBeTypeOf('function')
    setTurnWebSettings('prompt-test', { ...DEFAULT_WEB_SETTINGS, searchEnabled: false })
    const disabled = await preTool!(
      { hook_event_name: 'PreToolUse', tool_name: 'WebSearch', tool_input: { query: 'test' } } as never,
      undefined,
      { signal: new AbortController().signal },
    )
    expect(disabled).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } })

    setTurnWebSettings('prompt-test', DEFAULT_WEB_SETTINGS)
    beginAgentWakeTurn('prompt-test', 'background')
    try {
      const background = await preTool!(
        { hook_event_name: 'PreToolUse', tool_name: 'WebSearch', tool_input: { query: 'test' } } as never,
        undefined,
        { signal: new AbortController().signal },
      )
      expect(background).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } })
    } finally {
      endAgentWakeTurn('prompt-test')
    }
  })

  it('默认放行：只读命令和工作区内写文件不弹卡，push main 要问', async () => {
    const work = { ...config('work'), cwd: '/workspace/dashboard' }
    setWriteDirs('prompt-test', ['/tmp'])
    const options = buildCcOptions(work, null)
    const preTool = options.hooks?.PreToolUse?.[0]?.hooks?.[0]
    const run = (tool_name: string, tool_input: Record<string, unknown>) =>
      preTool!({ hook_event_name: 'PreToolUse', tool_name, tool_input } as never, undefined, { signal: new AbortController().signal })
    expect(await run('Bash', { command: 'git status' })).toMatchObject({ hookSpecificOutput: { permissionDecision: 'allow' } })
    expect(await run('Write', { file_path: '/tmp/cc-options-test.txt', content: 'x' })).toMatchObject({
      hookSpecificOutput: { permissionDecision: 'allow' },
    })
    expect(await run('Bash', { command: 'git push origin main' })).toMatchObject({ hookSpecificOutput: { permissionDecision: 'ask' } })

    const canUse = options.canUseTool!
    const meta = { signal: new AbortController().signal, requestId: 'r1', toolUseID: 't1' } as never
    expect(await canUse('Bash', { command: 'ls -la' }, meta)).toEqual({ behavior: 'allow' })
  })

  it('后台关闭 MCP 后拒绝普通工具，保留独立唤醒工具', async () => {
    beginAgentWakeTurn('prompt-test', 'background', 10, true, 3, [], '', false)
    try {
      const options = buildCcOptions(config('chat'), null)
      const hook = options.hooks!.PreToolUse![0].hooks[0]
      for (const [tool_name, permissionDecision] of [['mcp__fixture__read', 'deny'], ['mcp__ombre_agent_wake__set_agent_wake', 'allow']]) {
        expect(await hook({ hook_event_name: 'PreToolUse', tool_name, tool_input: {} } as never,
          undefined, { signal: new AbortController().signal })).toMatchObject({ hookSpecificOutput: { permissionDecision } })
      }
    } finally { endAgentWakeTurn('prompt-test') }
  })

  it('后台：只读命令放行，清单里的拒，不进入浏览器批准流程', async () => {
    beginAgentWakeTurn('prompt-test', 'background')
    try {
      const options = buildCcOptions({ ...config('work'), cwd: '/workspace/dashboard' }, null)
      const preTool = options.hooks?.PreToolUse?.[0]?.hooks?.[0]
      const run = (command: string) =>
        preTool!({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } } as never, undefined, { signal: new AbortController().signal })
      expect(await run('pwd')).toMatchObject({ hookSpecificOutput: { permissionDecision: 'allow' } })
      expect(await run('git push origin main')).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } })
      expect(await run('git commit -m x')).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } })
      const canUse = options.canUseTool!
      const meta = { signal: new AbortController().signal, requestId: 'r2', toolUseID: 't2' } as never
      expect(await canUse('Bash', { command: 'git push origin main' }, meta)).toMatchObject({ behavior: 'deny' })
    } finally {
      endAgentWakeTurn('prompt-test')
    }
  })
})
