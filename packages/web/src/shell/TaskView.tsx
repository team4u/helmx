import { useCallback, useContext, useDeferredValue, useEffect, useRef, useState } from 'react'
import {
  Button, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger, EmptyState,
  HelmxIcon, IconButton, MobileActionSheet, ModalDialog, SearchBox, SegmentedControl, StatusLight, useModalWindowRegistry, useNavigationDismiss, usePersistedState,
} from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useGroupedUi, useHelmxExternalStore, useStoreActions, useWorkspaceTabs } from '../lib/store-context.js'
import { useIsMobileViewport, useMaxWidthMediaQuery } from '../lib/use-media-query.js'
import type { RightStageFrame } from '../lib/right-stage-model.js'
import { resolveOmniboxItemDismissAction } from '../omnibox/item-helpers.js'
import { isPaneTarget, PaneActionsContext, paneLabel } from './pane-actions.js'
import { PaneTargetMenuItems } from './PanePicker.js'
import { isAltShiftActivityKey } from './shortcuts-model.js'
import { useGlobalActivity } from './use-global-activity.js'
import { useActivityItems } from './use-activity-items.js'
import { useTaskSections, type TaskCardData } from './use-task-sections.js'
import { useTaskTabControls } from './use-task-tab-controls.js'
import { locateTask, taskObjectKey } from './task-locations.js'
import { TaskPreview } from './TaskPreview.js'
import './task-view.css'

type Scope = 'activity' | 'open'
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
    const node = ref.current
    if (!node || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver(([entry]) => setVisible(Boolean(entry?.isIntersecting)))
    observer.observe(node)
    return () => observer.disconnect()
  }, [])
  return <div className="task-summary" ref={ref}>
    {visible && (card.members ? <div className="task-members">{card.members.map((member, index) => (
      <span key={index}>{member.tone && <StatusLight decorative tone={member.tone} />}{member.title} {member.detail}</span>
    ))}</div> : card.target && <TaskPreview target={card.target} summary={card.detail ?? card.source} />)}
  </div>
}

function TaskCard({ card, active, grid, mobile, selecting, selected, onActivate, onSelect, close, read, afterClose }: {
  card: TaskCardData
  active: boolean
  grid: boolean
  mobile: boolean
  selecting: boolean
  selected: boolean
  onActivate: () => void
  onSelect: () => void
  close?: () => void
  read?: () => void
  afterClose: (run: () => void) => void
}) {
  const panes = useContext(PaneActionsContext)
  const { locale, t } = useWebLocale()
  const target = card.target && isPaneTarget(card.target) ? card.target : undefined
  const [menu, setMenu] = useState(false)
  const press = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const pressed = useRef(false)
  const cancel = useCallback(() => clearTimeout(press.current), [])
  useEffect(() => cancel, [cancel])
  const item = card.activityItem
  const dismiss = resolveOmniboxItemDismissAction(item)
  return <article className="task-card" data-active={active} data-selected={selected} data-tab-key={card.tabKey}
    data-task-key={card.key} onContextMenu={(event) => {
      if (panes && target) { event.preventDefault(); if (!mobile && !selecting) setMenu(true) }
    }}>
    <button type="button" className="task-open" aria-label={[card.title, card.status, card.source].filter(Boolean).join(' · ')} aria-pressed={selecting ? selected : undefined}
      disabled={selecting && !target}
      onPointerDown={(event) => {
        pressed.current = false
        if (event.pointerType !== 'touch' || !target || !panes) return
        press.current = setTimeout(() => { pressed.current = true; onSelect() }, 480)
      }} onPointerUp={cancel} onPointerCancel={cancel} onPointerLeave={cancel} onTouchMove={cancel}
      onClick={(event) => {
        if (pressed.current) { pressed.current = false; return }
        if (selecting || (target && panes && (event.ctrlKey || event.metaKey))) onSelect()
        else onActivate()
      }}>
      <span className="task-title">
        {card.icon && <HelmxIcon name={card.icon} size={15} />}<strong>{card.title}</strong>
        {card.tone && <StatusLight tone={card.tone} decorative />}{card.status && <small>{card.status}</small>}
      </span>
      {card.detail && <span className="task-detail">{card.detail}</span>}
      {grid && <VisiblePreview card={card} />}
      {card.source && <span className="task-source">{card.source}</span>}
    </button>
    {selecting ? selected && <span className="task-selection"><HelmxIcon name="check" size={14} /></span> : (
      <div className="task-actions">
        {item && dismiss && <IconButton className="task-read" icon={dismiss.kind === 'clear-conv-error' ? 'x' : 'check'} size="sm" label={t(dismiss.labelKey)} onClick={read} />}
        {target && panes && <>
          {!mobile && panes.canFloat && <IconButton className="task-float" icon="external-link" size="sm" label={paneLabel(locale, 'float')} onClick={() => afterClose(() => panes.float(target))} />}
          {mobile ? <MobileActionSheet open={menu} onOpenChange={setMenu} title={card.title}
            trigger={<IconButton className="task-more" icon="more" size="sm" label={t('shell.tasks.more')} />}
            items={[
              { id: 'split', icon: 'layout-grid', label: paneLabel(locale, 'chooseTabs'), onSelect: () => afterClose(() => panes.pick([target])) },
              ...panes.groups.map((group) => ({
                id: `group:${group.id}`, icon: 'plus', label: `${paneLabel(locale, 'addTo')} ${group.title}`,
                onSelect: () => afterClose(() => panes.add(group.id, target)),
              })),
              { id: 'select', icon: 'check-square', label: t('shell.tasks.select'), onSelect: () => onSelect() },
            ]}
          /> : <DropdownMenu open={menu} onOpenChange={setMenu}>
            <DropdownMenuTrigger asChild><IconButton className="task-more" icon="more" size="sm" label={t('shell.tasks.more')} /></DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <PaneTargetMenuItems actions={{ ...panes, canFloat: false }} target={target} onAction={afterClose} />
              <DropdownMenuItem icon="check-square" onSelect={() => onSelect()}>{t('shell.tasks.select')}</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>}
        </>}
        {close && <IconButton className="task-close" icon="x" size="sm" label={`${t('shell.tasks.close')} ${card.title}`} onClick={close} />}
      </div>
    )}
  </article>
}

