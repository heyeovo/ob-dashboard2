'use client'

import Link from 'next/link'
import { useGptConnection } from '../../cc/useGptConnection'
import { gptConnectionLabel } from '../../cc/gptConnectionUi'
import { useCallback, useEffect, useState } from 'react'
import {
  AutomationRequestError,
  fetchDailyReviewStatus,
  fetchWeeklyJourneyStatus,
  runWeeklyJourney,
  updateAutomationExecution,
  updateWeeklyJourneySchedule,
  type AutomationStatus,
} from '../../lib/journeyAutomation'

type PersonaOption = { id: string; name?: string }
type DailyConfig = { enabled?: boolean; daily_hour?: number; daily_minute?: number }
type ExecutionEngine = 'api' | 'pro' | 'gpt_subscription'

const WEEKDAYS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日']

function displayTime(value?: string) {
  if (!value) return '尚无记录'
  const parsed = new Date(value)
  return Number.isNaN(parsed.getTime()) ? value : parsed.toLocaleString('zh-CN', { hour12: false })
}

function readableError(error: unknown) {
  if (error instanceof AutomationRequestError) return error.message
  return error instanceof Error ? error.message : String(error)
}

function numberValue(value: unknown, fallback: number) {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : fallback
}

export default function WeeklyJourneyStatusCard() {
  const [weeklyStatus, setWeeklyStatus] = useState<AutomationStatus | null>(null)
  const [dailyStatus, setDailyStatus] = useState<AutomationStatus | null>(null)
  const [personas, setPersonas] = useState<PersonaOption[]>([])
  const [personaId, setPersonaId] = useState('')
  const [savedPersonaId, setSavedPersonaId] = useState('')
  const [savedReviewedThroughDate, setSavedReviewedThroughDate] = useState('')
  const [weeklyEnabled, setWeeklyEnabled] = useState(false)
  const [weekday, setWeekday] = useState(0)
  const [weeklyHour, setWeeklyHour] = useState(5)
  const [weeklyMinute, setWeeklyMinute] = useState(0)
  const [reviewedThroughDate, setReviewedThroughDate] = useState('')
  const [dailyEnabled, setDailyEnabled] = useState(true)
  const [dailyHour, setDailyHour] = useState(4)
  const [dailyMinute, setDailyMinute] = useState(30)
  const [dailyEngine, setDailyEngine] = useState<ExecutionEngine>('api')
  const [dailyModel, setDailyModel] = useState('claude-sonnet-4-6')
  const gpt = useGptConnection(dailyEngine === 'gpt_subscription')
  const gptModels = gpt.models?.ok ? gpt.models.models : []
  const [weeklyEngine, setWeeklyEngine] = useState<ExecutionEngine>('api')
  const [weeklyModel, setWeeklyModel] = useState('claude-sonnet-4-6')
  const [loading, setLoading] = useState(true)
  const [savingDaily, setSavingDaily] = useState(false)
  const [savingWeekly, setSavingWeekly] = useState(false)
  const [running, setRunning] = useState(false)
  const [executionFeedback, setExecutionFeedback] = useState<{ task: string; message: string; failed?: boolean } | null>(null)
  const [savingExecution, setSavingExecution] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  const load = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const [weekly, daily, personaResponse, configResponse] = await Promise.all([
        fetchWeeklyJourneyStatus(),
        fetchDailyReviewStatus(),
        fetch('/api/cc-personas', { cache: 'no-store' }),
        fetch('/api/config', { cache: 'no-store' }),
      ])
      const personaPayload = await personaResponse.json().catch(() => ({}))
      const configPayload = await configResponse.json().catch(() => ({}))
      if (!personaResponse.ok) throw new Error(personaPayload.error || '读取协作者失败')
      if (!configResponse.ok) throw new Error(configPayload.error || '读取日回顾设置失败')
      const rows = Array.isArray(personaPayload.personas) ? personaPayload.personas : []
      const weeklyPolicy = weekly.schedule?.policy || {}
      const dailyConfig = (configPayload.daily_review || {}) as DailyConfig
      setWeeklyStatus(weekly)
      setDailyStatus(daily)
      setPersonas(rows)
      setWeeklyEnabled(Boolean(weekly.schedule?.enabled))
      setWeekday(numberValue(weeklyPolicy.weekday, 0))
      setWeeklyHour(numberValue(weeklyPolicy.hour, 5))
      setWeeklyMinute(numberValue(weeklyPolicy.minute, 0))
      const configuredPersonaId = String(weeklyPolicy.persona_id || (rows.length === 1 ? rows[0].id || '' : ''))
      const configuredReviewedThrough = String(weeklyPolicy.reviewed_through_date || '')
      setReviewedThroughDate(configuredReviewedThrough)
      setSavedReviewedThroughDate(configuredReviewedThrough)
      setPersonaId(configuredPersonaId)
      setSavedPersonaId(configuredPersonaId)
      setDailyEnabled(dailyConfig.enabled !== false)
      setDailyHour(numberValue(dailyConfig.daily_hour, 4))
      setDailyMinute(numberValue(dailyConfig.daily_minute, 30))
      setDailyEngine(daily.schedule?.execution_engine ?? 'api')
      setDailyModel(String(daily.schedule?.execution_model || 'claude-sonnet-4-6'))
      setWeeklyEngine(weekly.schedule?.execution_engine === 'pro' ? 'pro' : 'api')
      setWeeklyModel(String(weekly.schedule?.execution_model || 'claude-sonnet-4-6'))
    } catch (loadError) {
      setError(readableError(loadError))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    const timer = window.setTimeout(() => void load(), 0)
    return () => window.clearTimeout(timer)
  }, [load])

  const saveDaily = async () => {
    setSavingDaily(true); setError(''); setNotice('')
    try {
      const response = await fetch('/api/config', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          persist: true,
          daily_review: { enabled: dailyEnabled, daily_hour: dailyHour, daily_minute: dailyMinute },
        }),
      })
      const payload = await response.json().catch(() => ({}))
      if (!response.ok || payload.ok === false) throw new Error(payload.error || '保存日回顾时间失败')
      setNotice('日回顾时间已保存并立即生效。')
      await load()
    } catch (saveError) { setError(readableError(saveError)) } finally { setSavingDaily(false) }
  }

  const saveWeekly = async () => {
    if (weeklyEnabled && !personaId) { setError('启用 weekly journey 前请先选择协作者。'); return }
    if (!reviewedThroughDate) { setError('请先填写“已梳理至”日期。'); return }
    setSavingWeekly(true); setError(''); setNotice('')
    try {
      await updateWeeklyJourneySchedule({
        enabled: weeklyEnabled, weekday, hour: weeklyHour, minute: weeklyMinute, personaId,
        reviewedThroughDate,
      })
      setNotice('每周关系轨迹设置已保存并立即生效。')
      await load()
    } catch (saveError) { setError(readableError(saveError)) } finally { setSavingWeekly(false) }
  }

  const runNow = async () => {
    if (!personaId) { setError('请先选择本次候选使用的协作者。'); return }
    if (!reviewedThroughDate) { setError('请先保存“已梳理至”日期。'); return }
    setRunning(true); setError(''); setNotice('')
    try {
      const result = await runWeeklyJourney(personaId)
      setNotice(result.status === 'pending_exists' ? '这个协作者已有待处理候选，请先审核或重试，未再次调用模型。' : result.status === 'exists' ? '相同范围和输入已经有候选，没有重复创建。' : result.status === 'running' ? '这次候选正在生成，请稍后刷新状态。' : '候选已经生成，等待你到关系轨迹页审核。')
      await load()
    } catch (runError) { await load(); setError(readableError(runError)) } finally { setRunning(false) }
  }

  const saveExecution = async (
    taskType: 'daily_review' | 'weekly_journey',
    engine: ExecutionEngine,
    model: string,
  ) => {
    setSavingExecution(taskType); setExecutionFeedback(null); setError(''); setNotice('')
    try {
      const { schedule } = await updateAutomationExecution(taskType, engine, model)
      if (schedule?.execution_engine !== engine || (engine !== 'api' && schedule.execution_model !== model)) {
        throw new Error('未能确认保存结果，请刷新后查看。')
      }
      const update = taskType === 'daily_review' ? setDailyStatus : setWeeklyStatus
      update(previous => previous && { ...previous, schedule })
      setExecutionFeedback({ task: taskType, message: '执行方式已保存，下次生成时生效。' })
    } catch (saveError) {
      setExecutionFeedback({ task: taskType, message: readableError(saveError), failed: true })
    } finally { setSavingExecution('') }
  }

  if (loading) return <div className="rounded-[var(--radius-lg)] border border-[var(--color-border-light)] bg-[var(--color-surface)] py-8 text-center text-sm text-[var(--color-text-disabled)]">读取自动化调度中…</div>
  if (error && !weeklyStatus) return <div className="rounded-xl border border-[var(--color-danger-border)] bg-[var(--color-danger-bg)] p-3 text-sm text-[var(--color-danger)]">{error}<button onClick={() => void load()} className="ml-3 underline">重试</button></div>

  const weeklySchedule = weeklyStatus?.schedule || {}
  const dailySchedule = dailyStatus?.schedule || {}
  const weeklyLatest = weeklyStatus?.latest_run || {}
  const dailyExecution = dailyStatus?.latest_execution || {}
  const weeklyExecution = weeklyStatus?.latest_execution || {}
  const reviewWindow = weeklyStatus?.review_window || {}

  const executionControls = (
    taskType: 'daily_review' | 'weekly_journey',
    engine: ExecutionEngine,
    setEngine: (value: ExecutionEngine) => void,
    model: string,
    setModel: (value: string) => void,
    latest: NonNullable<AutomationStatus['latest_execution']>,
  ) => (
    <div className="mt-3 rounded-xl border border-[var(--color-border)] p-3">
      <div className="flex flex-wrap items-end gap-3">
        <label className="text-xs text-[var(--color-text-tertiary)]">执行方式
          <select value={engine} disabled={!!savingExecution} onChange={event => {
            const next = event.target.value as ExecutionEngine
            const saved = taskType === 'daily_review' ? dailySchedule : weeklySchedule
            setExecutionFeedback(null)
            setEngine(next)
            setModel(next === saved.execution_engine && saved.execution_model
              ? saved.execution_model : next === 'pro' ? 'claude-sonnet-4-6' : '')
          }} className="mt-1 block min-h-11 rounded-md border bg-[var(--color-surface)] px-2 py-2 text-base">
            <option value="api">API 中转站</option><option value="pro">Claude Pro</option>
            {taskType === 'daily_review' && <option value="gpt_subscription">GPT 订阅</option>}
          </select>
        </label>
        {engine === 'pro' ? <label className="text-xs text-[var(--color-text-tertiary)]">Pro 模型
          <select value={model} disabled={!!savingExecution} onChange={event => { setExecutionFeedback(null); setModel(event.target.value) }} className="mt-1 block rounded-md border bg-[var(--color-surface)] px-2 py-2 text-sm">
            <option value="claude-sonnet-4-6">Sonnet 4.6</option><option value="claude-opus-4-6">Opus 4.6</option>
          </select>
        </label> : engine === 'gpt_subscription' ? (
          <div className="min-w-0 max-w-full flex-auto">
            <label className="text-xs text-[var(--color-text-secondary)]">GPT 模型
              <select value={model} disabled={gpt.loading || !gptModels.length || !!savingExecution}
                onChange={event => { setExecutionFeedback(null); setModel(event.target.value) }}
                className="mt-1 block min-h-11 w-full rounded-md border bg-[var(--color-surface)] px-2 py-2 text-base">
                <option value="">{gpt.loading ? '正在读取模型…' : '请选择模型'}</option>
                {model && !gptModels.some(item => item.slug === model) && <option disabled value={model}>{model}（已保存）</option>}
                {gptModels.map(item => <option key={item.slug} value={item.slug}>{item.displayName || item.slug}</option>)}
              </select>
            </label>
            {!gpt.loading && (!gptModels.length || (model && !gptModels.some(item => item.slug === model))) && (
              <p role="status" className="text-note text-[var(--color-text-secondary)]">
                {!gpt.ready ? gptConnectionLabel(gpt.connection, false) : !gptModels.length ? '未读取到可用模型' : '原模型暂不可用，请重新选择'}
                <button type="button" className="ml-2 min-h-11 text-[var(--color-primary)]" onClick={() => void gpt.reload()}>刷新</button>
              </p>
            )}
          </div>
        ) : <div className="pb-2 text-xs text-[var(--color-text-disabled)]">沿用“模型设置”中的当前 API 连接</div>}
        <button onClick={() => void saveExecution(taskType, engine, model)} disabled={!!savingExecution || (engine === 'gpt_subscription' && (!gpt.ready || !gptModels.some(item => item.slug === model)))} className="rounded-[var(--radius-md)] border border-[var(--color-border)] px-4 py-2 text-sm disabled:opacity-40">{savingExecution === taskType ? '保存中…' : '保存执行方式'}</button>
      </div>
      {executionFeedback?.task === taskType && <p role={executionFeedback.failed ? 'alert' : 'status'}
        className={`mt-2 text-note ${executionFeedback.failed ? 'text-[var(--color-danger)]' : 'text-[var(--color-text-secondary)]'}`}>
        {executionFeedback.message}
      </p>}
      <div className="mt-2 text-note leading-5 text-[var(--color-text-secondary)]">{engine === 'gpt_subscription' && '手动补写、定时日回顾和手动对话切片共用这个模型，消耗当前 ChatGPT 账号的共享额度。'}失败后不会自动换线。</div>
      {latest.started_at ? <div className={`mt-2 rounded-lg px-3 py-2 text-xs ${latest.status === 'failed' ? 'bg-[var(--color-danger-bg)] text-[var(--color-danger)]' : 'bg-[var(--color-surface-secondary)] text-[var(--color-text-secondary)]'}`}>
        最近实际执行：{latest.actual_engine === 'gpt_subscription' ? 'GPT 订阅' : latest.actual_engine === 'pro' ? 'Claude Pro' : 'API'} · {latest.model || '默认模型'} · {latest.status === 'running' ? '生成中…' : latest.status === 'failed' ? `失败（${latest.error_code || 'model_error'}）：${latest.error || '未知错误'}` : latest.status === 'skipped' ? '未调用模型（已有候选或相同输入）' : '完成'} · {displayTime(latest.completed_at || latest.started_at)}
      </div> : null}
    </div>
  )

  return (
    <div className="space-y-6">
      <section id="daily-review" className="rounded-[var(--radius-lg)] border border-[var(--color-border-light)] bg-[var(--color-surface)] p-4 sm:p-5">
        <div className="mb-4">
          <h2 className="font-semibold text-[var(--color-text-heading)]">独立日回顾</h2>
          <p className="mt-1 text-xs leading-5 text-[var(--color-text-tertiary)]">每天按香港时间统计 04:00–次日 04:00；生成结果归到开始日，不进入普通记忆桶。</p>
        </div>
        <div className="mb-4 grid gap-3 sm:grid-cols-3">
          <div className="rounded-xl bg-[var(--color-surface-secondary)] p-3"><div className="text-2xs text-[var(--color-text-tertiary)]">日界线</div><div className="mt-1 text-sm">04:00（固定）</div></div>
          <div className="rounded-xl bg-[var(--color-surface-secondary)] p-3"><div className="text-2xs text-[var(--color-text-tertiary)]">上次运行</div><div className="mt-1 text-sm">{displayTime(dailySchedule.last_run_at)}</div></div>
          <div className="rounded-xl bg-[var(--color-surface-secondary)] p-3"><div className="text-2xs text-[var(--color-text-tertiary)]">下次运行</div><div className="mt-1 text-sm">{dailyEnabled ? displayTime(dailySchedule.next_run_at) : '已停用'}</div></div>
        </div>
        <div className="flex flex-wrap items-end gap-3 rounded-xl border border-[var(--color-border)] p-3">
          <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={dailyEnabled} onChange={event => setDailyEnabled(event.target.checked)} />启用每日生成</label>
          <label className="text-xs text-[var(--color-text-tertiary)]">小时<input type="number" min={0} max={23} value={dailyHour} onChange={event => setDailyHour(numberValue(event.target.value, 4))} className="mt-1 block w-20 rounded-md border px-2 py-2 text-sm" /></label>
          <label className="text-xs text-[var(--color-text-tertiary)]">分钟<input type="number" min={0} max={59} value={dailyMinute} onChange={event => setDailyMinute(numberValue(event.target.value, 30))} className="mt-1 block w-20 rounded-md border px-2 py-2 text-sm" /></label>
          <button onClick={() => void saveDaily()} disabled={savingDaily} className="rounded-[var(--radius-md)] bg-[var(--color-primary)] px-4 py-2 text-sm font-medium text-[var(--color-on-primary)] disabled:opacity-40">{savingDaily ? '保存中…' : '保存日回顾时间'}</button>
        </div>
        {executionControls('daily_review', dailyEngine, setDailyEngine, dailyModel, setDailyModel, dailyExecution)}
        {dailySchedule.last_error && <div className="mt-3 rounded-xl border border-[var(--color-danger-border)] bg-[var(--color-danger-bg)] px-3 py-2 text-xs text-[var(--color-danger)]">最近运行失败：{dailySchedule.last_error}</div>}
      </section>

      <section className="rounded-[var(--radius-lg)] border border-[var(--color-border-light)] bg-[var(--color-surface)] p-4 sm:p-5">
        <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
          <div><div className="flex flex-wrap items-center gap-2"><h2 className="font-semibold text-[var(--color-text-heading)]">每周关系轨迹候选</h2><span className="rounded-full border border-[var(--color-resolved-border)] bg-[var(--color-resolved-bg)] px-2 py-0.5 text-2xs text-[var(--color-resolved)]">只生成候选</span></div><p className="mt-1 text-xs leading-5 text-[var(--color-text-tertiary)]">每周触发，但读取范围从上次人工确认的截止日连续到最近完整日；单次最多 31 天。</p></div>
          <Link href="/journey" className="text-xs text-[var(--color-primary)]">去审核候选 →</Link>
        </div>
        <div className="mb-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
          <div className="rounded-xl bg-[var(--color-surface-secondary)] p-3"><div className="text-2xs text-[var(--color-text-tertiary)]">待确认</div><div className="mt-1 text-sm">{weeklyStatus?.pending_candidates ?? 0} 条</div></div>
          <div className="rounded-xl bg-[var(--color-surface-secondary)] p-3"><div className="text-2xs text-[var(--color-text-tertiary)]">最近运行</div><div className="mt-1 text-sm">{displayTime(weeklySchedule.last_run_at || weeklyLatest.started_at)}</div></div>
          <div className="rounded-xl bg-[var(--color-surface-secondary)] p-3"><div className="text-2xs text-[var(--color-text-tertiary)]">下次运行</div><div className="mt-1 text-sm">{weeklyEnabled ? displayTime(weeklySchedule.next_run_at) : '已停用'}</div></div>
          <div className="rounded-xl bg-[var(--color-surface-secondary)] p-3"><div className="text-2xs text-[var(--color-text-tertiary)]">时区</div><div className="mt-1 text-sm">Asia/Hong_Kong（固定）</div></div>
          <div className="rounded-xl bg-[var(--color-surface-secondary)] p-3"><div className="text-2xs text-[var(--color-text-tertiary)]">本次将读取</div><div className="mt-1 text-sm">{reviewWindow.review_start_date && reviewWindow.review_end_date ? `${reviewWindow.review_start_date} ～ ${reviewWindow.review_end_date}` : reviewWindow.error === 'weekly journey has no newly completed day to review' ? '暂无新完整日' : '请先设置截止日'}</div>{reviewWindow.range_truncated && <div className="mt-1 text-2xs text-[var(--color-pending)]">积压超过 31 天，本次先处理最早一段</div>}</div>
        </div>
        <div className="grid gap-3 rounded-xl border border-[var(--color-border)] p-3 sm:grid-cols-2 lg:grid-cols-6">
          <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={weeklyEnabled} onChange={event => setWeeklyEnabled(event.target.checked)} />启用每周生成</label>
          <label className="text-xs text-[var(--color-text-tertiary)]">星期<select value={weekday} onChange={event => setWeekday(numberValue(event.target.value, 0))} className="mt-1 block w-full rounded-md border bg-[var(--color-surface)] px-2 py-2 text-sm">{WEEKDAYS.map((label, index) => <option key={label} value={index}>{label}</option>)}</select></label>
          <label className="text-xs text-[var(--color-text-tertiary)]">小时<input type="number" min={0} max={23} value={weeklyHour} onChange={event => setWeeklyHour(numberValue(event.target.value, 5))} className="mt-1 block w-full rounded-md border px-2 py-2 text-sm" /></label>
          <label className="text-xs text-[var(--color-text-tertiary)]">分钟<input type="number" min={0} max={59} value={weeklyMinute} onChange={event => setWeeklyMinute(numberValue(event.target.value, 0))} className="mt-1 block w-full rounded-md border px-2 py-2 text-sm" /></label>
          <label className="text-xs text-[var(--color-text-tertiary)]">协作者<select value={personaId} onChange={event => { const value = event.target.value; setPersonaId(value); setReviewedThroughDate(value === savedPersonaId ? savedReviewedThroughDate : '') }} className="mt-1 block w-full rounded-md border bg-[var(--color-surface)] px-2 py-2 text-sm"><option value="">请选择</option>{personas.map(persona => <option key={persona.id} value={persona.id}>{persona.name || persona.id}</option>)}</select></label>
          <label className="text-xs text-[var(--color-text-tertiary)]">已梳理至<input type="date" value={reviewedThroughDate} onChange={event => setReviewedThroughDate(event.target.value)} className="mt-1 block w-full rounded-md border px-2 py-2 text-sm" /></label>
          <div className="flex gap-2 sm:col-span-2 lg:col-span-6"><button onClick={() => void saveWeekly()} disabled={savingWeekly} className="rounded-[var(--radius-md)] bg-[var(--color-primary)] px-4 py-2 text-sm font-medium text-[var(--color-on-primary)] disabled:opacity-40">{savingWeekly ? '保存中…' : '保存每周设置'}</button><button onClick={() => void runNow()} disabled={running || !personaId || !reviewedThroughDate || !reviewWindow.review_start_date || Boolean(weeklyStatus?.pending_candidates)} className="rounded-[var(--radius-md)] border border-[var(--color-border)] px-4 py-2 text-sm disabled:opacity-40">{running ? '正在生成…' : '立即生成候选'}</button></div>
        </div>
        <div className="mt-2 text-2xs leading-5 text-[var(--color-text-disabled)]">候选确认成功或人工确认 no_change 后才推进截止日；失败、拒绝、冲突和仅生成候选均不推进。{weeklyStatus?.pending_candidates ? ' 当前已有待确认候选，已暂停重复生成。' : ''}</div>
        {executionControls('weekly_journey', weeklyEngine, setWeeklyEngine, weeklyModel, setWeeklyModel, weeklyExecution)}
        {weeklySchedule.last_error && <div className="mt-3 rounded-xl border border-[var(--color-danger-border)] bg-[var(--color-danger-bg)] px-3 py-2 text-xs text-[var(--color-danger)]">最近运行失败：{weeklySchedule.last_error}</div>}
      </section>

      {notice && <div className="rounded-xl border border-[var(--color-success-border)] bg-[var(--color-success-bg)] px-3 py-2 text-xs text-[var(--color-success)]">{notice}</div>}
      {error && <div className="rounded-xl border border-[var(--color-danger-border)] bg-[var(--color-danger-bg)] px-3 py-2 text-xs text-[var(--color-danger)]">{error}</div>}
    </div>
  )
}
