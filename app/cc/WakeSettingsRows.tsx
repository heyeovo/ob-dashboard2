import { useId, useState, type ReactNode } from 'react'
import type { AgentWakeSchedule } from '@/app/lib/havenTurns'

const paths = {
  bell: 'M6 8a6 6 0 0 1 12 0c0 7 3 7 3 9H3c0-2 3-2 3-9M10 20q2 3 4 0',
  clock: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M12 6v6l4 2',
  right: 'm9 5 7 7-7 7',
  pen: 'M13 5H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8M17 3l4 4M10 10l8-8 4 4-8 8-5 1Z',
  spark: 'M10 4Q9 12 2 13q7 1 8 9 1-8 8-9-7-1-8-9ZM19 2v6m-3-3h6',
  moon: 'M20 15A9 9 0 0 1 9 3a9 9 0 1 0 11 12Z',
  chat: 'M21 11a9 8 0 1 1-16 5l-2 4 1-6A9 8 0 1 1 21 11M8 11h.1m3.9 0h.1m3.9 0h.1',
  tool: 'M14 6a5 5 0 0 0-6 6l-6 6 4 4 6-6a5 5 0 0 0 6-6l-3 3-4-4Z',
  sliders: 'M3 7h3m4 0h11M3 17h10m4 0h4M6 5h4v4H6zM13 15h4v4h-4z'
}
function Icon({ name }: { name: keyof typeof paths }) {
  return <svg aria-hidden="true" className="size-4 shrink-0 text-[var(--color-primary)]" viewBox="0 0 24 24"
    fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
    <path d={paths[name]} />
  </svg>
}

export const ROW = 'flex min-h-11 items-center justify-between gap-2 py-0.5'
export const NOTE = 'text-2xs leading-relaxed text-[var(--color-text-tertiary)]'

export function WakeSwitch({ label, checked, disabled, onChange }: {
  label: string
  checked: boolean
  disabled?: boolean
  onChange: (checked: boolean) => void
}) {
  return <button type="button" role="switch" aria-checked={checked} aria-label={label} disabled={disabled}
    className="grid size-11 shrink-0 place-items-center disabled:opacity-50" onClick={() => onChange(!checked)}>
    <span className={`w-9 rounded-full p-0.5 ${checked ? 'bg-[var(--color-primary)]' : 'bg-[var(--color-border-hover)]'}`}>
      <span className={`block size-4 rounded-full bg-[var(--color-on-primary)] shadow-sm motion-safe:transition-transform ${checked ? 'translate-x-4' : ''}`} />
    </span>
  </button>
}

export function WakeRow({ icon, label, detail, open, children }: {
  icon: keyof typeof paths
  label: string
  detail?: ReactNode
  open?: () => void
  children?: ReactNode
}) {
  const body = <>
    <Icon name={icon} />
    <span className="min-w-0 flex-1">
      {label}
      {detail && <span className={`mt-0.5 block ${NOTE}`}>{detail}</span>}
    </span>
  </>
  return <div className={ROW}>
    {open ? <button type="button" className="flex min-h-11 min-w-0 flex-1 items-center gap-2 text-left" onClick={open}>
      {body}<Icon name="right" />
    </button> : body}
    {children}
  </div>
}

export function fmt(value: string, short = false) {
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) return '—'
  const options = { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' } as const
  if (short && date.toLocaleDateString('zh-CN', optionsForDay) === new Date().toLocaleDateString('zh-CN', optionsForDay)) {
    return date.toLocaleTimeString('zh-CN', options)
  }
  return date.toLocaleString('zh-CN', { ...options, month: '2-digit', day: '2-digit' })
}
const optionsForDay = { timeZone: 'Asia/Shanghai' }

