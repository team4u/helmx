import { useCallback, useMemo, type ReactNode } from 'react'
import { DropdownMenuItem, DropdownMenuSeparator, type TabStripItem, type TabSwitcherGroup } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import {
  useGroupedUi,
  usePrimaryTarget,
  usePlugins,
  useProfilesSlice,
  useStoreActions,
  useWorkspaceTabs,
} from '../lib/store-context.js'
import { useRetainedConversationSummaries } from '../lib/store/use-retained-conversation-summaries.js'
import { isSameResolvedTarget } from '../lib/types.js'
import { useWorkspaceTabClose, useWorkspaceTabHistory } from './use-group-tab-items.js'
import { collectOpenWorkspaceConversationIds } from './use-task-sections.js'
import {
  buildWorkspaceTabGroups,
  resolveWorkspaceTabGroupedSubtitle,
  resolveWorkspaceTabSubtitle,
  type WorkspaceTabsCatalog,
} from './workspace-tabs-model.js'

export function useTaskTabControls(onClose: () => void) {
  const primaryTarget = usePrimaryTarget()
  const workspaceTabs = useWorkspaceTabs()
  const conversationIds = useMemo(() => collectOpenWorkspaceConversationIds(workspaceTabs), [workspaceTabs])
  const { summaries: conversations } = useRetainedConversationSummaries(conversationIds, 'none', 'list')
  const plugins = usePlugins()
  const groupedUi = useGroupedUi()
  const { profiles } = useProfilesSlice()
  const actions = useStoreActions()
  const { locale, t } = useWebLocale()
  const { tabs, activeKey } = workspaceTabs.strip
  const { prepareClose, closeTab } = useWorkspaceTabClose(workspaceTabs.strip, onClose, 'tasks')

  const closable = useMemo(() => new Set(tabs.filter(tab => !tab.fixed).map(tab => tab.key)), [tabs])
  const otherKeys = useMemo(() => [...closable].filter((key) => key !== activeKey), [closable, activeKey])
  const handleCloseOthers = useCallback(() => {
    prepareClose(otherKeys)
    actions.closeOtherWorkspaceTabs(activeKey)
  }, [prepareClose, otherKeys, activeKey, actions])

  const canReopenClosed = useWorkspaceTabHistory(workspaceTabs).reopenableWorkspaceTab !== null

  const hasClosableOthers = otherKeys.length > 0
  const hasClosableAll = closable.size >= 2

  const subtitleCatalog = useMemo<WorkspaceTabsCatalog>(
    () => ({ conversations, plugins, pluginsLoaded: true, groupedUi, profiles, locale, t }),
    [conversations, plugins, groupedUi, profiles, locale, t],
  )

  const subtitle = useCallback((item: TabStripItem, grouped: boolean) => {
    const resolve = grouped ? resolveWorkspaceTabGroupedSubtitle : resolveWorkspaceTabSubtitle
    return item.subtitle ?? resolve(item.key, subtitleCatalog)
  }, [subtitleCatalog])

  const groups = useMemo<TabSwitcherGroup[]>(() => {
    return buildWorkspaceTabGroups(tabs, subtitleCatalog).map(({ id, label, icon, itemKeys, directoryTarget }) => ({
      id,
      label,
      icon,
      itemKeys,
      ...(directoryTarget && !isSameResolvedTarget(primaryTarget, directoryTarget)
        ? {
            directoryLabel: t('shell.tabs.directory'),
            onOpenDirectory: () => {
              actions.openTarget(directoryTarget, { history: 'push' })
              onClose()
            },
          }
        : {}),
      onCloseGroup: () => {
        prepareClose(itemKeys.filter((key) => closable.has(key)))
        actions.closeWorkspaceTabGroup(id)
      },
    }))
  }, [tabs, subtitleCatalog, primaryTarget, actions, prepareClose, closable, onClose, t])

  const menuItems = useMemo<ReactNode>(() => {
    const hasBatchClose = hasClosableOthers || hasClosableAll
    if (!canReopenClosed && !hasBatchClose) return undefined
    const closeAnd = (fn: () => void) => () => {
      onClose()
      fn()
    }
    return (
      <>
        {canReopenClosed && (
          <DropdownMenuItem icon="rotate-ccw" onSelect={closeAnd(actions.reopenLastClosedWorkspaceTab)}>
            {t('shell.tabs.reopenClosed')}
          </DropdownMenuItem>
        )}
        {hasBatchClose && canReopenClosed && <DropdownMenuSeparator />}
        {hasClosableOthers && <DropdownMenuItem onSelect={handleCloseOthers}>{t('shell.tabs.closeOthers')}</DropdownMenuItem>}
        {hasClosableAll && <DropdownMenuItem onSelect={closeAnd(actions.closeAllWorkspaceTabs)}>{t('shell.tabs.closeAll')}</DropdownMenuItem>}
      </>
    )
  }, [canReopenClosed, hasClosableOthers, hasClosableAll, actions, handleCloseOthers, onClose, t])

  return { strip: workspaceTabs.strip, groups, menuItems, closeTab, subtitle }
}
