import { createContext, useCallback, useContext, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { UiScope } from '../UiScope.js'
import { useIsomorphicLayoutEffect } from '../use-isomorphic-layout-effect.js'
import { IconButton } from './Button.js'
import { Dialog, DialogTitle } from './Dialog.js'
import { MobileSheet } from './MobileSheet.js'
import { ModalDialog } from './ModalDialog.js'
import { isPlainNavKey } from './roving-nav.js'
import { FloatingPortalContainerContext } from './floating-portal-container.js'
import { hasSelectionInside, OverlayLayerContext, type OverlayLayer } from './primitive-helpers.js'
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
    const row = trigger.closest<HTMLElement>('.helmx-timeline-row-container')
    const width = row?.parentElement?.clientWidth || row?.clientWidth || trigger.parentElement?.clientWidth || 0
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
    if (navigation === undefined || !isPlainNavKey(event)) return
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

interface Outlet { element: HTMLDivElement; layer: OverlayLayer | null }

// Portals keep the source plugin's context. Floating controls belong to the destination dialog.
function DetailOutlet({ attach }: { attach: (value: Outlet | null) => void }) {
  const layer = useContext(OverlayLayerContext)
  const ref = useCallback((element: HTMLDivElement | null) => attach(element && { element, layer }), [attach, layer])
  return <div ref={ref} />
}

interface DetailGroup {
  register: (id: string, button: HTMLButtonElement | null, title: string) => void
  open: (id: string, trigger: HTMLButtonElement) => void
  close: () => void
  selected?: string
  outlet: Outlet | null
}
const GroupContext = createContext<DetailGroup | null>(null)

/** Share a reader within one timeline. Async plugin clients can mount in any order. */
export function TimelineDetailGroup({ children, previousLabel, nextLabel, onInspect }: {
  children: ReactNode
  previousLabel: string
  nextLabel: string
  onInspect?: () => void
}) {
  const [buttons] = useState(() => new Map<string, { button: HTMLButtonElement; title: string }>())
  const [selection, select] = useState<{ id: string; trigger: HTMLButtonElement } | null>(null)
  const [outlet, setOutlet] = useState<Outlet | null>(null)
  const register = useCallback((id: string, button: HTMLButtonElement | null, title: string) => {
    if (button) buttons.set(id, { button, title })
    else buttons.delete(id)
    select(current => current && { ...current })
  }, [buttons])
  const open = useCallback((id: string, trigger: HTMLButtonElement) => {
    onInspect?.()
    select({ id, trigger })
  }, [onInspect])
  const close = useCallback(() => select(null), [])
  const selected = selection?.id
  const group = useMemo(() => ({ register, open, close, selected, outlet }), [register, open, close, selected, outlet])
  const rows = useMemo(() => selection ? [...buttons.entries()]
    .filter(([, row]) => !row.button.closest('[hidden]'))
    .sort(([, a], [, b]) => a.button.compareDocumentPosition(b.button) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1) : [], [buttons, selection])
  const index = rows.findIndex(([id]) => id === selected)
  const active = rows[index]?.[1]
  useIsomorphicLayoutEffect(() => { if (selection && !active) close() }, [selection, active, close])
  return <>
    <GroupContext.Provider value={group}>{children}</GroupContext.Provider>
    {selection && active && <TimelineDetail title={active.title} trigger={selection.trigger} onClose={close}
      navigation={rows.length > 1 ? {
        previousLabel, nextLabel, count: rows.length, index,
        onChange: index => select({ ...selection, id: rows[index]![0] }),
      } : undefined}>
      <DetailOutlet attach={setOutlet} />
    </TimelineDetail>}
  </>
}

export function TimelineDetailRow({ detailTitle, children, ...row }: TimelineDetailRowProps) {
  const group = useContext(GroupContext)
  const id = useId()
  const [trigger, setTrigger] = useState<HTMLButtonElement | null>(null)
  const register = group?.register
  const title = detailTitle ?? row.title
  const attach = useCallback((button: HTMLButtonElement | null) => register?.(id, button, title), [register, id, title])
  const close = group?.close ?? (() => setTrigger(null))
  const body = () => typeof children === 'function' ? children(close) : children
  return <>
    <TimelineRow {...row} detail={{ label: title, triggerRef: attach, onOpen: group ? button => group.open(id, button) : setTrigger }} />
    {group?.selected === id && group.outlet && createPortal(
      <OverlayLayerContext.Provider value={group.outlet.layer}>
        <FloatingPortalContainerContext.Provider value={null}>
          <GroupContext.Provider value={null}><UiScope>{body()}</UiScope></GroupContext.Provider>
        </FloatingPortalContainerContext.Provider>
      </OverlayLayerContext.Provider>, group.outlet.element,
    )}
    {trigger && <TimelineDetail trigger={trigger} onClose={close} title={title}>{body()}</TimelineDetail>}
  </>
}
