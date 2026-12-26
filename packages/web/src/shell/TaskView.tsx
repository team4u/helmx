import { useCallback, useContext, useDeferredValue, useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  Button, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger, EmptyState,
  HelmxIcon, IconButton, ModalDialog, SearchBox, SegmentedControl, StatusLight, resolveLocalizedText, useModalWindowRegistry, useNavigationDismiss, usePersistedState, TabSwitcherDialog, VirtualRows, type TabSwitcherGroup, type TabStripItem,
} from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useGroupedUi, useHelmxExternalStore, useRightTabMeta, useStoreActions, useWorkspaceTabs } from '../lib/store-context.js'
import { useMaxWidthMediaQuery } from '../lib/use-media-query.js'
import { SPLIT_NARROW_MAX_WIDTH } from '../lib/types.js'
import type { RightStageFrame } from '../lib/right-stage-model.js'
import { resolveOmniboxItemDismissAction } from '../omnibox/item-helpers.js'
import { isPaneTarget, type PaneActions, PaneActionsContext, paneLabel } from './pane-actions.js'
import { PanePicker, PaneTargetMenuItems } from './PanePicker.js'
import { isAltShiftActivityKey } from './shortcuts-model.js'
import { useGlobalActivity } from './use-global-activity.js'
import { useActivityItems } from './use-activity-items.js'
import { useGroupTabItems } from './use-group-tab-items.js'
import { useTaskSections, type TaskCardData } from './use-task-sections.js'
import { useTaskTabControls } from './use-task-tab-controls.js'
import { locateTask, taskObjectKey } from './task-locations.js'
import { resolveTaskPreview } from './task-preview-model.js'
import { TaskPreview } from './TaskPreview.js'
import './task-view.css'

const scopes = ['activity', 'open'] as const
type Scope = typeof scopes[number]
type PaneSelection = { initial: readonly RightStageFrame[]; groupId?: string }
type Layout = 'grid' | 'list'
interface TaskViewProps {
  initialScope?: Scope
  onClose: () => void
  portalContainer?: HTMLElement | null
  inline?: boolean
}

