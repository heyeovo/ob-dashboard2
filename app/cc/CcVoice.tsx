'use client'

import { useEffect, useRef, useState } from 'react'
import { RAW_VOICE, voiceWav } from '@/app/lib/voice'

type Props = {
  nativeVoice: boolean
  sessionId: string
  disabled: boolean
  canSend: boolean
  onText: (text: string) => void
  onVoice: (text: string, id: string, accepted: () => void) => Promise<void>
}

async function upload(blob: Blob, signal: AbortSignal, sessionId?: string) {
  const query = sessionId ? `?session_id=${encodeURIComponent(sessionId)}` : ''
  const response = await fetch(`/api/cc-voice${query}`, {
    method: 'POST', headers: { 'X-CC-Voice': '1' }, body: blob, signal,
  })
  const result = await response.json().catch(() => null)
  if (!response.ok || !result) throw new Error(result?.error || '上传失败，请重试')
  return result
}

export default function CcVoice(props: Props) {
  const latest = useRef(props)
  useEffect(() => { latest.current = props }, [props])
  const [phase, setPhase] = useState<'idle' | 'permission' | 'recording' | 'ready' | 'transcribe' | 'save'>('idle')
  const [seconds, setSeconds] = useState(0)
  const [error, setError] = useState('')
  const [preview, setPreview] = useState('')
  const recorder = useRef<MediaRecorder | null>(null)
  const controller = useRef<AbortController | null>(null)
  const clip = useRef<{ blob: Blob; url: string; wav?: Blob; text?: string; id?: string } | null>(null)

  function release() {
    controller.current?.abort()
    controller.current = null
    const active = recorder.current
    recorder.current = null
    if (active?.state === 'recording') active.stop()
    active?.stream.getTracks().forEach(track => track.stop())
    if (clip.current) URL.revokeObjectURL(clip.current.url)
    clip.current = null
  }

  useEffect(() => release, [])

  function reset(message = '') {
    release()
    setPreview(''); setError(message); setPhase('idle')
  }

  async function start() {
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      reset('请用支持录音的浏览器通过 HTTPS 打开'); return
    }
    const task = new AbortController()
    controller.current = task
    setError(''); setPhase('permission'); setSeconds(0)
    let stream: MediaStream | undefined
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      if (task.signal.aborted) { stream.getTracks().forEach(track => track.stop()); return }
      const mimeType = ['audio/mp4', 'audio/webm;codecs=opus', 'audio/ogg;codecs=opus'].find(type => MediaRecorder.isTypeSupported(type))
      if (!mimeType) throw new Error('format')
      const active = new MediaRecorder(stream, { mimeType, audioBitsPerSecond: 64000 })
      recorder.current = active
      const chunks: Blob[] = []
      active.ondataavailable = event => { if (event.data.size) chunks.push(event.data) }
      active.onerror = () => { if (!task.signal.aborted) reset('录音中断，请重试') }
      active.onstop = () => {
        if (task.signal.aborted) return
        active.stream.getTracks().forEach(track => track.stop())
        recorder.current = null
        const blob = new Blob(chunks, { type: mimeType.split(';')[0] })
        if (!blob.size || blob.size > 4 * 1024 * 1024) { reset('录音为空或超过 4 MB'); return }
        const url = URL.createObjectURL(blob)
        clip.current = { blob, url }
        setPreview(url); setPhase('ready')
      }
      active.start()
      setPhase('recording')
    } catch (reason) {
      stream?.getTracks().forEach(track => track.stop())
      if (!task.signal.aborted) reset(reason instanceof Error && reason.name === 'NotAllowedError'
        ? '请在浏览器设置中允许麦克风访问' : '无法录音，请检查麦克风或更换浏览器')
    }
  }

  useEffect(() => {
    if (phase !== 'recording') return
    const started = Date.now()
    const stop = () => { if (recorder.current?.state === 'recording') recorder.current.stop() }
    const hide = () => { if (document.hidden) stop() }
    const timer = window.setInterval(() => {
      const elapsed = Math.floor((Date.now() - started) / 1000)
      setSeconds(elapsed)
      if (elapsed >= 120) stop()
    }, 250)
    document.addEventListener('visibilitychange', hide)
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', hide) }
  }, [phase])

  async function finish(mode: 'draft' | 'bubble' | 'native') {
    const recording = clip.current
    const signal = controller.current?.signal
    if (!recording || !signal || phase !== 'ready') return
    setError(''); setPhase(mode === 'native' ? 'save' : 'transcribe')
    try {
      recording.wav ||= await voiceWav(recording.blob)
      if (signal.aborted) return
      let text = RAW_VOICE
      if (mode !== 'native') {
        recording.text ||= (await upload(recording.wav, signal)).text
        if (signal.aborted) return
        if (!recording.text) throw new Error('没有识别到文字')
        if (mode === 'draft') { latest.current.onText(recording.text); reset(); return }
        text = `【语音转文字】${recording.text}`
      }
      setPhase('save')
      recording.id ||= (await upload(recording.wav, signal, props.sessionId)).id
      if (signal.aborted) return
      if (!recording.id || !/^[a-f0-9]{32}$/.test(recording.id)) throw new Error('没有收到原声编号')
      if (!latest.current.canSend || latest.current.disabled) throw new Error('请先处理输入框里的草稿或等待当前回复结束')
      if (mode === 'native' && !latest.current.nativeVoice) throw new Error('当前模型不支持直发原声')
      await latest.current.onVoice(text, recording.id, () => reset())
      if (!signal.aborted) setPhase('ready')
    } catch (reason) {
      if (signal.aborted) return
      setPhase('ready'); setError(reason instanceof Error ? reason.message : '连接失败，请重试')
    }
  }

  if (phase === 'idle' && !error) return (
    <button type="button" aria-label="录音" disabled={props.disabled} onClick={start}
      className="flex size-8 shrink-0 items-center justify-center rounded-full text-[var(--color-text-secondary)] disabled:opacity-40">
      <svg viewBox="0 0 24 24" className="size-5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
        <rect x="9" y="2" width="6" height="13" rx="3"/><path d="M5 10v2a7 7 0 0 0 14 0v-2M12 19v3"/>
      </svg>
    </button>
  )
  return <div data-voice-panel className="min-w-0 flex-1 px-1 text-sm">
    {error && <div role="alert" className="text-xs text-[var(--color-danger)]">{error}</div>}
    {preview && <audio controls className="mt-1 h-10 w-full" src={preview} aria-label="试听录音"/>}
    <div className="flex items-center justify-between gap-2" aria-live="polite">
      <button type="button" className="min-h-11 text-[var(--color-text-secondary)]" onClick={() => reset()}>{error && !preview ? '关闭' : '取消'}</button>
      {phase === 'permission' && <span>等待麦克风授权…</span>}
      {phase === 'recording' && <>
        <span className="tabular-nums text-[var(--color-primary)]">● 录音中 {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')} / 2:00</span>
        <button type="button" className="min-h-11 font-medium" onClick={() => { if (recorder.current?.state === 'recording') recorder.current.stop() }}>结束</button>
      </>}
      {phase === 'ready' && <>
        <button type="button" className="min-h-11" onClick={() => finish('draft')}>转文字</button>
        <button type="button" disabled={!props.canSend || props.disabled} className="min-h-11 font-medium disabled:opacity-40" onClick={() => finish('bubble')}>语音＋文字</button>
        {props.nativeVoice && <button type="button" disabled={!props.canSend || props.disabled} className="min-h-11 font-medium text-[var(--color-primary)] disabled:opacity-40" onClick={() => finish('native')}>直发原声</button>}
      </>}
      {phase === 'transcribe' && <span>正在转写…</span>}
      {phase === 'save' && <span>正在保存原声…</span>}
    </div>
    {phase === 'ready' && <p className="pb-1 text-xs text-[var(--color-text-tertiary)]">{props.canSend ? `用 GPT 订阅转写，发语音会保存录音。${props.nativeVoice ? '直发原声不转写，只在本轮传给 Astra。' : ''}` : '已有草稿，转文字会追加到草稿。'}</p>}
  </div>
}
