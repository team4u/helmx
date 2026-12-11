/**
 * Shared right-stage quick-open menu (`SplitOpenMenu`):
 * - Used by both `<WorkspaceTabBar trailing>` (when the right stage is empty) and
 *   `<RightStageTabBar trailing>` (to add another tab while the right stage is open).
 * - Aggregates conversation workbench panels (when a conversation is in scope),
 *   all active plugin screens (pinned rail views first, then remaining views) plus
 *   Tasks overview, and a "Search & open in right panel" jump into split-mode Omnibox.
 * - Zero plugin-ID hardcoding.
 */
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import {
  Badge,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuPortal,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  IconButton,
  Tooltip,
} from '@helmx/ui'
import { resolveRightWorkbenchPanelIcon } from '../conversation/right-stage-view-model.js'
import { useWorkbenchTabs } from '../conversation/workbench-hooks.js'
import type { WorkbenchTab } from '../conversation/workbench-model.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { rightStageFrameKey } from '../lib/right-stage-model.js'
import {
  useConversationDetail,
  useConversations,
  useConversationSummary,
  useGroupedUi,
  useLocationTargets,
  usePlugins,
  useRightStage,
  useStoreActions,
  useUiPreferences,
} from '../lib/store-context.js'
import { isSameResolvedTarget, type ResolvedTarget } from '../lib/types.js'
import {
  buildCanonicalScreenSidebarEntries,
  partitionSidebarViewEntries,
} from './rail-views-preference.js'

export interface SplitOpenMenuProps {
  /** Dismisses portalled menu when the host bar is hidden/collapsed. Defaults to `true`. */
  visible?: boolean
  /** Active conversation ID for workbench panels (falls back to primary conversation when omitted). */
  workbenchScopeConvId?: number
  /** Pre-computed workbench tabs (avoids duplicating `useWorkbenchTabs` inside `RightStageTabBar`). */
  availableWorkbenchTabs?: ReadonlyArray<WorkbenchTab>
  /** Currently open workbench panel IDs in `rightStage` (for `checked` indicators). */
  openWorkbenchTabIds?: ReadonlySet<string>
  /** Handler when selecting a workbench panel (defaults to `actions.openRightWorkbench`). */
  onOpenWorkbenchTab?: (tab: string) => void
  /** Trigger icon name (`layers` inside RightStageTabBar, `panel-right` in WorkspaceTabBar). */
  triggerIcon?: string
  /** Accessible label for the trigger button. */
  triggerLabel: string
  /** Tooltip copy (defaults to `triggerLabel`). */
  triggerTooltip?: string
  /** Extra class name on the trigger `<IconButton>`. */
  triggerClassName?: string
  /** Optional status dot tone rendered on the trigger button (`accent` / `warn`). */
  badgeTone?: 'warn' | 'accent'
  /** Optional `data-testid` on the trigger button. */
  testId?: string
}

