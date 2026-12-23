'use client'
import GptNotice from './GptNotice'

import { useEffect, useRef, useState } from 'react'
import { isGptQuotaError } from './gptPresentation'
import Card from '@/app/components/Card'
import DetailPanel from '@/app/components/DetailPanel'
import WakePromptEditor from '@/app/cc/WakePromptEditor'
import { fmt, KeepalivePreview, NOTE, WakeInterval, WakeRow, WakeSwitch } from './WakeSettingsRows'
import WakeSettingsForm, { titles, type SaveWake, type WakePanel } from './WakeSettingsForm'
import Link from 'next/link'
import type { AgentWakeSchedule, BarkNotificationConfig, BarkNotificationRecent } from '@/app/lib/havenTurns'

type Payload = { ok?: boolean; schedule?: AgentWakeSchedule; error?: string }
type NotificationPayload = {
  ok?: boolean
  config?: BarkNotificationConfig
  recent?: BarkNotificationRecent | null
  error?: string
}

const CARD = 'divide-y divide-[var(--color-border-light)] px-3'
const LABEL = 'mt-3 mb-1.5 text-meta font-medium text-[var(--color-text-heading)]'

function notificationStatus(value: BarkNotificationRecent['status']) {
  return ({
    pending: '等待发送',
    sending: '正在发送',
    retrying: '等待重试',
    sent: '发送成功',
    failed: '发送失败',
  } as const)[value] || value
}

type Props = {
  sessionId: string
  laneId: string
  busy: boolean
  isGpt?: boolean
}

export default function CcAgentWakeSettings(props: Props) {
  return <WakeSettings key={JSON.stringify([props.sessionId, props.laneId])} {...props} />
}

