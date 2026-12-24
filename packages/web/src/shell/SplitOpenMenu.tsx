import { useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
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
import { activeRightStageFrame, rightStageFrameKey } from '../lib/right-stage-model.js'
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
  useWorkspaceTabs,
} from '../lib/store-context.js'
import { isSameResolvedTarget, type ResolvedTarget } from '../lib/types.js'
import { PaneTargetMenuItems } from './PanePicker.js'
import { isPaneGroupTab, isPaneTarget, paneLabel, PaneActionsContext, scopedRightPaneTarget, splitPaneTargets, workspacePaneTarget } from './pane-actions.js'
import { buildCanonicalScreenSidebarEntries, partitionSidebarViewEntries } from './rail-views-preference.js'

export interface SplitOpenMenuProps {
  visible?: boolean
  workbenchScopeConvId?: number
  availableWorkbenchTabs?: ReadonlyArray<WorkbenchTab>
  openWorkbenchTabIds?: ReadonlySet<string>
  onOpenWorkbenchTab?: (tab: string) => void
  triggerIcon?: string
  triggerLabel: string
  triggerTooltip?: string
  triggerClassName?: string
  badgeTone?: 'warn' | 'accent'
  testId?: string
}

export function SplitOpenMenu({
  visible = true,
  workbenchScopeConvId,
  availableWorkbenchTabs: providedTabs,
  openWorkbenchTabIds: providedOpenIds,
  onOpenWorkbenchTab,
  triggerIcon = 'layers',
  triggerLabel,
  triggerTooltip,
  triggerClassName,
  badgeTone,
  testId,
}: SplitOpenMenuProps): ReactNode {
  const { locale, t } = useWebLocale()
  const { primaryTarget, rightOpen } = useLocationTargets()
  const workspace = useWorkspaceTabs()
  const paneActions = useContext(PaneActionsContext)
  const groupActive = isPaneGroupTab(workspace.strip.activeKey)
  const rightStage = useRightStage()
  const conversations = useConversations()
  const plugins = usePlugins()
  const groupedUi = useGroupedUi()
  const uiPreferences = useUiPreferences()
  const { openTarget, activateRightTab, openRightWorkbench, setActiveModal } = useStoreActions()
  const [open, setOpen] = useState(false)

  const convId = workbenchScopeConvId ?? (primaryTarget.kind === 'conversation' ? primaryTarget.conversationId : undefined)
  const scopedSummary = useConversationSummary(providedTabs === undefined ? convId : undefined)
  const scopedDetail = useConversationDetail(providedTabs === undefined ? convId : undefined)
  const computedTabs = useWorkbenchTabs(
    providedTabs === undefined ? convId : undefined,
    providedTabs === undefined ? (scopedSummary ?? scopedDetail) : undefined,
  )
  const workbenchTabs = providedTabs ?? computedTabs

  const openWbIds = useMemo(() => {
    if (providedOpenIds !== undefined) return providedOpenIds
    const ids = new Set<string>()
    if (convId !== undefined) {
      for (const f of rightStage.tabs) {
        if (f.kind === 'workbench' && (f.conversationId ?? convId) === convId) ids.add(f.tab)
      }
    }
    return ids
  }, [providedOpenIds, convId, rightStage.tabs])

  const openRightKeys = useMemo(() => new Set(rightStage.tabs.map(rightStageFrameKey)), [rightStage.tabs])

  const viewItems = useMemo(() => {
    const { pinned, unpinned } = partitionSidebarViewEntries(
      buildCanonicalScreenSidebarEntries({
        sidebarItems: groupedUi.sidebarItems,
        screens: groupedUi.screens,
        conversations,
        locale,
        plugins,
      }),
      uiPreferences.sidebarViews,
    )
    return [...pinned, ...unpinned].filter((e) => !isSameResolvedTarget(e.target, primaryTarget))
  }, [groupedUi.sidebarItems, groupedUi.screens, conversations, locale, plugins, uiPreferences.sidebarViews, primaryTarget])

  const showOverview = primaryTarget.kind !== 'overview'
  const showWb = convId !== undefined && workbenchTabs.length > 0
  const showViews = viewItems.length > 0 || showOverview

  useEffect(() => {
    if (!visible || groupActive) setOpen(false)
  }, [visible, groupActive])

  useEffect(() => {
    if (!open || typeof window === 'undefined') return
    const close = () => setOpen(false)
    window.addEventListener('popstate', close)
    window.addEventListener('hashchange', close)
    return () => {
      window.removeEventListener('popstate', close)
      window.removeEventListener('hashchange', close)
    }
  }, [open])

  const handleOpenWb = (tab: string) =>
    onOpenWorkbenchTab ? onOpenWorkbenchTab(tab) : openRightWorkbench({ tab, ...(convId !== undefined ? { conversationId: convId } : {}) })

  const handleOpenTarget = (target: ResolvedTarget) => {
    if (target.kind === 'group') return
    const key = rightStageFrameKey(target)
    if (openRightKeys.has(key)) activateRightTab(key)
    else openTarget(target, { split: true })
  }

  if (groupActive) return null
  const activeRight = rightOpen ? activeRightStageFrame(rightStage) : undefined
  const target = activeRight ? scopedRightPaneTarget(activeRight, convId) : workspacePaneTarget(workspace, workspace.strip.activeKey)
  const convertTargets = paneActions && rightOpen ? splitPaneTargets(workspace, rightStage, groupedUi.screens, convId) : []
  const closeMenu = () => setOpen(false)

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
          {showWb && (
            <>
              <DropdownMenuLabel>{t('common.workbench')}</DropdownMenuLabel>
              {workbenchTabs.map((p) => (
                <DropdownMenuItem
                  key={`wb:${p.id}`}
                  icon={resolveRightWorkbenchPanelIcon(p.id, groupedUi)}
                  checked={openWbIds.has(p.id)}
                  trailing={p.count > 0 ? <Badge tone={p.tone}>{p.count}</Badge> : undefined}
                  onSelect={() => handleOpenWb(p.id)}
                >
                  {p.label}
                </DropdownMenuItem>
              ))}
            </>
          )}
          {showWb && showViews && <DropdownMenuSeparator />}
          {showViews && (
            <>
              <DropdownMenuLabel>{t('common.views')}</DropdownMenuLabel>
              {viewItems.map((e) => (
                <DropdownMenuItem
                  key={`view:${e.screenKey}`}
                  icon={e.icon}
                  checked={openRightKeys.has(rightStageFrameKey(e.target))}
                  onSelect={() => handleOpenTarget(e.target)}
                >
                  {e.label}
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
          {paneActions && (
            <>
              {target && isPaneTarget(target) ? (
                <PaneTargetMenuItems actions={paneActions} target={target} onAction={(run) => { closeMenu(); run() }} />
              ) : (
                <DropdownMenuItem icon="layout-grid" onSelect={() => { closeMenu(); paneActions.pick([]) }}>
                  {paneLabel(locale, 'choose')}
                </DropdownMenuItem>
              )}
              {convertTargets.length >= 2 && (
                <DropdownMenuItem icon="columns" onSelect={() => { closeMenu(); paneActions.create(convertTargets) }}>
                  {paneLabel(locale, 'convert')}
                </DropdownMenuItem>
              )}
              <DropdownMenuSeparator />
            </>
          )}
          <DropdownMenuItem icon="search" onSelect={() => setActiveModal({ kind: 'command-palette', splitMode: true })}>
            {t('shell.split.searchAny')}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenuPortal>
    </DropdownMenu>
  )
}
