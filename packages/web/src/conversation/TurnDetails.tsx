import { useRef, type ReactNode } from 'react'
import { HelmxIcon, TimelineDetailGroup, useIsomorphicLayoutEffect, type OpenTimelineDetail } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { MarkdownView } from './MarkdownView.js'
import { ToolElapsed } from './ToolElapsed.js'
import { ToolExpandedBody } from './ToolExpandedBody.js'
import { hasToolTiming } from './conversation-activity-model.js'
import type { AssistantSegment, FoldableStep } from './timeline-model.js'
import { toolLinePresentation } from './tool-execution-model.js'

function stepKey(step: FoldableStep): string {
  return step.kind === 'thinking' ? step.thinking.key : step.tool.key
}

export function TurnDetails({ steps, blocks, conversationId, renderNote, children }: {
  steps: readonly FoldableStep[]
  blocks?: readonly AssistantSegment[]
  conversationId: number
  renderNote?: (note: Extract<AssistantSegment, { kind: 'text' }>) => ReactNode
  children: (open: OpenTimelineDetail) => ReactNode
}) {
  const { t, locale } = useWebLocale()
  return <TimelineDetailGroup.Source resolve={(key, close, navigate) => {
    const index = steps.findIndex(step => stepKey(step) === key)
    const record = steps[index] ?? blocks?.find(block => (block.kind === 'tool' ? block.tool.key : block.key) === key)
    if (record?.kind === 'text' && renderNote) return { title: t('conv.exec.note'), children: renderNote(record) }
    if (record?.kind !== 'thinking' && record?.kind !== 'tool') return
    const line = record.kind === 'tool' ? toolLinePresentation(record.tool, locale) : undefined
    const running = record.kind === 'thinking' ? record.thinking.active === true : record.tool.status === 'running'
    const failed = line?.error === true
    const icon = failed ? 'x' : running ? 'loader' : line?.icon
    const elapsed = record.kind === 'tool' && hasToolTiming(record.tool) ? <ToolElapsed tool={record.tool} /> : undefined
    return {
      title: line?.title ?? t(running ? 'status.thinking' : 'conv.thinking.label'),
      icon: icon && <HelmxIcon name={icon} size={14} className={failed ? 'trace-detail-icon-err' : running ? 'spin-slow' : undefined} aria-hidden="true" />,
      meta: failed || elapsed ? <span className="trace-detail-meta tabular-nums">{failed && <span className="helmx-sr-only">{t('status.failed')}</span>}{elapsed}</span> : undefined,
      navigation: index >= 0 && steps.length > 1 ? {
        index, count: steps.length,
        previousLabel: t('conv.exec.prevStep'), nextLabel: t('conv.exec.nextStep'),
        onChange: next => navigate(stepKey(steps[next]!)),
      } : undefined,
      children: record.kind === 'thinking'
        ? <ThinkingBody key={key} text={record.thinking.text} conversationId={conversationId} active={running} />
        : <div key={key} className="trace-expanded-body"><ToolExpandedBody tool={record.tool} conversationId={conversationId} onClose={close} /></div>,
    }
  }}>{children}</TimelineDetailGroup.Source>
}

function ThinkingBody({ text, active, conversationId }: { text: string; active: boolean; conversationId?: number }) {
  const bodyRef = useRef<HTMLDivElement>(null)
  const stickToBottom = useRef(true)
  useIsomorphicLayoutEffect(() => {
    if (!active) return
    const scroll = bodyRef.current?.closest<HTMLElement>('.helmx-modal-body, .helmx-mobile-sheet-body')
    if (!scroll) return
    const onScroll = () => { stickToBottom.current = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight <= 24 }
    scroll.addEventListener('scroll', onScroll, { passive: true })
    return () => scroll.removeEventListener('scroll', onScroll)
  }, [active])
  useIsomorphicLayoutEffect(() => {
    const scroll = bodyRef.current?.closest<HTMLElement>('.helmx-modal-body, .helmx-mobile-sheet-body')
    if (active && stickToBottom.current && scroll) scroll.scrollTop = scroll.scrollHeight
  }, [text, active])

  return (
    <div ref={bodyRef} className="trace-expanded-body selectable thinking-expanded-body">
      <MarkdownView text={text} conversationId={conversationId} streaming={active} />
    </div>
  )
}
