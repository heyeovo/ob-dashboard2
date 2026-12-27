import Card from '@/app/components/Card'
import type { CcMessage } from './types'

type Props = { wake: 'quota' | 'failed' } | { reply: Pick<CcMessage, 'deliveryState' | 'text' | 'deliveryNote' | 'gptQuotaExceeded'> }

export default function GptNotice(props: Props) {
  const wake = 'wake' in props
  const quota = wake ? props.wake === 'quota' : props.reply.gptQuotaExceeded
  const state = wake ? undefined : props.reply.deliveryState
  const title = wake ? '上次主动唤醒未完成' : quota ? 'ChatGPT 共享额度已用完'
    : state === 'detached' ? '正在核对回复进度'
    : state === 'persistence_unknown' ? '保存状态待确认' : 'GPT 回复中断'
  const reason = wake ? '' : props.reply.deliveryNote?.replace(/回复中断；已有内容已保存到 Haven$/, '').trim()
  const detail = wake
    ? quota ? '当时 ChatGPT 共享额度已用完。额度恢复后，可以发条消息继续。' : '请在本窗口的「主动唤醒」设置里查看原因。'
    : quota ? '可以到 ChatGPT 设置查看用量，额度恢复后再试。'
    : reason || '没有收到具体错误原因。请先核对已有结果，再决定是否继续。'
  const saved = !wake && props.reply.deliveryState === 'saved'
    ? props.reply.text.trim() ? '部分回复已保存' : '你的消息已保存' : ''
  return (
    <Card className="my-2 w-fit max-w-full">
      <div role="status" className="flex items-start gap-3 text-left">
        <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-[var(--color-primary-soft)] text-[var(--color-primary)]">
          <svg aria-hidden="true" viewBox="0 0 24 24" className="size-5" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round">
            <circle cx="12" cy="12" r="9" />
            <path d="M12 7v5l3.5 2" />
          </svg>
        </span>
        <div className="min-w-0">
          <p className="text-sm font-medium text-[var(--color-text-heading)]">{title}</p>
          <p className="mt-1 break-words text-note leading-relaxed text-[var(--color-text-secondary)]">{detail}</p>
          {state === 'not_saved' && <p className="mt-2 text-xs text-[var(--color-danger)]">本轮未保存</p>}
          {quota && state === 'persistence_unknown' && <p className="mt-2 text-xs">保存状态待确认</p>}
          {saved && <p className="mt-2 flex items-center gap-1 text-xs text-[var(--color-text-secondary)]">
            <svg aria-hidden="true" viewBox="0 0 16 16" className="size-3.5 shrink-0 text-[var(--color-digested)]" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d="m3 8 3 3 7-7" /></svg>
            {saved}
          </p>}
        </div>
      </div>
    </Card>
  )
}