export function SplitOpenMenu({
  visible = true,
  workbenchScopeConvId,
  availableWorkbenchTabs: providedWorkbenchTabs,
  openWorkbenchTabIds: providedOpenWorkbenchTabIds,
  onOpenWorkbenchTab,
  triggerIcon = 'layers',
  triggerLabel,
  triggerTooltip,
  triggerClassName,
  badgeTone,
  testId,
}: SplitOpenMenuProps): ReactNode {
  const { locale, t } = useWebLocale()
  const { primaryTarget } = useLocationTargets()
  const rightStage = useRightStage()
  const conversations = useConversations()
  const plugins = usePlugins()
  const groupedUi = useGroupedUi()
  const uiPreferences = useUiPreferences()
  const { openTarget, activateRightTab, openRightWorkbench, setActiveModal } = useStoreActions()
  const [open, setOpen] = useState(false)

  const resolvedConvId =
    workbenchScopeConvId ?? (primaryTarget.kind === 'conversation' ? primaryTarget.conversationId : undefined)
  const scopedSummary = useConversationSummary(providedWorkbenchTabs === undefined ? resolvedConvId : undefined)
  const scopedDetail = useConversationDetail(providedWorkbenchTabs === undefined ? resolvedConvId : undefined)
  const computedWorkbenchTabs = useWorkbenchTabs(
    providedWorkbenchTabs === undefined ? resolvedConvId : undefined,
    providedWorkbenchTabs === undefined ? (scopedSummary ?? scopedDetail) : undefined,
  )
  const workbenchTabs = providedWorkbenchTabs ?? computedWorkbenchTabs

  const openWorkbenchIds = useMemo(() => {
    if (providedOpenWorkbenchTabIds !== undefined) return providedOpenWorkbenchTabIds
    const ids = new Set<string>()
    if (resolvedConvId === undefined) return ids
    for (const frame of rightStage.tabs) {
      if (frame.kind === 'workbench' && (frame.conversationId ?? resolvedConvId) === resolvedConvId) {
        ids.add(frame.tab)
      }
    }
    return ids
  }, [providedOpenWorkbenchTabIds, resolvedConvId, rightStage.tabs])

  const openRightKeys = useMemo(
    () => new Set(rightStage.tabs.map(rightStageFrameKey)),
    [rightStage.tabs],
  )

  const viewItems = useMemo(() => {
    const canonical = buildCanonicalScreenSidebarEntries({
      sidebarItems: groupedUi.sidebarItems,
      screens: groupedUi.screens,
      conversations,
      locale,
      plugins,
    })
    const { pinned, unpinned } = partitionSidebarViewEntries(canonical, uiPreferences.sidebarViews)
    return [...pinned, ...unpinned].filter((entry) => !isSameResolvedTarget(entry.target, primaryTarget))
  }, [groupedUi.sidebarItems, groupedUi.screens, conversations, locale, plugins, uiPreferences.sidebarViews, primaryTarget])

  const showOverview = primaryTarget.kind !== 'overview'
  const showWorkbenchSection = resolvedConvId !== undefined && workbenchTabs.length > 0
  const showViewsSection = viewItems.length > 0 || showOverview

  useEffect(() => {
    if (!visible) setOpen(false)
  }, [visible])

  useEffect(() => {
    if (!open || typeof window === 'undefined') return
    const close = (): void => setOpen(false)
    window.addEventListener('popstate', close)
    window.addEventListener('hashchange', close)
    return () => {
      window.removeEventListener('popstate', close)
      window.removeEventListener('hashchange', close)
    }
  }, [open])

  const handleOpenWorkbench = (tab: string): void => {
    if (onOpenWorkbenchTab !== undefined) {
      onOpenWorkbenchTab(tab)
    } else {
      openRightWorkbench({ tab, ...(resolvedConvId !== undefined ? { conversationId: resolvedConvId } : {}) })
    }
  }

  const handleOpenTarget = (target: ResolvedTarget): void => {
    const frameKey = rightStageFrameKey(target)
    if (openRightKeys.has(frameKey)) {
      activateRightTab(frameKey)
      return
    }
    openTarget(target, { split: true })
  }

  return (
    <DropdownMenu open={visible && open} onOpenChange={setOpen}>
      <Tooltip content={triggerTooltip ?? triggerLabel} side="bottom">
        <DropdownMenuTrigger asChild>
          <IconButton
            variant="ghost"
            size="sm"
            icon={triggerIcon}
            aria-label={triggerLabel}
            className={triggerClassName ?? 'right-stage-wb-picker-btn'}
            data-badge-tone={badgeTone}
            data-testid={testId}
          />
        </DropdownMenuTrigger>
      </Tooltip>
      <DropdownMenuPortal>
        <DropdownMenuContent className="pane-more-popover" align="end" sideOffset={4}>
          {showWorkbenchSection && (
            <>
              <DropdownMenuLabel>{t('conv.rightStage.workbenchLabel')}</DropdownMenuLabel>
              {workbenchTabs.map((panel) => (
                <DropdownMenuItem
                  key={`wb:${panel.id}`}
                  icon={resolveRightWorkbenchPanelIcon(panel.id, groupedUi)}
                  checked={openWorkbenchIds.has(panel.id)}
                  trailing={panel.count > 0 ? <Badge tone={panel.tone}>{panel.count}</Badge> : undefined}
                  onSelect={() => handleOpenWorkbench(panel.id)}
                >
                  {panel.label}
                </DropdownMenuItem>
              ))}
            </>
          )}
          {showWorkbenchSection && showViewsSection && <DropdownMenuSeparator />}
          {showViewsSection && (
            <>
              <DropdownMenuLabel>{t('shell.split.viewsSection')}</DropdownMenuLabel>
              {viewItems.map((entry) => (
                <DropdownMenuItem
                  key={`view:${entry.screenKey}`}
                  icon={entry.icon}
                  checked={openRightKeys.has(rightStageFrameKey(entry.target))}
                  onSelect={() => handleOpenTarget(entry.target)}
                >
                  {entry.label}
                </DropdownMenuItem>
              ))}
              {showOverview && (
                <DropdownMenuItem
                  key="view:overview"
                  icon="layout-grid"
                  checked={openRightKeys.has('overview')}
                  onSelect={() => handleOpenTarget({ kind: 'overview' })}
                >
                  {t('shell.split.overviewItem')}
                </DropdownMenuItem>
              )}
            </>
          )}
          <DropdownMenuSeparator />
          <DropdownMenuItem
            icon="search"
            onSelect={() => setActiveModal({ kind: 'command-palette', splitMode: true })}
          >
            {t('shell.split.searchAny')}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenuPortal>
    </DropdownMenu>
  )
}
