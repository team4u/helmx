/**
 * Desktop Global Activity Overview trigger pill + Radix `<Popover>`, mounted
 * leftmost inside `<WorkspaceTabBar>` `.workspace-tab-split-controls`.
 *
 * - Calm state (`M === 0`): `28×28` ghost icon button (zero badge/pill clutter);
 * - Active state (`M > 0`): compact `28px` pill showing `<StatusLight>` +
 *   label (hidden `<= 1024px`) + `tabular-nums` count (`99+` cap);
 * - Listens to `helmx:shortcut` (`action: 'toggle-activity'`) and auto-dismisses
 *   on `hashchange`, `popstate`, or item selection.
 */
import { useCallback, useEffect, useState, type ReactNode } from 'react'
import {
  Button,
  HelmxIcon,
  Popover,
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
import type { HelmxShortcutDetail } from './shortcuts-model.js'
import { useGlobalActivity } from './use-global-activity.js'

export interface GlobalActivityPopoverProps {
  /** Force inline popover rendering without portal (primarily for DOM unit tests). */
  inline?: boolean
}

export function GlobalActivityPopover({ inline = false }: GlobalActivityPopoverProps): ReactNode {
  const { t } = useWebLocale()
  const { primaryTarget } = useLocationTargets()
  const { openTarget } = useStoreActions()
  const { summary, openActivityItem } = useGlobalActivity()
  const [open, setOpen] = useState(false)

  useEffect(() => {
    if (typeof window === 'undefined') return
    const onShortcut = (event: Event): void => {
      const detail = (event as CustomEvent<HelmxShortcutDetail>).detail
      if (detail?.action !== 'toggle-activity') return
      setOpen((prev) => !prev)
    }
    window.addEventListener('helmx:shortcut', onShortcut)
    return () => window.removeEventListener('helmx:shortcut', onShortcut)
  }, [])

  useEffect(() => {
    if (!open || typeof window === 'undefined') return
    const dismiss = (): void => setOpen(false)
    window.addEventListener('hashchange', dismiss)
    window.addEventListener('popstate', dismiss)
    return () => {
      window.removeEventListener('hashchange', dismiss)
      window.removeEventListener('popstate', dismiss)
    }
  }, [open])

  const handleSelectItem = useCallback(
    (item: GlobalActivityItem, options?: { split?: boolean }) => {
      setOpen(false)
      openActivityItem(item, options)
    },
    [openActivityItem],
  )

  const handleOpenOverview = useCallback(() => {
    setOpen(false)
    openTarget({ kind: 'overview' }, { history: 'push' })
  }, [openTarget])

  const totalCount = summary.counts.total
  const hasActivity = totalCount > 0 && summary.highestTone !== null
  const triggerAriaLabel = hasActivity
    ? t('shell.activity.triggerWithSummary', { summary: summary.summaryText })
    : t('shell.activity.triggerQuiet')
  const countText = totalCount > 99 ? '99+' : String(totalCount)

  const triggerButton = (
    <button
      type="button"
      className={`workspace-activity-trigger${hasActivity ? ' is-active' : ' is-quiet'}${open ? ' is-open' : ''}`}
      aria-label={triggerAriaLabel}
      aria-expanded={open}
      aria-haspopup="dialog"
      data-testid="workspace-activity-trigger"
      data-activity-count={String(totalCount)}
      data-status-tone={hasActivity ? summary.highestTone! : undefined}
    >
      {hasActivity ? (
        <>
          <StatusLight tone={summary.highestTone!} size="sm" decorative />
          <span className="workspace-activity-label">{t('shell.activity.triggerLabel')}</span>
          <span className="workspace-activity-count tabular-nums">{countText}</span>
        </>
      ) : (
        <HelmxIcon name="activity" size={14} />
      )}
    </button>
  )

  return (
    <Popover open={open} onOpenChange={setOpen}>
      {open ? (
        <PopoverTrigger asChild>{triggerButton}</PopoverTrigger>
      ) : (
        <Tooltip content={triggerAriaLabel} side="bottom">
          <PopoverTrigger asChild>{triggerButton}</PopoverTrigger>
        </Tooltip>
      )}
      <PopoverContent
        portalled={!inline}
        align="end"
        sideOffset={6}
        collisionPadding={8}
        className="workspace-activity-popover"
        data-testid="global-activity-popover"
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
          autoFocusSearch
        />
      </PopoverContent>
    </Popover>
  )
}