function VisiblePreview({ card }: { card: TaskCardData }) {
  const ref = useRef<HTMLDivElement>(null)
  const [visible, setVisible] = useState(typeof IntersectionObserver === 'undefined')
  useEffect(() => {
    // An empty summary has no box until data arrives. Observe its always-visible host.
    const node = ref.current?.parentElement
    if (!node || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver(([entry]) => setVisible(Boolean(entry?.isIntersecting)))
    observer.observe(node)
    return () => observer.disconnect()
  }, [])
  return <div className="task-summary" ref={ref}>
    {visible && (card.members ? <div className="task-members">{card.members.map((member, index) => (
      <span key={index}>{member.tone && <StatusLight decorative tone={member.tone} />}{member.title} {member.detail}</span>
    ))}</div> : card.target && <TaskPreview target={card.target} summary={card.detail} />)}
  </div>
}

function TaskCard({ card, active, grid, selecting, selected, onActivate, onSelect, close, read, afterClose, pick }: {
  card: TaskCardData
  active: boolean
  grid: boolean
  selecting: boolean
  selected: boolean
  onActivate: () => void
  onSelect: () => void
  close?: () => void
  read?: () => void
  pick: (initial: readonly RightStageFrame[]) => void
  afterClose: (run: () => void) => void
}) {
  const panes = useContext(PaneActionsContext)
  const { locale, t } = useWebLocale()
  const { screens } = useGroupedUi()
  const frame = card.target
  const preview = grid && (Boolean(card.members?.length) || frame?.kind === 'conversation' ||
    (frame && resolveTaskPreview(frame, screens) !== undefined))
  const screen = !preview && frame?.kind === 'screen'
    ? screens.find(({ pluginId, spec }) => pluginId === frame.pluginId && spec.id === frame.screenId)?.spec
    : undefined
  const description = screen?.description && resolveLocalizedText(screen.description, locale)
  const detail = card.detail || description || (frame?.kind === 'file' ? frame.path : undefined)
  const target = card.target && isPaneTarget(card.target) ? card.target : undefined
  const [menu, setMenu] = useState(false)
  const item = card.activityItem
  const dismiss = resolveOmniboxItemDismissAction(item)
  return <article className="task-card" data-active={active} data-selected={selected} data-tab-key={card.tabKey}
    data-task-key={card.key} onContextMenu={(event) => {
      if (panes && target && !selecting) { event.preventDefault(); setMenu(true) }
    }}>
    <button type="button" className="task-open" aria-label={[card.title, card.status, card.source].filter(Boolean).join(' · ')} aria-pressed={selecting ? selected : undefined}
      disabled={selecting && !target}
      onClick={(event) => {
        if (selecting || (target && panes && (event.ctrlKey || event.metaKey))) onSelect()
        else onActivate()
      }}>
      <span className="task-title">
        {card.icon && <HelmxIcon name={card.icon} size={15} />}<strong>{card.title}</strong>
        {card.tone && <StatusLight tone={card.tone} decorative />}{card.status && !(preview && frame?.kind === 'conversation') && <small>{card.status}</small>}
      </span>
      {!preview && detail && detail !== card.title && detail !== card.source && <span className="task-detail">{detail}</span>}
      {preview && <VisiblePreview card={card} />}
      {card.source && <span className="task-source">{card.source}</span>}
    </button>
    {selecting ? selected && <span className="task-selection"><HelmxIcon name="check" size={14} /></span> : (
      <div className="task-actions">
        {item && dismiss && <IconButton className="task-read" icon={dismiss.kind === 'clear-conv-error' ? 'x' : 'check'} size="sm" label={t(dismiss.labelKey)} onClick={read} />}
        {target && panes && <>
          {panes.canFloat && <IconButton className="task-float" icon="picture-in-picture-2" size="sm" label={paneLabel(locale, 'float')} onClick={() => afterClose(() => panes.float(target))} />}
          <DropdownMenu open={menu} onOpenChange={setMenu}>
            <DropdownMenuTrigger asChild><IconButton className="task-more" icon="more" size="sm" label={t('shell.tasks.more')} /></DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <PaneTargetMenuItems actions={{ ...panes, canFloat: false }} target={target} onPick={pick} onAction={afterClose} />
              <DropdownMenuItem icon="check-square" onSelect={() => onSelect()}>{t('shell.tasks.select')}</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </>}
        {close && <IconButton className="task-close" icon="x" size="sm" label={`${t('shell.tasks.close')} ${card.title}`} onClick={close} />}
      </div>
    )}
  </article>
}

export function TaskView({ initialScope = 'activity', ...props }: TaskViewProps) {
  const mobile = useMaxWidthMediaQuery(SPLIT_NARROW_MAX_WIDTH)
  const [scope, setScope] = useState(initialScope)
  const [picker, setPicker] = useState<PaneSelection>()
  const pick = useCallback((initial: readonly RightStageFrame[], groupId?: string) => setPicker({ initial, groupId }), [])
  useEffect(() => { if (mobile) setPicker(undefined) }, [mobile])
  const model = useTaskModel(scope, props.onClose, mobile ? undefined : pick)
  const view = { ...props, model, setScope }
  return mobile ? <MobileTaskSwitcher {...view} />
    : <DesktopTaskView {...view} picker={picker} pick={pick} cancelPick={() => setPicker(undefined)} />
}

type ViewProps = Omit<TaskViewProps, 'initialScope'> & {
  model: ReturnType<typeof useTaskModel>
  setScope: (value: Scope) => void
}

function useTaskModel(scope: Scope, onClose: () => void, pick: PaneActions['pick'] | undefined) {
  const store = useHelmxExternalStore()
  const actions = useStoreActions()
  const registry = useModalWindowRegistry()
  const { tabs, activeKey } = useWorkspaceTabs().strip
  const activity = useGlobalActivity()
  const { activityItems, dismissItemIndicatorFromOmnibox, markAllDoneActivityReadFromOmnibox } = useActivityItems(activity, actions.pushNotice)

  useEffect(() => {
    const closeOnShortcut = (event: KeyboardEvent) => {
      if (event.defaultPrevented || !isAltShiftActivityKey(event)) return
      event.preventDefault()
      onClose()
    }
    document.addEventListener('keydown', closeOnShortcut)
    return () => document.removeEventListener('keydown', closeOnShortcut)
  }, [onClose])
  const navigating = useRef(false)
  const afterClose = useCallback((run: () => void) => {
    navigating.current = true
    onClose()
    run()
  }, [onClose])
  const controls = useTaskTabControls({ onClose, afterClose, onPick: pick })
  const sections = useTaskSections(scope, activityItems, controls.groups, activity.groups)
  const items = useGroupTabItems(tabs)
  const tabsByKey = new Map(items.map((tab) => [tab.key, tab]))
  const activate = (card: TaskCardData) => afterClose(() => {
    if (store && card.target) locateTask(store, registry, card.target, card.tabKey)
    else if (card.tabKey) actions.activateWorkspaceTab(card.tabKey)
  })
  return {
    scope, actions, controls, sections, tabsByKey, activeKey, activity, navigating, afterClose, activate,
    dismissItemIndicatorFromOmnibox, markAllDoneActivityReadFromOmnibox,
  }
}

function MobileTaskSwitcher({ model, setScope, onClose, inline, portalContainer }: ViewProps) {
  const { t } = useWebLocale()
  const {
    scope, actions, controls, sections, tabsByKey, activeKey, activity, navigating, activate,
    dismissItemIndicatorFromOmnibox, markAllDoneActivityReadFromOmnibox,
  } = model
  const open = scope === 'open'
  const rightMeta = useRightTabMeta()
  const closeRight = (keys: string[]) => {
    if (keys.some((key) => rightMeta.get(key)?.dirty)) onClose()
    actions.closeRightTabs(keys)
  }
  const entries = new Map<string, TaskCardData>()
  const closeTab = (key: string) => {
    const card = entries.get(key)
    if (card?.rightTabKey) closeRight([card.rightTabKey])
    else if (card?.tabKey) controls.closeTab(card.tabKey)
  }
  const groups: TabSwitcherGroup[] = []
  for (const section of sections) {
    const keys = section.cards.map((card) => {
      entries.set(card.key, card)
      return card.key
    })
    const markAll = section.key === 'unread_done' && section.cards.some(({ activityItem }) => resolveOmniboxItemDismissAction(activityItem))
    groups.push({
      ...section.group, id: section.key, label: section.label, itemKeys: keys,
      ...(section.key === 'right' && {
        onCloseGroup: () => closeRight(section.cards.flatMap((card) => card.rightTabKey ?? [])),
      }),
      ...(markAll && { actions: <Button size="xs" variant="ghost" className="task-read-all" onClick={() => void markAllDoneActivityReadFromOmnibox()}>
        {t('shell.activity.markAllDoneRead')}
      </Button> }),
    })
  }
  const items = [...entries.values()].map((card): TabStripItem => {
    const tab = open && card.tabKey ? tabsByKey.get(card.tabKey) : undefined
    if (tab) return tab
    const detail = card.detail && card.detail !== card.title ? card.detail : card.source
    const subtitle = [card.status, detail !== card.status && detail].filter(Boolean).join(' · ')
    return {
      key: card.key, label: card.title, fixed: !card.rightTabKey, subtitle, title: card.search,
      ...(card.icon && { icon: card.icon }), ...(card.tone && { statusTone: card.tone, statusLabel: card.status }),
    }
  })
  const subtitle = (item: TabStripItem, grouped: boolean) =>
    open && tabsByKey.has(item.key) ? controls.subtitle(item, grouped) : item.subtitle
  return <TabSwitcherDialog open inline={inline} portalContainer={portalContainer} className="mobile-workspace-tab-switcher task-view"
    title={t('shell.tasks.title')} hideTitle activeMode={scope} virtualize={!open}
    modes={scopes.map((id) => ({
      id, label: <span data-task-scope={id}>{t(id === 'activity' ? 'shell.tasks.activity' : 'shell.tasks.open')}</span>,
      ...(id === 'activity' && activity.highestTone ? { statusTone: activity.highestTone, statusLabel: activity.summaryText } : {}),
    }))}
    onModeChange={(next) => { if (next === 'open' || next === 'activity') setScope(next) }}
    onOpenChange={(next) => { if (!next && !navigating.current) onClose() }}
    onCloseAutoFocus={(event) => { if (navigating.current) event.preventDefault() }}
    items={items} activeKey={open ? activeKey : ''} groups={groups} groupThreshold={open ? 4 : 1} showSingleGroup={!open}
    onActivate={(key) => { const card = entries.get(key); if (card) activate(card) }}
    getItemSubtitle={(item) => subtitle(item, false)} getGroupedItemSubtitle={(item) => subtitle(item, true)}
    {...(open ? { onClose: closeTab, onPin: actions.pinWorkspaceTab, menuItems: controls.menuItems } : {})}
    renderItemAction={(key) => {
      const item = entries.get(key)?.activityItem
      const action = resolveOmniboxItemDismissAction(item)
      return item && action && <IconButton icon={action.kind === 'clear-conv-error' ? 'x' : 'check'} size="sm" className="task-read"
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

function DesktopTaskView({ model, setScope, onClose, inline, portalContainer, picker, pick, cancelPick }: ViewProps & {
  picker: PaneSelection | undefined
  pick: PaneActions['pick']
  cancelPick: () => void
}) {
  const { t, locale } = useWebLocale()
  const { screens } = useGroupedUi()
  const panes = useContext(PaneActionsContext)
  const {
    scope, controls, sections, tabsByKey, activeKey, navigating, afterClose, activate,
    dismissItemIndicatorFromOmnibox, markAllDoneActivityReadFromOmnibox,
  } = model
  const [layout, setLayout] = usePersistedState<Layout>('task-view-desktop', 'grid', {
    tier: 'local', parse: (value) => value === 'grid' || value === 'list' ? value : undefined,
  })
  const [queries, setQueries] = useState({ activity: '', open: '' })
  const query = queries[scope]
  const setQuery = (value: string) => setQueries((prev) => ({ ...prev, [scope]: value }))
  const search = useDeferredValue(query.trim().toLowerCase())
  const [selection, setSelection] = useState<readonly string[] | null>(null)
  useNavigationDismiss(true, () => {
    if (picker) cancelPick()
    else if (selection) setSelection(null)
    else onClose()
  })
  const [itemsEl, setItemsEl] = useState<HTMLDivElement | null>(null)
  const positions = useRef({ activity: 0, open: 0 })
  useLayoutEffect(() => {
    if (itemsEl) itemsEl.scrollTop = positions.current[scope]
  }, [scope, itemsEl])
  const switchScope = (next: Scope) => {
    if (next === scope || selection || picker) return
    positions.current[scope] = itemsEl?.scrollTop ?? 0
    setScope(next)
  }
  const visible = !search ? sections : sections.map((section) => ({
    ...section,
    cards: section.cards.filter((card) => card.search.includes(search)),
  })).filter((section) => section.cards.length > 0)
  const virtual = scope === 'activity' && visible.reduce((n, section) => n + section.cards.length, 0) > 60
  const [columns, setColumns] = useState(1)
  useLayoutEffect(() => {
    if (!virtual || !itemsEl || layout !== 'grid') return
    const sync = () => setColumns(Number(getComputedStyle(itemsEl).getPropertyValue('--task-columns')) || 1)
    sync()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(sync)
    observer.observe(itemsEl)
    return () => observer.disconnect()
  }, [virtual, layout, itemsEl])
  const stride = layout === 'grid' ? columns : 1
  // Pin the destination for one commit. VirtualRows retains it once the button receives focus.
  const [focusKey, setFocusKey] = useState<string>()
  useLayoutEffect(() => {
    if (!focusKey || !itemsEl) return
    const card = [...itemsEl.querySelectorAll<HTMLElement>('[data-task-key]')].find((node) => node.dataset.taskKey === focusKey)
    card?.querySelector<HTMLButtonElement>('.task-open')?.focus()
    setFocusKey(undefined)
  }, [focusKey, itemsEl])
  const targets = new Map<string, RightStageFrame>()
  if (panes) {
    for (const { cards } of sections) for (const { target } of cards) {
      if (target && isPaneTarget(target)) targets.set(taskObjectKey(target, screens), target)
    }
  }
  const chosen = selection?.flatMap((key) => targets.get(key) ?? []) ?? []
  const first = chosen[0]
  const toggle = (key: string) => setSelection((old) => old?.includes(key) ? old.filter((k) => k !== key) : [...(old ?? []), key])
  const renderCard = (card: TaskCardData) => {
    const item = card.activityItem
    const tab = card.tabKey && scope === 'open' ? tabsByKey.get(card.tabKey) : undefined
    const key = card.target && taskObjectKey(card.target, screens)
    return <TaskCard pick={pick} key={card.key} card={card} active={card.tabKey === activeKey} grid={layout === 'grid'}
      selecting={selection !== null} selected={!!key && !!selection?.includes(key)} afterClose={afterClose}
      onSelect={() => { if (key && panes) toggle(key) }} onActivate={() => activate(card)}
      {...(tab && !tab.fixed ? { close: () => controls.closeTab(tab.key) } : {})}
      {...(item ? { read: () => void dismissItemIndicatorFromOmnibox(item) } : {})} />
  }
  const renderCards = (cards: TaskCardData[]) => {
    if (!virtual) return <div className="task-grid">{cards.map(renderCard)}</div>
    const focused = focusKey ? cards.findIndex((card) => card.key === focusKey) : -1
    return <VirtualRows count={Math.ceil(cards.length / stride)} threshold={0}
      gap={layout === 'grid' ? 8 : 2} estimateSize={() => layout === 'grid' ? 128 : 52}
      getKey={(i) => cards[i * stride]!.key} pinnedIndices={focused < 0 ? [] : [Math.floor(focused / stride)]}
      renderRow={(i) => <div className="task-grid">{cards.slice(i * stride, (i + 1) * stride).map(renderCard)}</div>} />
  }
  const header = <SegmentedControl<Scope> size="sm" value={scope} onValueChange={switchScope} disabled={!!selection}
    aria-label={t('shell.tasks.title')} items={scopes.map((value) => ({
      value, label: t(value === 'activity' ? 'shell.tasks.activity' : 'shell.tasks.open'),
    }))} />
  const layoutLabel = t(layout === 'grid' ? 'shell.tasks.list' : 'shell.tasks.grid')
  const layoutIcon = layout === 'grid' ? 'layout-list' : 'layout-grid'
  const toggleLayout = () => setLayout(layout === 'grid' ? 'list' : 'grid')
  const tabMenu = scope === 'open' && controls.menuItems
  const canSelect = targets.size > 0
  const menu = <>
    <IconButton icon={layoutIcon} size="sm" label={layoutLabel} onClick={toggleLayout} />
    {tabMenu && <DropdownMenu>
      <DropdownMenuTrigger asChild><IconButton icon="more" className="task-tabs-menu" size="sm" label={t('shell.tabs.tabActions')} /></DropdownMenuTrigger>
      <DropdownMenuContent align="end" inline={inline}>
        {tabMenu}
      </DropdownMenuContent>
    </DropdownMenu>}
  </>
  const toolbar = <div className="task-toolbar">
    <SearchBox value={query} onChange={setQuery} ariaLabel={t('shell.tasks.search')} placeholder={t('shell.tasks.search')} />
    {panes && selection && <>
      <Button size="sm" disabled={chosen.length < 2} onClick={() => afterClose(() => panes.create(chosen))}>{t('shell.tasks.create')} ({chosen.length})</Button>
      {first && panes.groups.length > 0 && <DropdownMenu>
        <DropdownMenuTrigger asChild><IconButton icon="plus" label={paneLabel(locale, 'addTo')} size="sm" /></DropdownMenuTrigger>
        <DropdownMenuContent align="end">{panes.groups.map((group) => <DropdownMenuItem key={group.id} onSelect={() => afterClose(() => panes.add(group.id, first, ...chosen.slice(1)))}>{group.title}</DropdownMenuItem>)}</DropdownMenuContent>
      </DropdownMenu>}
      <IconButton icon="x" label={t('shell.tasks.cancel')} size="sm" onClick={() => setSelection(null)} />
    </>}
    {canSelect && !selection && <IconButton icon="check-square" size="sm" label={t('shell.tasks.select')} onClick={() => setSelection([])} />}
  </div>
  return (
    <>
      <ModalDialog open onClose={onClose} inline={inline} portalContainer={portalContainer} size="lg" fullscreenOnMobile
        title={t('shell.tasks.title')} titleExtra={header} headerActions={menu} toolbar={toolbar} initialFocus="container"
        onEscapeKeyDown={(event) => {
          if (selection && !picker) { event.preventDefault(); setSelection(null) }
        }}
        onCloseAutoFocus={(event) => { if (navigating.current) event.preventDefault() }}
        overlayClassName="task-view-backdrop" className="task-view task-view-desktop" bodyClassName="task-view-body" flushBody>
        <div ref={setItemsEl} className="task-view-items" data-layout={layout} data-task-range={scope} onKeyDown={(event) => {
          if (!event.key.startsWith('Arrow') || !(event.target instanceof HTMLElement) || !event.target.matches('.task-open')) return
          const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('.task-open:enabled')]
          const width = virtual ? stride : buttons.findIndex((button) => button.offsetTop !== buttons[0]?.offsetTop)
          const step = layout === 'grid' && width > 0 ? width : 1
          const delta = { ArrowUp: -step, ArrowDown: step, ArrowRight: 1, ArrowLeft: -1 }[event.key]
          if (!delta) return
          event.preventDefault()
          if (!virtual) {
            buttons[buttons.indexOf(event.target as HTMLButtonElement) + delta]?.focus()
            return
          }
          const key = event.target.closest<HTMLElement>('[data-task-key]')?.dataset.taskKey
          const cards = visible.flatMap((section) => section.cards).filter(({ target }) => !selection || (target && isPaneTarget(target)))
          const next = cards[cards.findIndex((card) => card.key === key) + delta]
          if (!next) return
          const button = buttons.find((el) => el.closest<HTMLElement>('[data-task-key]')?.dataset.taskKey === next.key)
          if (button) button.focus()
          else setFocusKey(next.key)
        }}>
          {visible.length === 0 && <EmptyState compact title={t(query ? 'shell.tasks.noResults' : scope === 'activity' ? 'shell.activity.emptyTitle' : 'shell.tabs.emptyTabs')} />}
          {visible.map(({ key, label, cards, group }) => <section key={key}>
            {label && <div className="task-section-heading"><h3>{label}</h3><span>{cards.length}</span>
              {key === 'unread_done' && cards.some((card) => resolveOmniboxItemDismissAction(card.activityItem)) && (
                <Button size="sm" variant="ghost" className="task-read-all" onClick={() => void markAllDoneActivityReadFromOmnibox()}>
                  {t('shell.activity.markAllDoneRead')}
                </Button>
              )}
              {group?.onOpenDirectory && <Button size="sm" variant="ghost" onClick={group.onOpenDirectory}>{group.directoryLabel}</Button>}
              {group?.onCloseGroup && <IconButton icon="x" size="sm" label={`${t('shell.tabs.closeGroup')} ${label}`} onClick={group.onCloseGroup} />}
            </div>}
            {renderCards(cards)}
          </section>)}
        </div>
      </ModalDialog>
      {picker && panes && <PanePicker initial={picker.initial} single={false} onClose={cancelPick}
        onConfirm={(frames) => afterClose(() => {
          const [head, ...rest] = frames
          if (picker.groupId && head) panes.add(picker.groupId, head, ...rest)
          else panes.create(frames)
        })} />}
    </>
  )
}
