import { NextRequest, NextResponse } from 'next/server'
import {
  getAgentWakePromptConfig,
  saveAgentWakePromptConfig,
  resetAgentWakePromptConfig,
} from '@/app/lib/cc/agentWakePrompt'
import { applyMcpServersToLiveSessions } from '@/app/lib/ccSession'

export const runtime = 'nodejs'

function error(message: string, status = 400) {
  return NextResponse.json({ ok: false, error: message }, { status })
}

function selectedEngine(request: NextRequest) {
  const value = request.nextUrl.searchParams.get('engine') ?? 'cc'
  return value === 'cc' || value === 'gpt' ? value : null
}

export async function GET(request: NextRequest) {
  const engine = selectedEngine(request)
  if (!engine) return error('未知唤醒引擎')
  try {
    return NextResponse.json({ ok: true, config: await getAgentWakePromptConfig(engine) })
  } catch {
    return error('暂时无法读取唤醒提示词', 502)
  }
}

export async function POST(request: NextRequest) {
  const engine = selectedEngine(request)
  if (!engine) return error('未知唤醒引擎')
  try {
    const body = await request.json().catch(() => null) as Record<string, unknown> | null
    const instructions = String(body?.instructions || '').trim()
    const toolDescription = String(body?.tool_description || '').trim()
    if (!instructions) return error('instructions 不能为空')
    if (!toolDescription) return error('tool_description 不能为空')
    const config = await saveAgentWakePromptConfig(instructions, toolDescription, engine)
    const refreshed = await getAgentWakePromptConfig(engine)
    const apply = engine === 'cc' ? await applyMcpServersToLiveSessions() : undefined
    return NextResponse.json({ ok: true, config: { ...refreshed, ...config, customized: true }, apply })
  } catch (e) {
    return NextResponse.json({ error: String(e) }, { status: 500 })
  }
}

export async function DELETE(request: NextRequest) {
  const engine = selectedEngine(request)
  if (!engine) return error('未知唤醒引擎')
  try {
    await resetAgentWakePromptConfig(engine)
    const config = await getAgentWakePromptConfig(engine)
    const apply = engine === 'cc' ? await applyMcpServersToLiveSessions() : undefined
    return NextResponse.json({ ok: true, config, apply })
  } catch (e) {
    return NextResponse.json({ error: String(e) }, { status: 500 })
  }
}
