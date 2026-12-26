import { NextRequest } from 'next/server'
import { parseWorkInput, workApproval } from '@/app/lib/gptWork/protocol'
import { monitorWork, startWork, stopWorkMonitor, workControl } from '@/app/lib/gptWork/server'
import { workbenchState } from '@/app/lib/ccChannel'
import type { WorkEvent } from '@/app/lib/gptWork/protocol'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
const fail = (error: unknown) => Response.json({ ok: false, error: error instanceof Error ? error.message : '工作服务不可用' }, { status: 409 })
export async function POST(request: NextRequest) {
  try {
    const raw = await request.text()
    if (Buffer.byteLength(raw) > 1024 * 1024) return Response.json({ ok: false, error: '请求过长' }, { status: 413 })
    const body = JSON.parse(raw)
    if (body.action === 'reply') {
      if (typeof body.session_id !== 'string' || typeof body.request_id !== 'string' || !['accept', 'decline'].includes(body.decision)) throw new Error('审批请求无效')
      return Response.json(await workControl({ action: 'reply', session_id: body.session_id, request_id: body.request_id, rpc_id: body.rpc_id, decision: body.decision }))
    }
    const input = parseWorkInput(body)
    const result = await startWork(input)
    monitorWork(input.session_id, input.request_id)
    return Response.json(result)
  } catch (error) { return fail(error) }
}
export async function GET(request: NextRequest) {
  try {
    const session = request.nextUrl.searchParams.get('session_id') || ''
    const id = request.nextUrl.searchParams.get('request_id') || undefined
    const after = Number(request.nextUrl.searchParams.get('after_seq') || 0)
    const result = await workControl({ action: 'status', session_id: session, ...(id ? { request_id: id } : {}), after_seq: after })
    if (result.request_id && !['saved', 'revoked', 'missing'].includes(result.state)) monitorWork(session, result.request_id)
    // Native approval cards reuse the existing permission UI. Native ids are opaque RPC ids.
    const pending = (result.pending || []).flatMap((approval: { message?: WorkEvent['message']; expires_at: number; item?: Record<string, unknown> }) => {
      const card = workApproval(session, result.request_id, approval)
      return card ? [card] : []
    })
    const existing = workbenchState(session)
    return Response.json({ ...result, pending: [...existing.pending, ...pending], decided: existing.decided })
  } catch (error) { return fail(error) }
}
export async function DELETE(request: NextRequest) {
  try {
    const body = await request.json()
    stopWorkMonitor(body.session_id, body.request_id)
    return Response.json(await workControl({ action: 'stop', session_id: body.session_id, request_id: body.request_id }))
  } catch (error) { return fail(error) }
}
