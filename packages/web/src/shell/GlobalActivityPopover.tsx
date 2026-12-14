/**
 * Desktop Global Activity Overview trigger + Radix `<Popover>`, mounted
 * leftmost inside `<WorkspaceTabBar>` `.workspace-tab-split-controls`.
 *
 * - Always renders a fixed `28×28` ghost `activity` icon button (zero layout shift);
 *   when `M > 0`, highlights the icon and pins a top-right `<StatusLight>` dot;
 * - When `floatingAnchorOnly` is set (WorkspaceTabBar hidden in focus mode or
 *   maximized right stage), keeps a zero-size fixed top-right `<PopoverAnchor>` so
 *   `Alt+Shift+A` and the command palette still toggle the popover;
 * - Owns `onOpenAutoFocus` (focuses search input or first activity row instead of
 *   the header Overview button) and `onCloseAutoFocus` (restores prior focus on
 *   dismissal without stealing focus on navigation);
 * - Listens to `helmx:shortcut` (`action: 'toggle-activity'`) and auto-dismisses
 *   on `hashchange`, `popstate`, or item selection.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import {
  Button,
  HelmxIcon,
  Popover,
  PopoverAnchor,
  PopoverContent,
  PopoverHeader,
  PopoverTrigger,
  StatusLight,
  Tooltip,
} from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useLocationTargets, useStoreActions } from '../lib/store-context.js'
import type { GlobalActivityItem } from './activity-model.js'
import { GlobalActivityList } from './GlobalActivityList.js'
import { formatAltShiftShortcut, type HelmxShortcutDetail } from './shortcuts-model.js'
import { useGlobalActivity } from './use-global-activity.js'

export interface GlobalActivityPopoverProps {
  /** Force inline popover rendering without portal (primarily for DOM unit tests). */
  inline?: boolean
  /**
   * Mount only a zero-size fixed top-right anchor without the visible trigger button
   * so `Alt+Shift+A` and the command palette still work when `<WorkspaceTabBar>` is hidden.
   */
  floatingAnchorOnly?: boolean
}

function isCoarsePointer(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(pointer: coarse)').matches
    : false
}

