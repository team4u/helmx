import { useRef, type ReactNode } from 'react'
import { HelmxIcon, TimelineDetailGroup, useIsomorphicLayoutEffect, type OpenTimelineDetail } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { ProcessPageAction } from './ProcessPageAction.js'
import { useProcessPages, type ProcessPages } from './use-process-pages.js'
import { MarkdownView } from './MarkdownView.js'
import { ToolElapsed } from './ToolElapsed.js'
import { ToolExpandedBody } from './ToolExpandedBody.js'
import { hasToolTiming, toolLinePresentation } from './tool-line.js'
import { resolveTurnDetail, type AssistantTurnPresentation, type TurnBlock } from './turn-presentation.js'

export function TurnDetails({ presentation, conversationId, processEntryId, renderNote, children }: {
  presentation: AssistantTurnPresentation
  conversationId: number
  processEntryId?: number
  renderNote: (note: Extract<TurnBlock, { kind: 'text' }>) => ReactNode
  children: (open: OpenTimelineDetail, pages: ProcessPages) => ReactNode
}) {
  const { t, locale } = useWebLocale()
  const pages = useProcessPages(conversationId, presentation.process, processEntryId)
  return <TimelineDetailGroup.Source resolve={(key, close, navigate) => {
    const detail = resolveTurnDetail({ ...presentation, process: pages.records }, key)
    if (!detail) return
    const { record, index, steps } = detail
    if (record.kind === 'text') return { title: t('conv.exec.note'), children: renderNote(record) }
    if (record.kind === 'failure') return
    const line = record.kind === 'tool' ? toolLinePresentation(record.tool, locale) : undefined
    const running = record.kind === 'thinking' ? record.thinking.active === true : record.tool.status === 'running'
    const failed = line?.error === true
    const icon = failed ? 'x' : running ? 'loader' : line?.icon
    const elapsed = record.kind === 'tool' && hasToolTiming(record.tool) ? <ToolElapsed tool={record.tool} /> : undefined
    return {
      title: line?.title ?? t(running ? 'status.thinking' : 'conv.thinking.label'),
      icon: icon && <HelmxIcon name={icon} size={14} className={failed ? 'trace-detail-icon-err' : running ? 'spin-slow' : undefined} aria-hidden="true" />,
      meta: failed || elapsed ? <span className="trace-detail-meta tabular-nums">{failed && <span className="helmx-sr-only">{t('status.failed')}</span>}{elapsed}</span> : undefined,
      navigation: steps && steps.length > 1 ? {
        index, count: steps.length,
        previousLabel: t('conv.exec.prevStep'), nextLabel: t('conv.exec.nextStep'),
        onChange: next => navigate(steps[next]!.key),
      } : undefined,
      children: <>
        {pages.older && index === 0 && <ProcessPageAction pages={pages} request={pages.older.request} />}
        {record.kind === 'thinking'
          ? <ThinkingBody key={key} text={record.thinking.text} conversationId={conversationId} active={running} />
          : <div key={key} className="trace-expanded-body"><ToolExpandedBody tool={record.tool} conversationId={conversationId} onClose={close} backfill={pages.backfillFor(record.tool.resultEntryId)} /></div>}
        {pages.newer && steps && index === steps.length - 1 && <ProcessPageAction pages={pages} request={pages.newer.request} />}
      </>,
    }
  }}>{open => children(open, pages)}</TimelineDetailGroup.Source>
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
