import Card from '@/app/components/Card'
import type { CcMessage } from './types'

type Props = { wake: 'quota' | 'failed' } | { reply: Pick<CcMessage, 'deliveryState' | 'text'> }

export default function GptNotice(props: Props) {
  const wake = 'wake' in props
  const quota = !wake || props.wake === 'quota'
  const title = wake ? '上次主动唤醒未完成' : 'ChatGPT 共享额度已用完'
  const detail = wake
    ? quota ? '当时 ChatGPT 共享额度已用完。额度恢复后，可以发条消息继续。' : '请在本窗口的「主动唤醒」设置里查看原因。'
    : '可以到 ChatGPT 设置查看用量，额度恢复后再试。'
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
          <p className="mt-1 text-note leading-relaxed text-[var(--color-text-secondary)]">{detail}</p>
          {saved && <p className="mt-2 flex items-center gap-1 text-xs text-[var(--color-text-secondary)]">
            <svg aria-hidden="true" viewBox="0 0 16 16" className="size-3.5 shrink-0 text-[var(--color-digested)]" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d="m3 8 3 3 7-7" /></svg>
            {saved}
          </p>}
        </div>
      </div>
    </Card>
  )
}