function Landscape() {
  const id = useId()
  return <svg className="pointer-events-none absolute inset-0 -z-10 size-full text-[var(--color-primary)]" viewBox="0 0 340 118" preserveAspectRatio="none" aria-hidden="true">
    <defs><linearGradient id={id}>
      <stop stopColor="currentColor" stopOpacity="0" />
      <stop offset="1" stopColor="currentColor" stopOpacity=".6" />
    </linearGradient></defs>
    <g transform="translate(15 3) scale(.83)">
      <circle cx="268" cy="48" r="35" fill="var(--color-surface)" opacity=".64" />
      <circle className="[[data-theme=dusk]_&]:hidden" cx="268" cy="48" r="26" fill="var(--color-surface-elevated)" />
      <g className="hidden [[data-theme=dusk]_&]:block" fill="var(--color-text-heading)">
        <path d="M275 24a25 25 0 1 0 16 32 22 22 0 0 1-16-32Z" />
        <path d="m221 26 1.6 5 5 1.6-5 1.6-1.6 5-1.6-5-5-1.6 5-1.6ZM307 14l1 4 4 1-4 1-1 4-1-4-4-1 4-1Z" />
      </g>
      <path className="[[data-theme=dusk]_&]:hidden" stroke="currentColor" fill="none" strokeWidth="1.4" d="M206 34q5 0 8 4 1-5 7-7M229 23q4 0 6 3 1-4 5-5M192 45q4 0 6 3 1-4 5-5" />
    </g>
    <path fill={`url(#${id})`} d="M120 92Q189 34 235 64T340 40V118H120Z" />
    <path fill={`url(#${id})`} d="M100 115Q171 66 223 78T340 61V118H100Z" />
    <path fill="currentColor" opacity=".23" d="M164 118Q205 94 249 96T340 84V118Z" />
  </svg>
}

export function KeepalivePreview({ schedule, disabled, pause }: {
  schedule: AgentWakeSchedule
  disabled: boolean
  pause: () => void
}) {
  const paused = schedule.keepalive_paused_until_user
  const deadline = schedule.cache_keepalive_deadline
  const due = paused ? '已暂停' : deadline ? fmt(deadline, true) : schedule.consecutive_failures > 0 ? '暂未安排' : '待对话'
  return <div className="relative isolate -mx-1 mb-1 overflow-hidden rounded-lg bg-linear-to-br from-[var(--color-primary-muted)] to-[var(--color-primary-hover-soft)] px-3 py-2">
    <Landscape />
    <p className="text-2xs">预计下次保活 · 北京时间</p>
    <div className="flex flex-wrap items-center justify-between gap-1">
      <strong className={`font-[family-name:var(--font-display)] tabular-nums ${due.length > 5 ? 'text-note' : 'text-2xl'}`}>{due}</strong>
      <button type="button" className="relative min-h-11 min-w-11 px-2.5 text-meta before:absolute before:inset-x-0 before:inset-y-2 before:-z-10 before:rounded-full before:bg-[var(--color-surface-elevated)] disabled:opacity-60"
        disabled={disabled} onClick={pause}>{paused ? '恢复' : '暂停'}</button>
    </div>
    <p className="text-2xs">最近模型活动　{fmt(schedule.last_model_activity_at, true)}</p>
  </div>
}

export function WakeInterval({ minutes, disabled, onSave }: {
  minutes: number
  disabled: boolean
  onSave: (value: number) => void
}) {
  const [draft, setDraft] = useState<string | null>(null)
  const value = draft ?? String(minutes)
  const valid = Number.isInteger(Number(value)) && Number(value) >= 1 && Number(value) <= 1440
  function commit(delta: number) {
    if (disabled || !valid) return
    const next = Math.min(1440, Math.max(1, Number(value) + delta))
    setDraft(null)
    if (next !== minutes) onSave(next)
  }
  const step = 'size-11 text-lg disabled:opacity-50'
  return <>
    <div className={`${ROW} flex-wrap`}>
      空闲间隔
      <div className="flex items-center rounded-lg bg-[var(--color-surface-secondary)]">
        <button type="button" className={step} aria-label="减少五分钟" disabled={disabled || !valid || Number(value) <= 1}
          onPointerDown={e => e.preventDefault()} onClick={() => commit(-5)}>−</button>
        <input className="h-11 w-10 appearance-textfield text-center text-base font-medium [&::-webkit-inner-spin-button]:appearance-none"
          type="number" inputMode="numeric" min={1} max={1440} aria-label="空闲分钟数" aria-invalid={!valid}
          value={value} disabled={disabled} onChange={event => setDraft(event.target.value)}
          onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur() }}
          onBlur={() => { if (draft !== null) commit(0) }} />
        <span className={NOTE}>分钟</span>
        <button type="button" className={step} aria-label="增加五分钟" disabled={disabled || !valid || Number(value) >= 1440}
          onPointerDown={e => e.preventDefault()} onClick={() => commit(5)}>＋</button>
      </div>
    </div>
    {!valid && <p role="alert" className="text-xs text-[var(--color-danger)]">未保存，请输入 1 到 1440 之间的整数。</p>}
  </>
}
