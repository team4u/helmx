import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react'
import {
  Button,
  createNavigableItemHandlers,
  EmptyState,
  HelmxIcon,
  IconButton,
  isImeComposingEvent,
  SearchBox,
  StatusLight,
  useArrowItemNavigation,
  useHorizontalSwipe,
} from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useConversations, useStoreActions, useWorkspaceTabs } from '../lib/store-context.js'
import { resolveOmniboxItemDismissAction, type OmniboxDismissIndicatorAction } from '../omnibox/item-helpers.js'
import { OmniboxItemPreview } from '../omnibox/OmniboxItemPreview.js'
import type { OmniboxItem } from '../omnibox/types.js'
import { executeMarkAllDoneActivityRead, executeOmniboxDismissAction } from './activity-dismiss.js'
import { buildActivityScopeOmniboxItem, type GlobalActivityGroup, type GlobalActivityItem, type GlobalActivitySummary } from './activity-model.js'
import { isModModifier } from './shortcuts-model.js'

export interface GlobalActivityListProps {
  summary: GlobalActivitySummary
  onSelectItem: (item: GlobalActivityItem, options?: { split?: boolean }) => void
  allowSplit?: boolean
  allowPreview?: boolean
  autoFocusSearch?: boolean
  searchThreshold?: number
  className?: string
}

function isMobileOrCoarseViewport(): boolean {
  if (typeof window === 'undefined') return true
  if (typeof window.matchMedia === 'function' && (window.matchMedia('(pointer: coarse)').matches || window.matchMedia('(max-width: 680px)').matches)) return true
  return typeof window.innerWidth === 'number' && window.innerWidth > 0 && window.innerWidth <= 680
}

const matchesActivityQuery = (item: GlobalActivityItem, q: string): boolean =>
  [item.title, item.sourceLabel, item.statusLabel, item.detail, item.metaText].some((s) => s?.toLowerCase().includes(q))

