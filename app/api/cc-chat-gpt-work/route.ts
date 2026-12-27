import { NextRequest } from 'next/server'
import { parseWorkInput } from '@/app/lib/gptWork/protocol'
import { nativeCards } from '@/app/lib/gptWork/approval'
import { monitorWork, replyToWork, startWork, stopWorkMonitor, workControl } from '@/app/lib/gptWork/server'
import { workbenchState } from '@/app/lib/ccChannel'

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
      return Response.json(await replyToWork(body.session_id, body.request_id, body.rpc_id, body.decision, body.scope))
    }
    if (body.action === 'revoke') {
      if (typeof body.session_id !== 'string' || !body.session_id || typeof body.key !== 'string' ||
          !/^[a-f0-9]{64}$/.test(body.key) || !['session', 'always'].includes(body.scope)) throw new Error('授权记录无效')
      return Response.json(await workControl({ action: 'revoke', session_id: body.session_id, key: body.key, scope: body.scope }))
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
    if (request.nextUrl.searchParams.get('action') === 'grants' && session) {
      return Response.json(await workControl({ action: 'grants', session_id: session }))
    }
    const id = request.nextUrl.searchParams.get('request_id') || undefined
    const after = Number(request.nextUrl.searchParams.get('after_seq') || 0)
    const result = await workControl({ action: 'status', session_id: session, ...(id ? { request_id: id } : {}), after_seq: after })
    if (result.request_id && !['saved', 'revoked', 'missing'].includes(result.state)) monitorWork(session, result.request_id)
    // Native approval cards reuse the existing permission UI. Native ids are opaque RPC ids.
    const pending = nativeCards(session, result.request_id, result)
    const { grants: _grants, workspace_root: _root, ...visible } = result
    const existing = workbenchState(session)
    return Response.json({ ...visible, pending: [...existing.pending, ...pending], decided: existing.decided })
  } catch (error) { return fail(error) }
}
export async function DELETE(request: NextRequest) {
  try {
    const body = await request.json()
    stopWorkMonitor(body.session_id, body.request_id)
    return Response.json(await workControl({ action: 'stop', session_id: body.session_id, request_id: body.request_id }))
  } catch (error) { return fail(error) }
}
