import { useEffect, useRef, useState } from 'react'
import { Button, IconButton, TabSwitcherDialog, type TabStripItem, type TabSwitcherGroup } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useHelmxExternalStore, useStoreActions } from '../lib/store-context.js'
import { resolveOmniboxItemDismissAction } from '../omnibox/item-helpers.js'
import { isAltShiftActivityKey } from './shortcuts-model.js'
import { activateTaskTab, locateActivity, openActivityConversation } from './task-locations.js'
import { useActivityItems } from './use-activity-items.js'
import { useGlobalActivity } from './use-global-activity.js'
import { useTaskSections } from './use-task-sections.js'
import { useTaskTabControls } from './use-task-tab-controls.js'

const scopes = ['activity', 'open'] as const
type Scope = typeof scopes[number]
interface TaskViewProps {
  initialScope?: Scope
  onClose: () => void
  portalContainer?: HTMLElement | null
  inline?: boolean
}

export function TaskView({ initialScope = 'activity', onClose, inline, portalContainer }: TaskViewProps) {
  const { t } = useWebLocale()
  const store = useHelmxExternalStore()
  const actions = useStoreActions()
  const [scope, setScope] = useState(initialScope)
  const open = scope === 'open'
  const navigating = useRef(false)
  const activity = useGlobalActivity()
  const { activityItems, dismissItemIndicatorFromOmnibox, markAllDoneActivityReadFromOmnibox } = useActivityItems(activity, actions.pushNotice)
  const controls = useTaskTabControls(onClose)
  const sections = useTaskSections(scope, activityItems, controls.groups, activity.groups)
  const entries = new Map(sections.items.map(item => [item.key, item]))

  useEffect(() => {
    const closeOnShortcut = (event: KeyboardEvent) => {
      if (event.defaultPrevented || !isAltShiftActivityKey(event)) return
      event.preventDefault()
      onClose()
    }
    document.addEventListener('keydown', closeOnShortcut)
    return () => document.removeEventListener('keydown', closeOnShortcut)
  }, [onClose])

  const activate = (key: string) => {
    const item = entries.get(key)
    if (!item || !store) return
    navigating.current = true
    onClose()
    if (item.activityItem) {
      if (!openActivityConversation(store, item.activityItem)) locateActivity(store, item.activityItem.intent)
    }
    else if (item.rightTabKey) activateTaskTab(store, item.rightTabKey, 'split')
    else activateTaskTab(store, key, 'primary')
  }
  const closeRight = (keys: readonly string[]) => {
    const tabs = keys.map(key => entries.get(key))
    if (tabs.some(tab => tab?.dirty)) onClose()
    actions.closeRightTabs(tabs.flatMap(tab => tab?.rightTabKey ?? []))
  }
  const groups = sections.groups.map((group): TabSwitcherGroup => {
    if (group.id === 'right') return { ...group, onCloseGroup: () => closeRight(group.itemKeys) }
    if (group.id !== 'unread_done' || !group.itemKeys.some(key => resolveOmniboxItemDismissAction(entries.get(key)?.activityItem))) return group
    return { ...group, actions: <Button size="xs" variant="ghost" className="task-read-all" onClick={() => void markAllDoneActivityReadFromOmnibox()}>
      {t('shell.activity.markAllDoneRead')}
    </Button> }
  })
  const subtitle = (item: TabStripItem, grouped: boolean) =>
    open && !entries.get(item.key)?.rightTabKey ? controls.subtitle(item, grouped) : item.subtitle
  return <TabSwitcherDialog open inline={inline} portalContainer={portalContainer} className="mobile-workspace-tab-switcher task-view"
    title={t('shell.tasks.title')} hideTitle activeMode={scope} virtualize={!open}
    modes={scopes.map((id) => ({
      id, label: <span data-task-scope={id}>{t(id === 'activity' ? 'shell.tasks.activity' : 'shell.tasks.open')}</span>,
      ...(id === 'activity' && activity.highestTone ? { statusTone: activity.highestTone, statusLabel: activity.summaryText } : {}),
    }))}
    onModeChange={(next) => { if (next === 'open' || next === 'activity') setScope(next) }}
    onOpenChange={(next) => { if (!next && !navigating.current) onClose() }}
    onCloseAutoFocus={(event) => { if (navigating.current) event.preventDefault() }}
    items={sections.items} activeKey={open ? controls.strip.activeKey : ''} groups={groups} groupThreshold={open ? 4 : 1} showSingleGroup={!open}
    onActivate={activate}
    getItemSubtitle={(item) => subtitle(item, false)} getGroupedItemSubtitle={(item) => subtitle(item, true)}
    onClose={open ? key => entries.get(key)?.rightTabKey ? closeRight([key]) : controls.closeTab(key) : undefined}
    onPin={open ? key => {
      const rightKey = entries.get(key)?.rightTabKey
      if (rightKey) actions.pinRightTab(rightKey)
      else actions.pinWorkspaceTab(key)
    } : undefined}
    menuItems={open ? controls.menuItems : undefined}
    renderItemAction={(key) => {
      const item = entries.get(key)?.activityItem
      const action = resolveOmniboxItemDismissAction(item)
      return item && action && <IconButton icon={action.kind === 'clear-conv-error' ? 'x' : 'check'} size="sm" className="helmx-tab-switcher-action-btn task-read"
        label={t(action.labelKey)} onClick={() => void dismissItemIndicatorFromOmnibox(item)} />
    }}
    emptyText={t(open ? 'shell.tabs.emptyTabs' : 'shell.activity.emptyTitle')}
    labels={{
      close: t('common.close'), moreActions: t('shell.tabs.tabActions'), closeTab: t('common.close'),
      closeGroup: t('shell.tabs.closeGroup'), pin: t('shell.tabs.pin'),
      searchPlaceholder: t(open ? 'shell.tabs.searchPlaceholder' : 'shell.activity.searchPlaceholder'),
      noResultsText: t('shell.tasks.noResults'),
    }} />
}