export function GlobalActivityPopover({
  inline = false,
  floatingAnchorOnly = false,
}: GlobalActivityPopoverProps): ReactNode {
  const { t } = useWebLocale()
  const { primaryTarget } = useLocationTargets()
  const { openTarget } = useStoreActions()
  const { summary, openActivityItem } = useGlobalActivity()
  const [open, setOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const popoverContentRef = useRef<HTMLDivElement | null>(null)
  const priorFocusedRef = useRef<HTMLElement | null>(null)
  const closedByActionRef = useRef(false)

  useEffect(() => {
    if (typeof window === 'undefined') return
    const onShortcut = (event: Event): void => {
      const detail = (event as CustomEvent<HelmxShortcutDetail>).detail
      if (detail?.action !== 'toggle-activity') return
      event.preventDefault()
      setOpen((prev) => {
        if (!prev) {
          const active = document.activeElement
          priorFocusedRef.current =
            active instanceof HTMLElement &&
            active !== document.body &&
            active !== document.documentElement &&
            active !== triggerRef.current
              ? active
              : null
        }
        return !prev
      })
    }
    window.addEventListener('helmx:shortcut', onShortcut)
    return () => window.removeEventListener('helmx:shortcut', onShortcut)
  }, [])

  useEffect(() => {
    if (!open || typeof window === 'undefined') return
    const dismiss = (): void => {
      closedByActionRef.current = true
      setOpen(false)
    }
    window.addEventListener('hashchange', dismiss)
    window.addEventListener('popstate', dismiss)
    return () => {
      window.removeEventListener('hashchange', dismiss)
      window.removeEventListener('popstate', dismiss)
    }
  }, [open])

  const handleSelectItem = useCallback(
    (item: GlobalActivityItem, options?: { split?: boolean }) => {
      closedByActionRef.current = true
      setOpen(false)
      openActivityItem(item, options)
    },
    [openActivityItem],
  )

  const handleOpenOverview = useCallback(() => {
    closedByActionRef.current = true
    setOpen(false)
    openTarget({ kind: 'overview' }, { history: 'push' })
  }, [openTarget])

  const handleOpenAutoFocus = useCallback((event: Event): void => {
    event.preventDefault()
    const content = popoverContentRef.current
    if (content === null) return
    if (!isCoarsePointer()) {
      const searchInput = content.querySelector<HTMLInputElement>(
        '.activity-list-search input:not([disabled])',
      )
      if (searchInput !== null) {
        searchInput.focus({ preventScroll: true })
        return
      }
      const firstItem = content.querySelector<HTMLElement>('.activity-list-item:not([disabled])')
      if (firstItem !== null) {
        firstItem.focus({ preventScroll: true })
        return
      }
    }
    content.focus({ preventScroll: true })
  }, [])

  const handleCloseAutoFocus = useCallback(
    (event: Event): void => {
      if (closedByActionRef.current) {
        closedByActionRef.current = false
        priorFocusedRef.current = null
        event.preventDefault()
        return
      }
      const prior = priorFocusedRef.current
      priorFocusedRef.current = null
      if (
        prior !== null &&
        prior.isConnected &&
        !(prior as HTMLButtonElement).disabled &&
        prior.closest('[hidden], [inert], [aria-hidden="true"]') === null
      ) {
        event.preventDefault()
        prior.focus({ preventScroll: true })
        return
      }
      if (floatingAnchorOnly) {
        event.preventDefault()
      }
    },
    [floatingAnchorOnly],
  )

  const handleEscapeKeyDown = useCallback((event: KeyboardEvent): void => {
    const searchInput = popoverContentRef.current?.querySelector<HTMLInputElement>(
      '.activity-list-search input',
    )
    if (
      searchInput !== null &&
      searchInput !== undefined &&
      document.activeElement === searchInput &&
      searchInput.value !== ''
    ) {
      event.preventDefault()
    }
  }, [])

  const handleInteractOutside = useCallback((): void => {
    priorFocusedRef.current = null
  }, [])

  const totalCount = summary.counts.total
  const hasActivity = totalCount > 0 && summary.highestTone !== null
  const shortcutLabel = formatAltShiftShortcut('A')
  const triggerAriaLabel = hasActivity
    ? t('shell.activity.triggerWithSummary', { summary: summary.summaryText })
    : t('shell.activity.triggerQuiet')
  const triggerTooltip = hasActivity
    ? t('shell.activity.triggerWithSummaryShortcut', {
        summary: summary.summaryText,
        shortcut: shortcutLabel,
      })
    : t('shell.activity.triggerQuietWithShortcut', { shortcut: shortcutLabel })

  const triggerButton = (
    <button
      ref={triggerRef}
      type="button"
      className={`workspace-activity-trigger${hasActivity ? ' is-active' : ' is-quiet'}${open ? ' is-open' : ''}`}
      aria-label={triggerAriaLabel}
      aria-expanded={open}
      aria-haspopup="dialog"
      data-testid="workspace-activity-trigger"
      data-activity-count={String(totalCount)}
      data-status-tone={hasActivity ? summary.highestTone! : undefined}
    >
      <HelmxIcon name="activity" size={14} />
      {hasActivity && (
        <StatusLight
          tone={summary.highestTone!}
          size="sm"
          decorative
          className="workspace-activity-status"
        />
      )}
    </button>
  )

  return (
    <Popover open={open} onOpenChange={setOpen}>
      {floatingAnchorOnly ? (
        <PopoverAnchor asChild>
          <span className="workspace-activity-floating-anchor" aria-hidden="true" />
        </PopoverAnchor>
      ) : open ? (
        <PopoverTrigger asChild>{triggerButton}</PopoverTrigger>
      ) : (
        <Tooltip content={triggerTooltip} side="bottom">
          <PopoverTrigger asChild>{triggerButton}</PopoverTrigger>
        </Tooltip>
      )}
      <PopoverContent
        ref={popoverContentRef}
        portalled={!inline}
        align="end"
        sideOffset={6}
        collisionPadding={8}
        className="workspace-activity-popover"
        data-testid="global-activity-popover"
        onOpenAutoFocus={handleOpenAutoFocus}
        onCloseAutoFocus={handleCloseAutoFocus}
        onEscapeKeyDown={handleEscapeKeyDown}
        onInteractOutside={handleInteractOutside}
      >
        <PopoverHeader
          divider
          title={t('shell.activity.title')}
          subtitle={hasActivity ? summary.summaryText : undefined}
          trailing={
            primaryTarget.kind !== 'overview' ? (
              <Button
                variant="ghost"
                size="xs"
                className="workspace-activity-overview-btn"
                onClick={handleOpenOverview}
              >
                {t('shell.activity.openOverview')}
              </Button>
            ) : undefined
          }
        />
        <GlobalActivityList
          summary={summary}
          onSelectItem={handleSelectItem}
          allowSplit
        />
      </PopoverContent>
    </Popover>
  )
}
