import { cloneElement, useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { HelmxIcon } from '../icons.js'
import { hasRenderable } from '../has-renderable.js'
import { joinClass } from '../join-class.js'
import { useIsomorphicLayoutEffect } from '../use-isomorphic-layout-effect.js'
import { StatusLight } from './StatusLight.js'
import {
  DOCK_TRAY_UNFREEZE_DELAY_MS,
  canHoverPointer,
  extractKeyedTrayChildren,
  reconcileFrozenTrayChildren,
  type FrozenTrayEntry,
} from './dock-tray-freeze.js'

const withPrefix = (base: string, prefix: string | undefined, suffix: string): string =>
  prefix ? `${base} ${prefix}${suffix}` : base

export interface DockTrayProps {
  warn?: boolean
  regionLabel: string
  expanded: boolean
  onToggle: () => void
  toggleLabel: string
  toggleTitle?: string
  status: string
  statusLabel: string
  badge?: ReactNode
  count?: ReactNode
  frontline?: ReactNode
  elapsed?: string
  barAction?: ReactNode
  classPrefix?: string
  unfreezeDelayMs?: number
  children?: ReactNode
}

export function DockTray({
  warn = false, regionLabel, expanded, onToggle, toggleLabel, toggleTitle, status, statusLabel,
  badge, count, frontline, elapsed, barAction, classPrefix, unfreezeDelayMs = DOCK_TRAY_UNFREEZE_DELAY_MS, children,
}: DockTrayProps): ReactNode {
  const listId = useId()
  const rootRef = useRef<HTMLDivElement | null>(null)
  const toggleRef = useRef<HTMLButtonElement | null>(null)
  const stateRef = useRef({
    hovered: false,
    focused: null as HTMLElement | null,
    frozen: false,
    snapshot: [] as FrozenTrayEntry[],
    incoming: [] as FrozenTrayEntry[],
    timer: null as ReturnType<typeof setTimeout> | null,
  })
  const [frozen, setFrozen] = useState(false)

  const clearTimer = useCallback(() => {
    if (stateRef.current.timer !== null) {
      clearTimeout(stateRef.current.timer)
      stateRef.current.timer = null
    }
  }, [])

  const engageFreeze = useCallback(() => {
    clearTimer()
    const st = stateRef.current
    if (!st.frozen) {
      st.frozen = true
      st.snapshot = expanded ? st.incoming : []
      setFrozen(true)
    }
  }, [clearTimer, expanded])

  const scheduleUnfreeze = useCallback(() => {
    const st = stateRef.current
    if (st.hovered || st.focused) return
    clearTimer()
    if (!st.frozen) return
    const reset = () => {
      if (st.hovered || st.focused) return
      st.frozen = false
      st.snapshot = []
      setFrozen(false)
    }
    if (unfreezeDelayMs <= 0) reset()
    else st.timer = setTimeout(() => { st.timer = null; reset() }, unfreezeDelayMs)
  }, [clearTimer, unfreezeDelayMs])

  useEffect(() => clearTimer, [clearTimer])

  const incoming = extractKeyedTrayChildren(children)
  const nextFrozen = frozen && expanded ? reconcileFrozenTrayChildren(stateRef.current.snapshot, incoming) : null

  useIsomorphicLayoutEffect(() => {
    const st = stateRef.current
    st.incoming = expanded ? incoming : []
    // Removing a focused row can move focus to the document without a blur event.
    const root = rootRef.current
    if (st.focused && root && !root.contains(st.focused)) {
      st.focused = null
      const doc = root.ownerDocument
      if (!doc.activeElement?.isConnected || doc.activeElement === doc.body) {
        toggleRef.current?.focus({ preventScroll: true })
      }
      scheduleUnfreeze()
    }
    if (nextFrozen !== null) st.snapshot = nextFrozen
    else if (!expanded) st.snapshot = []
  })

  const renderedChildren = nextFrozen
    ? nextFrozen.map((e) => (e.element.key !== null ? e.element : cloneElement(e.element, { key: e.key })))
    : children

  return (
    <div
      ref={rootRef}
      className={joinClass(withPrefix('dock-tray', classPrefix, ''), warn ? withPrefix('dock-tray-warn', classPrefix, '-warn') : undefined)}
      role="region"
      aria-label={regionLabel}
      data-frozen={frozen ? 'true' : undefined}
      onPointerEnter={(e) => { if (canHoverPointer(e.pointerType)) { stateRef.current.hovered = true; engageFreeze() } }}
      onPointerLeave={() => { if (stateRef.current.hovered) { stateRef.current.hovered = false; scheduleUnfreeze() } }}
      onFocusCapture={(e) => { stateRef.current.focused = e.target; engageFreeze() }}
      onBlurCapture={(e) => {
        if (rootRef.current !== null && e.relatedTarget instanceof Node && rootRef.current.contains(e.relatedTarget)) return
        stateRef.current.focused = null
        scheduleUnfreeze()
      }}
    >
      <div className={withPrefix('dock-tray-bar', classPrefix, '-bar')}>
        <button
          ref={toggleRef}
          type="button"
          className={withPrefix('dock-tray-bar-toggle', classPrefix, '-bar-toggle')}
          aria-expanded={expanded}
          aria-controls={listId}
          aria-label={toggleLabel}
          title={toggleTitle}
          onClick={onToggle}
        >
          {badge}
          {hasRenderable(count) ? (
            <span className={withPrefix('dock-tray-count', classPrefix, '-count')} title={typeof count === 'string' ? count : undefined}>{count}</span>
          ) : null}
          {expanded ? null : frontline}
          <span className={withPrefix('dock-tray-spacer', classPrefix, '-spacer')} />
          {elapsed !== undefined ? <span className={`${withPrefix('dock-tray-elapsed', classPrefix, '-elapsed')} tabular-nums`}>{elapsed}</span> : null}
          <StatusLight status={status} label={statusLabel} />
          <HelmxIcon name={expanded ? 'chevron-down' : 'chevron-up'} size={11} className={withPrefix('dock-tray-chevron', classPrefix, '-chevron')} />
        </button>
        {barAction}
      </div>
      {expanded ? (
        <div id={listId} className={withPrefix('dock-tray-list', classPrefix, '-list')}>
          {renderedChildren}
        </div>
      ) : null}
    </div>
  )
}

export interface DockTrayRowProps {
  status: string
  statusLabel: string
  title: string
  idText?: string
  badge?: ReactNode
  elapsed?: ReactNode
  live?: ReactNode
  onOpen?: () => void
  openAriaLabel?: string
  actions?: ReactNode
  classPrefix?: string
}

export function DockTrayRow({ status, statusLabel, title, idText, badge, elapsed, live, onOpen, openAriaLabel, actions, classPrefix }: DockTrayRowProps): ReactNode {
  const mainClass = joinClass(
    withPrefix('dock-tray-row-main', classPrefix, '-row-main'),
    onOpen !== undefined ? withPrefix('dock-tray-row-clickable', classPrefix, '-row-clickable') : undefined,
  )
  const content = (
    <>
      <span className={withPrefix('dock-tray-row-title', classPrefix, '-row-title')} title={title}>{title}</span>
      {idText !== undefined ? <span className={`${withPrefix('dock-tray-row-id', classPrefix, '-row-id')} tabular-nums`}>{idText}</span> : null}
      {badge}
      {live}
      {hasRenderable(elapsed)
        ? typeof elapsed === 'string'
          ? <span className={`${withPrefix('dock-tray-elapsed', classPrefix, '-elapsed')} tabular-nums`}>{elapsed}</span>
          : elapsed
        : null}
      <StatusLight status={status} label={statusLabel} className={withPrefix('dock-tray-row-status', classPrefix, '-row-status')} />
    </>
  )
  return (
    <div className={withPrefix('dock-tray-row', classPrefix, '-row')}>
      {onOpen !== undefined ? (
        <button type="button" className={mainClass} aria-label={openAriaLabel} onClick={onOpen}>{content}</button>
      ) : (
        <div className={mainClass}>{content}</div>
      )}
      {hasRenderable(actions) ? <div className={withPrefix('dock-tray-row-actions', classPrefix, '-row-actions')}>{actions}</div> : null}
    </div>
  )
}
