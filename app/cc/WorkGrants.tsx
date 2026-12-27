'use client'

import { useState } from 'react'
import type { WorkGrant } from '../lib/gptWork/approval'

export function WorkGrants({ sessionId }: { sessionId: string }) {
  const [grants, setGrants] = useState<WorkGrant[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(false)
  const refresh = async (grant?: WorkGrant) => {
    if (busy) return
    setBusy(true)
    setError(false)
    try {
      const url = '/api/cc-chat-gpt-work'
      const response = grant ? await fetch(url, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'revoke', session_id: sessionId, scope: grant.scope, key: grant.key }),
      }) : await fetch(url + '?action=grants&session_id=' + encodeURIComponent(sessionId), { cache: 'no-store' })
      const result = await response.json()
      if (!response.ok || !result.ok || !Array.isArray(result.grants)) throw new Error()
      setGrants(result.grants)
    } catch { setError(true) }
    finally { setBusy(false) }
  }
  return (
    <details className="mb-3 border-b border-[var(--color-border-light)] text-sm text-[var(--color-text-secondary)]"
      onToggle={event => { if (event.currentTarget.open) void refresh() }}>
      <summary className="min-h-11 cursor-pointer py-3">GPT 工作授权</summary>
      <p className="mb-2 text-xs">这里只列出你保存的授权。撤销后，下次遇到相同操作会再询问。</p>
      {busy ? <p role="status">正在核对…</p> : error ? (
        <button type="button" className="cc-btn-ghost" onClick={() => void refresh()}>未能确认，重新核对</button>
      ) : !grants.length ? <p className="pb-3 text-xs">暂无已保存的授权</p> : grants.map(grant => (
        <div key={grant.scope + grant.key} className="flex min-h-11 items-center justify-between gap-2">
          <div className="min-w-0 break-all">
            {grant.label}
            <div className="text-xs text-[var(--color-text-tertiary)]">
              {grant.scope === 'always' ? '始终允许 · 所有工作窗口' : '本次对话允许'} · {grant.key.slice(0, 8)}
            </div>
          </div>
          <button type="button" className="cc-btn-ghost min-h-11 shrink-0" onClick={() => void refresh(grant)}>撤销</button>
        </div>
      ))}
    </details>
  )
}