function WakeSettings({ sessionId, laneId, busy, isGpt = false }: Props) {
  const query = new URLSearchParams({ session_id: sessionId, lane_id: laneId }).toString()
  const [schedule, setSchedule] = useState<AgentWakeSchedule | null>(null)
  const [notifications, setNotifications] = useState<NotificationPayload | null>(null)
  const latest = useRef<AgentWakeSchedule | null>(null)
  const queue = useRef(Promise.resolve(true))
  const [saving, setSaving] = useState(false)
  const [pendingMinutes, setPendingMinutes] = useState<number | null>(null)
  const [error, setError] = useState('')
  const [panel, setPanel] = useState<WakePanel | null>(null)
  const [reload, setReload] = useState(0)
  const engine = isGpt ? 'GPT' : 'CC'

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    void readSchedule(query, signal).then(data => {
      if (signal.aborted) return
      latest.current = data
      setSchedule(data)
    }).catch(cause => { if (!signal.aborted) setError(cause.message || '读取失败') })
    void fetch(`/api/cc-notifications?${query}`, { cache: 'no-store', signal }).then(async response => {
      const data: NotificationPayload = await response.json()
      if (!signal.aborted) setNotifications(response.ok ? data : { ok: false })
    }).catch(() => { if (!signal.aborted) setNotifications({ ok: false }) })
    return () => controller.abort()
  }, [query, reload])

  if (!schedule) return error ? <p role="alert" className="text-meta text-[var(--color-danger)]">
    {error} <button type="button" className="min-h-11 underline" onClick={() => { setError(''); setReload(n => n + 1) }}>重试</button>
  </p> : <p className={NOTE}>正在读取主动唤醒状态…</p>

  const s = schedule
  const save: SaveWake = async (changes, action = 'update') => {
    if (busy && !(isGpt && action === 'stop_all')) return false
    if (changes.keepalive_minutes !== undefined) setPendingMinutes(changes.keepalive_minutes)
    else setSaving(true)
    setError('')
    // Leaving an input can queue a save immediately before a switch click.
    const pending = queue.current.then(async () => {
      try {
        const patch = (version: number) => fetch('/api/cc-agent-wake', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            session_id: sessionId, lane_id: laneId,
            expected_version: version, action, changes,
          }),
        })
        const base = latest.current ?? s
        let response = await patch(base.schedule_version)
        if (response.status === 409) {
          const fresh = await readSchedule(query)
          latest.current = fresh
          setSchedule(fresh)
          // Retry unrelated scheduler updates, never replay a destructive action.
          const keys = Object.keys(changes) as (keyof AgentWakeSchedule)[]
          if (action === 'update' && keys.every(key => base[key] === fresh[key])) {
            response = await patch(fresh.schedule_version)
          }
          if (response.status === 409) throw new Error('唤醒状态已更新，本次修改未保存，请核对后重试。')
        }
        const payload = await response.json() as Payload
        if (!response.ok || !payload.ok || !payload.schedule) throw new Error(payload.error || '保存失败')
        latest.current = payload.schedule
        setSchedule(payload.schedule)
        return true
      } catch (cause) {
        setError((cause as Error).message || '保存失败')
        return false
      }
    })
    queue.current = pending
    const success = await pending
    if (changes.keepalive_minutes !== undefined) setPendingMinutes(null)
    if (queue.current === pending) setSaving(false)
    return success
  }
  const disabled = busy || saving
  const stopDisabled = saving || (busy && !isGpt)
  const quota = isGpt && isGptQuotaError({ message: s.last_error })
  const recent = notifications?.recent
  const ready = notifications?.ok && notifications.config?.ready
  const close = () => { if (!saving) setPanel(null) }
  function toggle(label: string, name: 'wake_enabled' | 'agent_wake_enabled' | 'keepalive_enabled' | 'conversation_silence_enabled'
    | 'long_silence_enabled' | 'random_wake_enabled' | 'bark_notification_enabled' | 'wake_mcp_enabled') {
    return <WakeSwitch label={label} checked={s[name]}
      disabled={disabled || (name === 'bark_notification_enabled' && !ready)}
      onChange={checked => void save(name === 'keepalive_enabled'
        ? { keepalive_enabled: checked, keepalive_paused_until_user: false }
        : { [name]: checked })} />
  }
  const failure = error && <p role="alert" className="py-2 text-note text-[var(--color-danger)]">{error}</p>
  return <div aria-busy={saving || pendingMinutes !== null} className="wrap-anywhere text-meta text-[var(--color-text-secondary)]">
    {!panel && error && <div className="sticky top-0 z-10 rounded-md bg-[var(--color-surface-elevated)] px-2">{failure}</div>}
    <Card padding="none" className={CARD}>
      <WakeRow icon="bell" label="允许主动唤醒" detail={'仅控制当前窗口的 ' + engine + ' 线路'}>
        {toggle('允许主动唤醒', 'wake_enabled')}
      </WakeRow>
      <WakeRow icon="pen" label="唤醒提示词" detail={`适用于所有 ${engine} 窗口`} open={() => setPanel('prompt')} />
    </Card>
    {quota && <GptNotice wake="quota" />}
    {!s.wake_enabled && <p className={NOTE + ' mt-3 text-center'}>当前线路已暂停。重新开启时，已到期的闹钟可能立刻触发。</p>}
    {s.wake_enabled && <>
    <h3 className={LABEL}>缓存保活</h3>
    <Card padding="none" className="px-3">
      <WakeRow icon="clock" label="空闲后唤醒">{toggle('空闲后唤醒', 'keepalive_enabled')}</WakeRow>
      {s.keepalive_enabled && <>
        <KeepalivePreview schedule={s} disabled={disabled} pause={() => void save({ keepalive_paused_until_user: !s.keepalive_paused_until_user })} />
        <WakeInterval minutes={pendingMinutes ?? s.keepalive_minutes} disabled={disabled || pendingMinutes !== null}
          onSave={minutes => void save({ keepalive_minutes: minutes })} />
        <p className={`${NOTE} mb-2`}>{s.keepalive_paused_until_user
          ? '手聊或收到正式主动消息后恢复，其他唤醒照常。'
          : '手聊和其他唤醒刷新后重新计时。保活会使用额度。'}</p>
        <div className="border-t border-[var(--color-border-light)]">
          <WakeRow icon="sliders" label="保活限制" open={() => setPanel('rules')}
            detail={`今日 ${s.keepalive_count} / ${s.keepalive_daily_limit} 次${s.keepalive_sleep_enabled ? ' · 睡眠时段暂停' : ''}`} />
        </div>
      </>}
      <details className={NOTE}>
        <summary className="cursor-pointer py-3">保活状态 · {s.keepalive_paused_until_user ? '已暂停' : !s.keepalive_enabled ? '未开启' :
          s.cache_keepalive_deadline ? '已安排' : '等待下次刷新'}</summary>
        <p className="pb-3">最近计时起点 · {fmt(s.last_cache_refresh_at)}</p>
      </details>
    </Card>
    <h3 className={LABEL}>其他唤醒方式</h3>
    <Card padding="none" className={CARD}>
      <WakeRow icon="spark" label="随机唤醒" detail="每天随机两次">{toggle('随机唤醒', 'random_wake_enabled')}</WakeRow>
      <WakeRow icon="bell" label="自主闹钟" detail={s.next_agent_wake_at ? '下次 · ' + fmt(s.next_agent_wake_at) : '允许模型自行安排'} open={() => setPanel('alarm')}>
        {toggle('自主闹钟', 'agent_wake_enabled')}
      </WakeRow>
      <WakeRow icon="chat" label="对话沉默检查" detail={`${s.silence_min_minutes}–${s.silence_max_minutes} 分钟`} open={() => setPanel('silence')}>
        {toggle('对话沉默检查', 'conversation_silence_enabled')}
      </WakeRow>
      <WakeRow icon="moon" label="长沉默唤醒" detail={`${s.long_silence_first_hours}、${s.long_silence_second_hours} 小时后`} open={() => setPanel('long')}>
        {toggle('长沉默唤醒', 'long_silence_enabled')}
      </WakeRow>
      <WakeRow icon="clock" label="主动追问" open={() => setPanel('follow')}
        detail={`至少间隔 ${s.followup_min_minutes} 分钟，最多 ${s.followup_max_count} 次${s.agent_wake_enabled ? '' : ' · 已关闭'}`} />
    </Card>
    <h3 className={LABEL}>醒来之后</h3>
    <Card padding="none" className={CARD}>
      <WakeRow icon="tool" label="允许使用普通 MCP" detail="仅执行当前窗口自动允许的工具，不等待审批">
        {toggle('允许使用普通 MCP', 'wake_mcp_enabled')}
      </WakeRow>
      <WakeRow icon="bell" label="Bark 推送" detail="静默留言仅进通知中心，跳过时不推送">
        {toggle('Bark 推送', 'bark_notification_enabled')}
      </WakeRow>
      {!ready && <p className={`${NOTE} py-3`}>{!notifications ? '正在读取通知设置…' : !notifications.ok ? '通知设置读取失败' : <>
        请先到 <Link href="/settings/notifications" className="underline">设置 → 通知</Link> 完成 Bark 配置。
      </>}</p>}
      {notifications?.ok && <div className={`${NOTE} py-3`}>
        最近 Bark 推送 · {recent
          ? `${notificationStatus(recent.status)} · ${recent.sent_count}/${recent.total_count} · ${fmt(recent.sent_at || recent.updated_at)}`
          : '还没有发送记录'}
        {recent?.last_error && <p className="text-[var(--color-danger)]">{recent.last_error}</p>}
      </div>}
    </Card>
    </>}
    {!quota && s.last_error && <p className="mt-3 text-note text-[var(--color-danger)]">{s.last_error}</p>}
    <p className={`${NOTE} mt-4 text-center`}>后台轮次上限 · 滚动 24 小时内 {s.background_turn_limit} 次</p>
    <button type="button" className="min-h-11 w-full text-meta text-[var(--color-danger)] disabled:opacity-50"
      disabled={stopDisabled} onClick={() => setPanel('stop')}>停止此线路的所有后台唤醒</button>

    {panel && <DetailPanel open onClose={close} mode="modal" width="max-w-md">
      <section role="dialog" aria-label={titles[panel]} className="wrap-anywhere">
        <header className="mb-2 flex items-center justify-between gap-2">
          <h2 className="text-note font-medium">{titles[panel]}</h2>
          <button type="button" aria-label="关闭唤醒详情" disabled={saving} onClick={close} className="size-11 shrink-0 text-xl">×</button>
        </header>
        {panel === 'prompt' ? <WakePromptEditor engine={isGpt ? 'gpt' : 'cc'} /> : <>
          {failure}
          <WakeSettingsForm panel={panel} schedule={s} disabled={panel === 'stop' ? stopDisabled : disabled}
            save={save} close={close} />
        </>}
      </section>
    </DetailPanel>}
  </div>
}

async function readSchedule(query: string, signal?: AbortSignal) {
  const response = await fetch(`/api/cc-agent-wake?${query}`, { cache: 'no-store', signal })
  const payload = await response.json() as Payload
  if (!response.ok || !payload.ok || !payload.schedule) throw new Error(payload.error || '读取失败')
  return payload.schedule
}
