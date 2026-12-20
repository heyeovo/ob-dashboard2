'use client'

import { useEffect, useState } from 'react'

type WakePromptConfig = {
  instructions: string
  tool_description: string
  default_instructions: string
  default_tool_description: string
  customized: boolean
  updated_at: string
}

const field = 'w-full rounded-xl border border-[var(--color-border)] bg-[var(--color-surface-secondary)] p-3 text-base leading-relaxed resize-y focus:outline-[var(--color-primary)]'
const button = 'min-h-11 px-3 text-xs rounded-xl disabled:opacity-50'

export default function WakePromptEditor({ engine }: { engine: 'cc' | 'gpt' }) {
  return <Editor key={engine} engine={engine} />
}

function Editor({ engine }: { engine: 'cc' | 'gpt' }) {
  const url = '/api/cc-agent-wake-prompt?engine=' + engine
  const label = engine.toUpperCase()
  const [config, setConfig] = useState<WakePromptConfig | null>(null)
  const [instructions, setInstructions] = useState('')
  const [tool, setTool] = useState('')
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState('')
  const [message, setMessage] = useState('')
  const [retry, setRetry] = useState(0)

  function apply(value: WakePromptConfig) {
    setConfig(value)
    setInstructions(value.instructions)
    setTool(value.tool_description)
  }

  useEffect(() => {
    const controller = new AbortController()
    fetch(url, { signal: controller.signal, cache: 'no-store' })
      .then(async res => {
        const data = await res.json()
        if (!res.ok || !data.config) throw new Error(data.error || '读取失败')
        if (!controller.signal.aborted) apply(data.config)
      })
      .catch(() => { if (!controller.signal.aborted) setError('读取唤醒提示词失败') })
      .finally(() => { if (!controller.signal.aborted) setBusy(false) })
    return () => controller.abort()
  }, [url, retry])

  async function submit(reset: boolean) {
    if (reset && !window.confirm('恢复所有 ' + label + ' 窗口的默认唤醒提示词？未保存的修改也会丢失。')) return
    setBusy(true)
    setError('')
    setMessage('')
    try {
      const response = await fetch(url, reset ? { method: 'DELETE' } : {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ instructions: instructions.trim(), tool_description: tool.trim() }),
      })
      const data = await response.json()
      if (!response.ok || !data.config) throw new Error(data.error || '保存失败')
      apply(data.config)
      setMessage(reset ? '已恢复默认' : '已保存，下次调用时生效')
    } catch {
      setError('未能确认保存结果，请检查连接后重新读取。')
    } finally { setBusy(false) }
  }

  if (!config) return busy ? <p>正在读取…</p> : <button type="button" className={button}
    onClick={() => { setError(''); setBusy(true); setRetry(x => x + 1) }}>{error} · 重试</button>
  const dirty = instructions !== config.instructions || tool !== config.tool_description
  return (
    <div className="space-y-3 text-xs">
      <p className="rounded-xl bg-[var(--color-primary-soft)] p-3 text-meta">
        适用于所有 {label} 窗口，{engine === 'cc' ? 'GPT' : 'CC'} 不受影响。提示词不会改变工具权限。
      </p>
      <label className="block">
        <span className="flex justify-between mb-2">唤醒说明<small>{dirty ? '未保存' : config.customized ? '已自定义' : '默认'}</small></span>
        <textarea className={field} disabled={busy} rows={7} value={instructions} onChange={e => setInstructions(e.target.value)} />
      </label>
      <p className="text-xs text-[var(--color-text-secondary)] break-words">
        [agent_wake_noop] 后可留 30 字以内的短话。[agent_wake_quiet] 用于静默留言，直接写正文可正常提醒。
      </p>
      <label className="block">
        <span className="block mb-2">唤醒工具说明</span>
        <textarea className={field} disabled={busy} rows={4} value={tool} onChange={e => setTool(e.target.value)} />
      </label>
      <p className="text-xs text-[var(--color-text-secondary)]">
        {engine === 'cc' ? '两段内容都会加入唤醒工具描述。' : '唤醒说明仅在后台加入，工具说明用于前台与后台的唤醒工具。'}
        修改工具描述可能影响下一轮缓存命中。
      </p>
      {error && <p role="alert" className="text-[var(--color-danger)]">{error}</p>}
      {!dirty && message && <p role="status">{message}</p>}
      <div className="flex flex-wrap justify-end gap-2">
        <button type="button" className={button + ' mr-auto'} disabled={busy || !config.customized} onClick={() => submit(true)}>恢复默认</button>
        {dirty && <button type="button" className={button} disabled={busy} onClick={() => apply(config)}>撤销</button>}
        <button type="button" className={button + ' bg-[var(--color-primary)] text-[var(--color-on-primary)]'}
          disabled={busy || !dirty || !instructions.trim() || !tool.trim()} onClick={() => submit(false)}>保存 {label} 提示词</button>
      </div>
    </div>
  )
}