export function GlobalActivityList({
  summary,
  onSelectItem,
  allowSplit = false,
  allowPreview = true,
  autoFocusSearch = false,
  searchThreshold = 8,
  className,
}: GlobalActivityListProps): ReactNode {
  const { t } = useWebLocale()
  const conversations = useConversations()
  const workspaceTabs = useWorkspaceTabs()
  const { invokePluginAction, pushNotice } = useStoreActions()
  const [query, setQuery] = useState('')
  const [previewItemId, setPreviewItemId] = useState<string | null>(null)
  const [dismissPending, setDismissPending] = useState(false)
  const [markAllPending, setMarkAllPending] = useState(false)
  const [optimisticDismissedIds, setOptimisticDismissedIds] = useState<ReadonlySet<string>>(() => new Set())
  const [previewRootEl, setPreviewRootEl] = useState<HTMLDivElement | null>(null)
  const searchInputRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    setOptimisticDismissedIds((prev) => {
      if (prev.size === 0) return prev
      const present = new Set(summary.items.map((i) => i.id))
      const next = new Set([...prev].filter((id) => present.has(id)))
      return next.size === prev.size ? prev : next
    })
  }, [summary.items])

  const itemMetaById = useMemo(() => {
    const map = new Map<string, { item: GlobalActivityItem; omniboxItem: OmniboxItem; dismissAction: OmniboxDismissIndicatorAction | null }>()
    for (const item of summary.items) {
      const omniboxItem = buildActivityScopeOmniboxItem(item, { conversations, workspaceTabs, t })
      map.set(item.id, { item, omniboxItem, dismissAction: resolveOmniboxItemDismissAction(omniboxItem) })
    }
    return map
  }, [summary.items, conversations, workspaceTabs, t])

  const activeItems = useMemo(
    () => (optimisticDismissedIds.size === 0 ? summary.items : summary.items.filter((i) => !optimisticDismissedIds.has(i.id))),
    [summary.items, optimisticDismissedIds],
  )
  const previewMeta = previewItemId && !optimisticDismissedIds.has(previewItemId) ? (itemMetaById.get(previewItemId) ?? null) : null
  const previewActivityItem = previewMeta?.item ?? null
  const previewOmniboxItem = previewMeta?.omniboxItem ?? null

  useEffect(() => { if (previewItemId && !previewActivityItem) setPreviewItemId(null) }, [previewItemId, previewActivityItem])

  useHorizontalSwipe(previewRootEl, {
    enabled: previewActivityItem !== null && previewOmniboxItem !== null,
    canSwipeLeft: true,
    canSwipeRight: true,
    onSwipeLeft: () => {},
    onSwipeRight: () => setPreviewItemId(null),
  })

  const showSearch = activeItems.length >= searchThreshold
  const normalizedQuery = query.trim().toLowerCase()
  useEffect(() => { if (!showSearch && query) setQuery('') }, [showSearch, query])
  useEffect(() => {
    if (showSearch && autoFocusSearch && !isMobileOrCoarseViewport() && searchInputRef.current?.isConnected) {
      searchInputRef.current.focus({ preventScroll: true })
    }
  }, [showSearch, autoFocusSearch])

  const visibleGroups = useMemo<ReadonlyArray<GlobalActivityGroup>>(
    () =>
      summary.groups
        .map((g) => ({ ...g, items: g.items.filter((i) => !optimisticDismissedIds.has(i.id) && (!normalizedQuery || matchesActivityQuery(i, normalizedQuery))) }))
        .filter((g) => g.items.length > 0),
    [summary.groups, optimisticDismissedIds, normalizedQuery],
  )
  const visibleItems = useMemo(() => visibleGroups.flatMap((g) => g.items), [visibleGroups])
  const dismissibleDoneItems = useMemo(
    () => visibleItems.filter((i) => i.bucket === 'unread_done' && (itemMetaById.get(i.id)?.dismissAction ?? null) !== null),
    [visibleItems, itemMetaById],
  )
  const showGroupHeaders = visibleGroups.length >= 2 && visibleItems.length >= 4

  const addDismissed = (ids: Iterable<string>) => setOptimisticDismissedIds((prev) => { const next = new Set(prev); for (const id of ids) next.add(id); return next })
  const removeDismissed = (ids: Iterable<string>) => setOptimisticDismissedIds((prev) => { const next = new Set(prev); for (const id of ids) next.delete(id); return next.size === prev.size ? prev : next })

  const handleDismissItem = useCallback(
    (item: GlobalActivityItem, action: OmniboxDismissIndicatorAction) => {
      addDismissed([item.id])
      void executeOmniboxDismissAction(action, { conversations, invokePluginAction, pushNotice, t }).then((ok) => { if (!ok) removeDismissed([item.id]) })
    },
    [conversations, invokePluginAction, pushNotice, t],
  )

  const handleMarkAllDoneRead = useCallback(async () => {
    if (markAllPending || dismissibleDoneItems.length === 0) return
    const targetIds = dismissibleDoneItems.map((i) => i.id)
    const visibleDoneSet = new Set(targetIds)
    const omniboxToActId = new Map<string, string>()
    const allOmniboxItems: OmniboxItem[] = []
    for (const item of activeItems) {
      if (item.bucket === 'unread_done' && !visibleDoneSet.has(item.id)) continue
      const meta = itemMetaById.get(item.id)
      if (!meta) continue
      allOmniboxItems.push(meta.omniboxItem)
      omniboxToActId.set(meta.omniboxItem.id, item.id)
    }
    setMarkAllPending(true)
    addDismissed(targetIds)
    try {
      const failed = await executeMarkAllDoneActivityRead(allOmniboxItems, { conversations, invokePluginAction, pushNotice, t })
      if (failed.length > 0) removeDismissed(failed.map((id) => omniboxToActId.get(id)).filter((id): id is string => id !== undefined))
    } finally { setMarkAllPending(false) }
  }, [markAllPending, dismissibleDoneItems, activeItems, itemMetaById, conversations, invokePluginAction, pushNotice, t])

  const rowActionSelector = ['.activity-list-dismiss-btn', ...(allowPreview ? ['.activity-list-preview-btn'] : []), ...(allowSplit ? ['.activity-list-split-btn'] : [])].join(', ')
  const arrowNav = useArrowItemNavigation<HTMLDivElement>({
    itemSelector: '.activity-list-item',
    rowSelector: '.activity-list-row',
    rowActionSelector,
    orientation: 'vertical',
    roving: true,
    enabled: visibleItems.length > 0 && previewOmniboxItem === null,
  })

  const handleSearchKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>): void => {
    if (isImeComposingEvent(e)) return
    if (e.key === 'ArrowDown') {
      const first = arrowNav.containerRef.current?.querySelector<HTMLElement>('.activity-list-item')
      if (first) { e.preventDefault(); first.focus() }
    } else if (e.key === 'ArrowUp') {
      const items = arrowNav.containerRef.current?.querySelectorAll<HTMLElement>('.activity-list-item')
      const last = items?.length ? items[items.length - 1] : undefined
      if (last) { e.preventDefault(); last.focus() }
    } else if (e.key === 'Enter' && !e.altKey && !e.shiftKey && visibleItems[0]) {
      if (!e.ctrlKey && !e.metaKey) { e.preventDefault(); onSelectItem(visibleItems[0]) }
      else if (allowSplit && isModModifier(e)) { e.preventDefault(); onSelectItem(visibleItems[0], { split: true }) }
    } else if (e.key === 'Escape' && query) {
      e.preventDefault(); e.stopPropagation(); setQuery('')
    }
  }

  const handleListKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (showSearch && e.key === 'ArrowUp' && !e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && !isImeComposingEvent(e)) {
      const firstRow = arrowNav.containerRef.current?.querySelector<HTMLElement>('.activity-list-item')?.closest('.activity-list-row')
      if (firstRow && e.target instanceof Element && firstRow.contains(e.target) && searchInputRef.current?.isConnected) {
        e.preventDefault(); searchInputRef.current.focus({ preventScroll: true }); return
      }
    }
    arrowNav.onKeyDown(e)
  }

  const rootClass = className ? `activity-list-root ${className}` : 'activity-list-root'
  if (previewActivityItem && previewOmniboxItem) {
    return (
      <div ref={setPreviewRootEl} className={rootClass} data-testid="global-activity-list">
        <OmniboxItemPreview
          key={previewOmniboxItem.id}
          item={previewOmniboxItem}
          searchText={query}
          t={t}
          allowSplit={allowSplit}
          alwaysShowBack
          dismissPending={dismissPending}
          onClose={() => setPreviewItemId(null)}
          onDismissIndicator={(omniboxItem) => {
            const action = resolveOmniboxItemDismissAction(omniboxItem)
            if (!action || dismissPending) return
            const dismissingId = previewActivityItem.id
            setDismissPending(true)
            addDismissed([dismissingId])
            void executeOmniboxDismissAction(action, { conversations, invokePluginAction, pushNotice, t }).then((ok) => {
              setDismissPending(false)
              if (ok) setPreviewItemId(null)
              else removeDismissed([dismissingId])
            })
          }}
          onExecute={(_item, opts) => { setPreviewItemId(null); onSelectItem(previewActivityItem, opts?.forceSplit ? { split: true } : undefined) }}
        />
      </div>
    )
  }

  const markAllBtn = dismissibleDoneItems.length > 0 ? (
    <Button variant="inline" size="xs" icon={<HelmxIcon name="check" size={11} />} pending={markAllPending} className="activity-list-mark-all-btn" data-activity-mark-all-read="true" onClick={() => void handleMarkAllDoneRead()}>
      {t('shell.activity.markAllDoneRead')}
    </Button>
  ) : null

  const openCueLabel = t('shell.activity.openCue')
  const renderRow = (item: GlobalActivityItem): ReactNode => {
    const dismissAction = itemMetaById.get(item.id)?.dismissAction ?? null
    const dismissLabel = dismissAction ? t(dismissAction.labelKey) : undefined
    const nav = createNavigableItemHandlers({ onOpen: () => onSelectItem(item), ...(allowSplit ? { onOpenSplit: () => onSelectItem(item, { split: true }) } : {}) })
    const previewLabel = t('shell.activity.previewAction', { title: item.title })
    const splitLabel = t('shell.activity.splitAction', { title: item.title })
    return (
      <div key={item.id} role="listitem" className="activity-list-row" data-activity-id={item.id} data-activity-bucket={item.bucket} data-status-tone={item.statusTone}>
        <button type="button" className="activity-list-item" {...nav.buttonHandlers}>
          <HelmxIcon name={item.icon} size={14} className="activity-list-icon" />
          <span className="activity-list-main">
            <span className="activity-list-line1">
              <span className="activity-list-title">{item.title}</span>
              {item.metaText !== undefined && <span className="activity-list-meta mono tabular-nums">{item.metaText}</span>}
              {item.openTabKey !== null && <span className="activity-list-open-cue">{openCueLabel}</span>}
            </span>
            <span className="activity-list-line2">{`${item.sourceLabel} · ${item.detail || item.statusLabel}`}</span>
          </span>
          <span className="activity-list-status"><StatusLight tone={item.statusTone} size="sm" decorative title={item.statusLabel} /></span>
        </button>
        {dismissAction && dismissLabel && (
          <IconButton variant="ghost" size="xs" icon={<HelmxIcon name="check" size={12} />} className="activity-list-dismiss-btn" data-activity-dismiss-btn={item.id} aria-label={dismissLabel} title={dismissLabel} onClick={() => handleDismissItem(item, dismissAction)} />
        )}
        {allowPreview && (
          <IconButton variant="ghost" size="xs" icon={<HelmxIcon name="eye" size={12} />} className="activity-list-preview-btn" data-activity-preview-btn={item.id} aria-label={previewLabel} title={previewLabel} onClick={() => setPreviewItemId(item.id)} />
        )}
        {allowSplit && (
          <IconButton variant="ghost" size="xs" icon={<HelmxIcon name="panel-right" size={12} />} className="activity-list-split-btn" aria-label={splitLabel} title={splitLabel} onClick={() => onSelectItem(item, { split: true })} />
        )}
      </div>
    )
  }

  return (
    <div className={rootClass} data-testid="global-activity-list">
      {showSearch && (
        <div className="activity-list-search">
          <SearchBox surface="frameless" size="sm" value={query} onChange={setQuery} placeholder={t('shell.activity.searchPlaceholder')} ariaLabel={t('shell.activity.searchPlaceholder')} inputRef={searchInputRef} onKeyDown={handleSearchKeyDown} />
        </div>
      )}
      {activeItems.length === 0 ? (
        <div className="activity-list-empty"><EmptyState compact icon="check-circle" title={t('shell.activity.emptyTitle')} hint={t('shell.activity.emptyDesc')} /></div>
      ) : visibleItems.length === 0 ? (
        <div className="activity-list-empty"><EmptyState compact title={t('shell.activity.noMatches')} /></div>
      ) : (
        <div ref={arrowNav.containerRef} role="list" aria-label={t('shell.activity.title')} className="activity-list-scroll" onKeyDown={handleListKeyDown} onFocusCapture={arrowNav.onFocusCapture}>
          {!showGroupHeaders && markAllBtn && <div className="activity-list-actions-bar">{markAllBtn}</div>}
          {showGroupHeaders
            ? visibleGroups.map((g) => (
                <div key={g.bucket} className="activity-list-group" data-activity-group={g.bucket}>
                  <div className="activity-list-group-header">
                    <span className="activity-list-group-label">{g.label}</span>
                    <span className="activity-list-group-trailing">
                      {g.bucket === 'unread_done' && markAllBtn}
                      <span className="activity-list-group-count tabular-nums">{g.items.length}</span>
                    </span>
                  </div>
                  {g.items.map(renderRow)}
                </div>
              ))
            : visibleItems.map(renderRow)}
        </div>
      )}
    </div>
  )
}
