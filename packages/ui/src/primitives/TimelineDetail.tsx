import { useCallback, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { IconButton } from './Button.js'
import { Dialog, DialogTitle } from './Dialog.js'
import { MobileSheet } from './MobileSheet.js'
import { ModalDialog } from './ModalDialog.js'
import { hasSelectionInside, isImeComposingEvent } from './primitive-helpers.js'
import { TimelineRow, type TimelineRowProps } from './TimelineRow.js'

export interface TimelineDetailProps {
  trigger: HTMLButtonElement
  onClose: () => void
  title: string
  icon?: ReactNode
  meta?: ReactNode
  navigation?: {
    index: number
    count: number
    previousLabel: string
    nextLabel: string
    onChange: (index: number) => void
  }
  children: ReactNode
}

export function TimelineDetail({ trigger, onClose, title, icon, meta, navigation, children }: TimelineDetailProps) {
  // Keep the surface mounted when its source row reflows or live data changes.
  const [compact] = useState(() => {
    const width = (trigger.closest<HTMLElement>('.helmx-timeline-row-container') ?? trigger.parentElement)?.clientWidth ?? 0
    return (width > 0 && width <= 520) || window.matchMedia?.('(max-width: 680px)').matches === true
  })
  const bodyRef = useRef<HTMLDivElement>(null)
  const attachBody = useCallback((body: HTMLDivElement | null) => {
    bodyRef.current = body
    if (!body) return
    const close = () => onClose()
    body.addEventListener('helmx:hand-off-preview', close)
    return () => {
      body.removeEventListener('helmx:hand-off-preview', close)
      bodyRef.current = null
    }
  }, [onClose])
  const move = (offset: number) => {
    if (navigation === undefined) return
    const index = navigation.index + offset
    if (index < 0 || index >= navigation.count) return
    const body = bodyRef.current
    if (body?.contains(document.activeElement)) body.focus({ preventScroll: true })
    if (body?.parentElement) {
      body.parentElement.scrollTop = 0
      body.parentElement.scrollLeft = 0
    }
    navigation.onChange(index)
  }
  const onKeyDown = (event: KeyboardEvent) => {
    if (navigation === undefined || event.defaultPrevented || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey || isImeComposingEvent(event)) return
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
    const target = event.target
    if (!(target instanceof Element) || target.closest('input, textarea, [contenteditable]:not([contenteditable="false"]), pre, [role="menu"], [role="listbox"], [role="tablist"], [role="slider"]')) return
    const dialog = bodyRef.current?.closest<HTMLElement>('[role="dialog"]')
    if (!dialog || target.closest('[role="dialog"], [role="alertdialog"]') !== dialog || hasSelectionInside(dialog)) return
    event.preventDefault()
    move(event.key === 'ArrowLeft' ? -1 : 1)
  }
  const headerActions = navigation !== undefined ? (
    <div className="helmx-timeline-detail-navigation">
      <IconButton size="sm" icon="chevron-up" label={navigation.previousLabel} aria-disabled={navigation.index === 0} onClick={() => move(-1)} />
      <span className="helmx-timeline-detail-position tabular-nums" aria-live="polite">{navigation.index + 1}/{navigation.count}</span>
      <IconButton size="sm" icon="chevron-down" label={navigation.nextLabel} aria-disabled={navigation.index === navigation.count - 1} onClick={() => move(1)} />
    </div>
  ) : undefined
  const body = <div ref={attachBody} className="helmx-timeline-detail-content" role="region" aria-label={title} tabIndex={0}>{children}</div>
  const titleText = <span className="truncate" title={title}>{title}</span>

  return (
    <div onKeyDown={navigation !== undefined ? onKeyDown : undefined}>
      {compact ? (
        <Dialog open onOpenChange={(open) => { if (!open) onClose() }}>
          <MobileSheet className="helmx-timeline-detail" overlayClassName="helmx-timeline-detail-backdrop" heading={<>{icon}<DialogTitle>{titleText}</DialogTitle>{meta}</>} headerActions={headerActions}>
            {body}
          </MobileSheet>
        </Dialog>
      ) : (
        <ModalDialog open dockable allowDock={false} allowMinimize={false} onClose={onClose} className="helmx-timeline-detail" size="lg" title={titleText} icon={icon} titleExtra={meta} headerActions={headerActions}>
          {body}
        </ModalDialog>
      )}
    </div>
  )
}

export interface TimelineDetailRowProps extends Omit<TimelineRowProps, 'detail' | 'disclosure'> {
  detailTitle?: string
  children: ReactNode | ((onClose: () => void) => ReactNode)
}

export function TimelineDetailRow({ detailTitle, children, ...row }: TimelineDetailRowProps) {
  const [trigger, setTrigger] = useState<HTMLButtonElement | null>(null)
  const close = () => setTrigger(null)
  return (
    <>
      <TimelineRow {...row} detail={{ label: detailTitle ?? row.title, onOpen: setTrigger }} />
      {trigger !== null ? <TimelineDetail trigger={trigger} onClose={close} title={detailTitle ?? row.title}>{typeof children === 'function' ? children(close) : children}</TimelineDetail> : null}
    </>
  )
}
