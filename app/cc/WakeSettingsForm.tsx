import { useState } from 'react'
import type { AgentWakeSchedule } from '@/app/lib/havenTurns'
import { fmt, NOTE, ROW, WakeSwitch } from './WakeSettingsRows'

export const titles = {
  prompt: '唤醒提示词',
  rules: '保活限制',
  alarm: '自主闹钟',
  silence: '对话沉默检查',
  long: '长沉默唤醒',
  follow: '主动追问',
  stop: '停止所有后台唤醒？',
}

export type WakePanel = keyof typeof titles
export type SaveWake = (changes: Partial<AgentWakeSchedule>, action?: 'update' | 'stop_all' | 'cancel_next') => Promise<boolean>

const INPUT = 'min-h-11 max-w-full rounded-md border border-[var(--color-border)] bg-[var(--color-surface)] px-2 text-base'
const BUTTON = 'min-h-11 rounded-md px-4 text-xs disabled:opacity-50'

export default function WakeSettingsForm({ panel, schedule: s, save, disabled, close }: {
  panel: Exclude<WakePanel, 'prompt'>
  schedule: AgentWakeSchedule
  save: SaveWake
  disabled: boolean
  close: () => void
}) {
  const [sleep, setSleep] = useState(s.keepalive_sleep_enabled)
  const [error, setError] = useState('')
  function number(label: string, name: keyof AgentWakeSchedule, max?: number) {
    return <label className={`${ROW} flex-wrap`}>
      {label}
      <input className={`${INPUT} w-24 text-right`} type="number" name={name}
        required inputMode={max ? 'numeric' : 'decimal'} min={max ? 1 : 0}
        max={max} step={max ? 1 : 'any'} defaultValue={Number(s[name])} />
    </label>
  }
  return <form onSubmit={async event => {
    event.preventDefault()
    if (disabled) return
    const form = new FormData(event.currentTarget)
    const changes: Record<string, number | boolean | string> = {}
    for (const [key, value] of form) {
      changes[key] = key === 'keepalive_sleep_start' || key === 'keepalive_sleep_end' ? String(value) : Number(value)
    }
    if (panel === 'rules') {
      changes.keepalive_sleep_enabled = sleep
      if (sleep && changes.keepalive_sleep_start === changes.keepalive_sleep_end) return setError('起止时间不能相同')
    }
    if (panel === 'silence' && changes.silence_min_minutes > changes.silence_max_minutes) return setError('最早时间不能晚于最晚时间')
    if (panel === 'long') {
      if (Number(changes.long_silence_first_hours) <= 0) return setError('第一次唤醒时间必须大于零')
      if (changes.long_silence_first_hours >= changes.long_silence_second_hours) return setError('第二次唤醒需晚于第一次')
    }
    setError('')
    if (await save(changes, panel === 'stop' ? 'stop_all' : 'update')) close()
  }}>
    <fieldset disabled={disabled} className="min-w-0 text-meta">
      {panel === 'rules' && <>
        <p className={NOTE}>只限制缓存保活。其他唤醒方式照常运行。时间按北京时间计算。</p>
        {number('每天最多保活（次）', 'keepalive_daily_limit', 144)}
        {number('无人聊天后暂停（小时）', 'keepalive_idle_hours', 168)}
        <div className={ROW}>睡眠时段暂停保活<WakeSwitch label="睡眠时段暂停保活" checked={sleep} onChange={setSleep} /></div>
        <div hidden={!sleep}>
          <label className={ROW}>开始<input className={INPUT} type="time" disabled={!sleep} required name="keepalive_sleep_start" defaultValue={s.keepalive_sleep_start} /></label>
          <label className={ROW}>结束<input className={INPUT} type="time" disabled={!sleep} required name="keepalive_sleep_end" defaultValue={s.keepalive_sleep_end} /></label>
        </div>
      </>}
      {panel === 'alarm' && <>
        <p className={NOTE}>当前线路的闹钟和主动追问共用开关。</p>
        <p className="mt-2 wrap-anywhere">{s.next_agent_wake_at
          ? `下次闹钟 · ${fmt(s.next_agent_wake_at)} ${s.wake_reason}（共 ${s.alarms?.length || 1} 条）` : '还没有安排闹钟'}</p>
        {s.next_agent_wake_at && <button type="button" className="min-h-11 text-[var(--color-danger)]"
          onClick={async () => { if (window.confirm('取消此线路的全部闹钟？') && await save({}, 'cancel_next')) close() }}>取消全部闹钟</button>}
        {number('闹钟最短间隔（分钟）', 'agent_wake_min_minutes', 10080)}
      </>}
      {panel === 'silence' && <>
        <p className={NOTE}>在以下范围内随机选一次检查时间。新消息会取消本次检查。</p>
        <p className={NOTE}>本轮检查 · {fmt(s.conversation_silence_check_at)}</p>
        {number('最早（分钟）', 'silence_min_minutes', 1440)}
        {number('最晚（分钟）', 'silence_max_minutes', 1440)}
      </>}
      {panel === 'long' && <>
        <p className={NOTE}>从最后一次手聊回复开始计算，同一段沉默中各唤醒一次。</p>
        {number('第一次（小时）', 'long_silence_first_hours')}
        {number('第二次（小时）', 'long_silence_second_hours')}
      </>}
      {panel === 'follow' && <>
        <p className={NOTE}>主动留言后可以安排追问。你回复后自动取消。开关跟随自主闹钟。</p>
        {s.followup_at && <p className={NOTE}>下次追问 · {fmt(s.followup_at)} · {s.followup_count}/{s.followup_max_count}</p>}
        {number('最短间隔（分钟）', 'followup_min_minutes', 60)}
        {number('最多追问（次）', 'followup_max_count', 10)}
      </>}
      {panel === 'stop' && <p>关闭当前线路的所有后台唤醒，并取消已安排的闹钟和追问。其他线路不受影响。</p>}
    </fieldset>
    {error && <p role="alert" className="text-meta text-[var(--color-danger)]">{error}</p>}
    <div className="mt-4 flex gap-2">
      <button type="button" className={`${BUTTON} bg-[var(--color-surface-secondary)]`} onClick={close}>取消</button>
      <button disabled={disabled} type="submit" className={`${BUTTON} flex-1 bg-[var(--color-primary)] text-[var(--color-on-primary)]`}>
        {panel === 'stop' ? '确认停止' : '保存'}
      </button>
    </div>
  </form>
}