export function TaskView({ initialScope = 'activity', onClose, portalContainer, inline }: TaskViewProps) {
  const { t, locale } = useWebLocale()
  const store = useHelmxExternalStore()
  const actions = useStoreActions()
  const { screens } = useGroupedUi()
  const registry = useModalWindowRegistry()
  const panes = useContext(PaneActionsContext)
  const { tabs, activeKey } = useWorkspaceTabs().strip
  const activity = useGlobalActivity()
  const { activityItems, dismissItemIndicatorFromOmnibox, markAllDoneActivityReadFromOmnibox } = useActivityItems(activity, actions.pushNotice)
  useNavigationDismiss(true, onClose)
  const [scope, setScope] = useState(initialScope)
  useEffect(() => {
    const closeOnShortcut = (event: KeyboardEvent) => {
      if (event.defaultPrevented || !isAltShiftActivityKey(event)) return
      event.preventDefault()
      onClose()
    }
    document.addEventListener('keydown', closeOnShortcut)
    return () => document.removeEventListener('keydown', closeOnShortcut)
  }, [onClose])
  const mobile = useIsMobileViewport()
  const tiny = useMaxWidthMediaQuery(420)
  const [layout, setLayout] = usePersistedState<Layout>(mobile ? 'task-view-mobile' : 'task-view-desktop', tiny ? 'list' : 'grid', {
    tier: 'local', parse: (value) => value === 'grid' || value === 'list' ? value : undefined,
  })
  const [query, setQuery] = useState('')
  const search = useDeferredValue(query.trim().toLowerCase())
  const [selection, setSelection] = useState<readonly string[] | null>(null)
  const navigating = useRef(false)
  const afterClose = useCallback((run: () => void) => {
    navigating.current = true
    onClose()
    run()
  }, [onClose])
  const controls = useTaskTabControls({ onClose, afterClose })
  const sections = useTaskSections(scope, activityItems, controls.groups, activity.groups)
  const tabsByKey = new Map(tabs.map((tab) => [tab.key, tab]))
  const visible = !search ? sections : sections.map((section) => ({
    ...section,
    cards: section.cards.filter((card) => card.search.includes(search)),
  })).filter((section) => section.cards.length > 0)
  const targets = new Map<string, RightStageFrame>()
  for (const { cards } of sections) for (const { target } of cards) {
    if (target && isPaneTarget(target)) targets.set(taskObjectKey(target, screens), target)
  }
  const chosen = selection?.flatMap((key) => targets.get(key) ?? []) ?? []
  const first = chosen[0]
  const toggle = (key: string) => setSelection((old) => old?.includes(key) ? old.filter((k) => k !== key) : [...(old ?? []), key])
  const activate = (card: TaskCardData) => afterClose(() => {
    if (store && card.target) locateTask(store, registry, card.target, card.tabKey)
    else if (card.tabKey) actions.activateWorkspaceTab(card.tabKey)
  })
  const header = <SegmentedControl<Scope> size="sm" value={scope} onValueChange={(next) => { setScope(next); setQuery(''); setSelection(null) }}
    aria-label={t('shell.tasks.title')} items={(['activity', 'open'] as const).map((value) => ({
      value, label: <span data-task-scope={value}>{t(value === 'activity' ? 'shell.tasks.activity' : 'shell.tasks.open')}</span>,
    }))} />
  const menu = <>
    <IconButton icon={layout === 'grid' ? 'layout-list' : 'layout-grid'} size="sm" label={t(layout === 'grid' ? 'shell.tasks.list' : 'shell.tasks.grid')} onClick={() => setLayout(layout === 'grid' ? 'list' : 'grid')} />
    {scope === 'open' && controls.menuItems && <DropdownMenu>
      <DropdownMenuTrigger asChild><IconButton icon="more" className="task-tabs-menu" size="sm" label={t('shell.tabs.tabActions')} /></DropdownMenuTrigger>
      <DropdownMenuContent align="end" inline={inline}>{controls.menuItems}</DropdownMenuContent>
    </DropdownMenu>}
  </>
  const toolbar = <div className="task-toolbar">
    <SearchBox value={query} onChange={setQuery} ariaLabel={t('shell.tasks.search')} placeholder={t('shell.tasks.search')} />
    {panes && targets.size > 0 && (selection ? <>
      <Button size="sm" disabled={chosen.length < 2} onClick={() => afterClose(() => panes.create(chosen))}>{t('shell.tasks.create')} ({chosen.length})</Button>
      {first && panes.groups.length > 0 && <DropdownMenu>
        <DropdownMenuTrigger asChild><IconButton icon="plus" label={paneLabel(locale, 'addTo')} size="sm" /></DropdownMenuTrigger>
        <DropdownMenuContent align="end">{panes.groups.map((group) => <DropdownMenuItem key={group.id} onSelect={() => afterClose(() => panes.add(group.id, first, ...chosen.slice(1)))}>{group.title}</DropdownMenuItem>)}</DropdownMenuContent>
      </DropdownMenu>}
      <IconButton icon="x" label={t('shell.tasks.cancel')} size="sm" onClick={() => setSelection(null)} />
    </> : <IconButton icon="check-square" size="sm" label={t('shell.tasks.select')} onClick={() => setSelection([])} />)}
  </div>
  return <ModalDialog open onClose={onClose} inline={inline} portalContainer={portalContainer} size="lg" fullscreenOnMobile
    title={t('shell.tasks.title')} titleExtra={header} headerActions={menu} toolbar={toolbar} initialFocus="container"
    onEscapeKeyDown={(event) => {
      if (selection) { event.preventDefault(); setSelection(null) }
    }}
    onCloseAutoFocus={(event) => { if (navigating.current) event.preventDefault() }}
    overlayClassName="task-view-backdrop" className="task-view" bodyClassName="task-view-body" flushBody>
    <div className="task-view-items" data-layout={layout} data-task-range={scope} onKeyDown={(event) => {
      if (!event.key.startsWith('Arrow') || !(event.target instanceof HTMLElement) || !event.target.matches('.task-open')) return
      const cards = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('.task-open:enabled')]
      const current = cards.indexOf(event.target as HTMLButtonElement)
      const width = cards.findIndex((card) => card.offsetTop !== cards[0]?.offsetTop)
      const stride = layout === 'grid' && width > 0 ? width : 1
      const delta = { ArrowUp: -stride, ArrowDown: stride, ArrowRight: 1, ArrowLeft: -1 }[event.key]
      if (delta) { event.preventDefault(); cards[current + delta]?.focus() }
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
        <div className="task-grid">{cards.map((card) => {
          const item = card.activityItem
          const tab = card.tabKey && scope === 'open' ? tabsByKey.get(card.tabKey) : undefined
          const key = card.target && taskObjectKey(card.target, screens)
          return <TaskCard key={card.key} card={card} active={card.tabKey === activeKey} mobile={mobile} grid={layout === 'grid'}
            selecting={selection !== null} selected={!!key && !!selection?.includes(key)} afterClose={afterClose}
            onSelect={() => { if (key && panes) toggle(key) }} onActivate={() => activate(card)}
            {...(tab && !tab.fixed ? { close: () => controls.closeTab(tab.key) } : {})}
            {...(item ? { read: () => void dismissItemIndicatorFromOmnibox(item) } : {})} />
        })}</div>
      </section>)}
    </div>
  </ModalDialog>
}
