/**
 * Mobile Global Activity list UI (`@helmx/web`), mounted inside the mobile
 * `<TabSwitcherDialog>` Activity segment (desktop Global Activity lives
 * directly inside `<OmniboxModal>`'s `activity` scope).
 *
 * Follows Helmx UI HIG strictly:
 * - Adaptive bucket headers (`needs_attention` > `unread_done` > `running`) only when
 *   `>= 2` buckets and `>= 4` items are visible;
 * - Right-aligned `<StatusLight>` at a constant distance from the row edge;
 * - Optional inline preview (`allowPreview={true}`) reusing `<OmniboxItemPreview>`
 *   with a Back button so mobile shares the exact same conversation/plugin preview;
 * - Sibling trailing action `<IconButton>`s (zero nested interactive elements);
 * - Composite `:has(.activity-list-item:focus-visible)` focus delegation and
 *   `useArrowItemNavigation` roving keyboard support;
 * - Frameless `<SearchBox>` only when `items.length >= searchThreshold` (default `8`),
 *   never auto-focused on mobile/coarse viewports.
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react'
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
import {
  resolveOmniboxItemDismissAction,
  type OmniboxDismissIndicatorAction,
} from '../omnibox/item-helpers.js'
import { OmniboxItemPreview } from '../omnibox/OmniboxItemPreview.js'
import type { OmniboxItem } from '../omnibox/types.js'
import {
  executeMarkAllDoneActivityRead,
  executeOmniboxDismissAction,
} from './activity-dismiss.js'
import {
  buildActivityScopeOmniboxItem,
  type GlobalActivityGroup,
  type GlobalActivityItem,
  type GlobalActivitySummary,
} from './activity-model.js'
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
  if (typeof window.matchMedia === 'function') {
    if (window.matchMedia('(pointer: coarse)').matches) return true
    if (window.matchMedia('(max-width: 680px)').matches) return true
  }
  if (typeof window.innerWidth === 'number' && window.innerWidth > 0 && window.innerWidth <= 680) {
    return true
  }
  return false
}

function matchesActivityQuery(item: GlobalActivityItem, normalizedQuery: string): boolean {
  if (item.title.toLowerCase().includes(normalizedQuery)) return true
  if (item.sourceLabel.toLowerCase().includes(normalizedQuery)) return true
  if (item.statusLabel.toLowerCase().includes(normalizedQuery)) return true
  if (item.detail !== undefined && item.detail.toLowerCase().includes(normalizedQuery)) return true
  if (item.metaText !== undefined && item.metaText.toLowerCase().includes(normalizedQuery)) return true
  return false
}

function GlobalActivityRow({
  item,
  allowSplit,
  allowPreview,
  dismissAction,
  dismissLabel,
  onSelectItem,
  onPreviewItem,
  onDismissItem,
  openCueLabel,
  splitActionLabel,
  previewActionLabel,
}: {
  item: GlobalActivityItem
  allowSplit: boolean
  allowPreview: boolean
  dismissAction: OmniboxDismissIndicatorAction | null
  dismissLabel?: string
  onSelectItem: (item: GlobalActivityItem, options?: { split?: boolean }) => void
  onPreviewItem: (item: GlobalActivityItem) => void
  onDismissItem: (item: GlobalActivityItem, action: OmniboxDismissIndicatorAction) => void
  openCueLabel: string
  splitActionLabel: string
  previewActionLabel: string
}): ReactNode {
  const navHandlers = createNavigableItemHandlers({
    onOpen: () => onSelectItem(item),
    ...(allowSplit ? { onOpenSplit: () => onSelectItem(item, { split: true }) } : {}),
  })
  const secondaryText =
    item.detail !== undefined && item.detail !== ''
      ? `${item.sourceLabel} · ${item.detail}`
      : `${item.sourceLabel} · ${item.statusLabel}`

  return (
    <div
      role="listitem"
      className="activity-list-row"
      data-activity-id={item.id}
      data-activity-bucket={item.bucket}
      data-status-tone={item.statusTone}
    >
      <button
        type="button"
        className="activity-list-item"
        onClick={navHandlers.buttonHandlers.onClick}
        onDoubleClick={navHandlers.buttonHandlers.onDoubleClick}
        onMouseDown={navHandlers.buttonHandlers.onMouseDown}
        onAuxClick={navHandlers.buttonHandlers.onAuxClick}
        onKeyDown={navHandlers.buttonHandlers.onKeyDown}
      >
        <HelmxIcon name={item.icon} size={14} className="activity-list-icon" />
        <span className="activity-list-main">
          <span className="activity-list-line1">
            <span className="activity-list-title">{item.title}</span>
            {item.metaText !== undefined && (
              <span className="activity-list-meta mono tabular-nums">{item.metaText}</span>
            )}
            {item.openTabKey !== null && (
              <span className="activity-list-open-cue">{openCueLabel}</span>
            )}
          </span>
          <span className="activity-list-line2">{secondaryText}</span>
        </span>
        <span className="activity-list-status">
          <StatusLight
            tone={item.statusTone}
            size="sm"
            decorative
            title={item.statusLabel}
          />
        </span>
      </button>
      {dismissAction !== null && dismissLabel !== undefined && (
        <IconButton
          variant="ghost"
          size="xs"
          icon={<HelmxIcon name="check" size={12} />}
          className="activity-list-dismiss-btn"
          data-activity-dismiss-btn={item.id}
          aria-label={dismissLabel}
          title={dismissLabel}
          onClick={() => onDismissItem(item, dismissAction)}
        />
      )}
      {allowPreview && (
        <IconButton
          variant="ghost"
          size="xs"
          icon={<HelmxIcon name="eye" size={12} />}
          className="activity-list-preview-btn"
          data-activity-preview-btn={item.id}
          aria-label={previewActionLabel}
          title={previewActionLabel}
          onClick={() => onPreviewItem(item)}
        />
      )}
      {allowSplit && (
        <IconButton
          variant="ghost"
          size="xs"
          icon={<HelmxIcon name="panel-right" size={12} />}
          className="activity-list-split-btn"
          aria-label={splitActionLabel}
          title={splitActionLabel}
          onClick={() => onSelectItem(item, { split: true })}
        />
      )}
    </div>
  )
}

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
      const present = new Set(summary.items.map((item) => item.id))
      let changed = false
      const next = new Set<string>()
      for (const id of prev) {
        if (present.has(id)) next.add(id)
        else changed = true
      }
      return changed ? next : prev
    })
  }, [summary.items])

  const itemMetaById = useMemo(() => {
    const map = new Map<
      string,
      { item: GlobalActivityItem; omniboxItem: OmniboxItem; dismissAction: OmniboxDismissIndicatorAction | null }
    >()
    for (const item of summary.items) {
      const omniboxItem = buildActivityScopeOmniboxItem(item, { conversations, workspaceTabs, t })
      map.set(item.id, {
        item,
        omniboxItem,
        dismissAction: resolveOmniboxItemDismissAction(omniboxItem),
      })
    }
    return map
  }, [summary.items, conversations, workspaceTabs, t])

  const activeItems = useMemo(
    () =>
      optimisticDismissedIds.size === 0
        ? summary.items
        : summary.items.filter((item) => !optimisticDismissedIds.has(item.id)),
    [summary.items, optimisticDismissedIds],
  )

  const previewMeta = previewItemId !== null && !optimisticDismissedIds.has(previewItemId)
    ? (itemMetaById.get(previewItemId) ?? null)
    : null
  const previewActivityItem = previewMeta?.item ?? null
  const previewOmniboxItem = previewMeta?.omniboxItem ?? null

  useEffect(() => {
    if (previewItemId !== null && previewActivityItem === null) {
      setPreviewItemId(null)
    }
  }, [previewItemId, previewActivityItem])

  // Inline preview intercepts right swipe as "Back to activity list" and shields left swipe
  // so swiping inside a detail preview never unmounts it by switching modes.
  useHorizontalSwipe(previewRootEl, {
    enabled: previewActivityItem !== null && previewOmniboxItem !== null,
    canSwipeLeft: true,
    canSwipeRight: true,
    onSwipeLeft: () => {},
    onSwipeRight: () => setPreviewItemId(null),
  })

  const showSearch = activeItems.length >= searchThreshold
  const normalizedQuery = query.trim().toLowerCase()

  useEffect(() => {
    if (!showSearch && query !== '') {
      setQuery('')
    }
  }, [showSearch, query])

  useEffect(() => {
    if (!showSearch || !autoFocusSearch || isMobileOrCoarseViewport()) return
    const input = searchInputRef.current
    if (input !== null && input.isConnected) {
      input.focus({ preventScroll: true })
    }
  }, [showSearch, autoFocusSearch])

  const visibleGroups = useMemo<ReadonlyArray<GlobalActivityGroup>>(() => {
    const filtered: GlobalActivityGroup[] = []
    for (const group of summary.groups) {
      const matched = group.items.filter(
        (item) =>
          !optimisticDismissedIds.has(item.id) &&
          (normalizedQuery === '' || matchesActivityQuery(item, normalizedQuery)),
      )
      if (matched.length > 0) {
        filtered.push({ ...group, items: matched })
      }
    }
    return filtered
  }, [summary.groups, optimisticDismissedIds, normalizedQuery])

  const visibleItems = useMemo<ReadonlyArray<GlobalActivityItem>>(
    () => visibleGroups.flatMap((group) => group.items),
    [visibleGroups],
  )

  const dismissibleDoneItems = useMemo(
    () =>
      visibleItems.filter(
        (item) => item.bucket === 'unread_done' && (itemMetaById.get(item.id)?.dismissAction ?? null) !== null,
      ),
    [visibleItems, itemMetaById],
  )

  const showGroupHeaders = visibleGroups.length >= 2 && visibleItems.length >= 4

  const handleDismissItem = useCallback(
    (item: GlobalActivityItem, action: OmniboxDismissIndicatorAction) => {
      setOptimisticDismissedIds((prev) => {
        if (prev.has(item.id)) return prev
        const next = new Set(prev)
        next.add(item.id)
        return next
      })
      void executeOmniboxDismissAction(action, {
        conversations,
        invokePluginAction,
        pushNotice,
        t,
      }).then((ok) => {
        if (!ok) {
          setOptimisticDismissedIds((prev) => {
            if (!prev.has(item.id)) return prev
            const next = new Set(prev)
            next.delete(item.id)
            return next
          })
        }
      })
    },
    [conversations, invokePluginAction, pushNotice, t],
  )

  const handleMarkAllDoneRead = useCallback(async () => {
    if (markAllPending || dismissibleDoneItems.length === 0) return
    const targetIds = dismissibleDoneItems.map((item) => item.id)
    const visibleDoneIdSet = new Set(targetIds)
    const omniboxIdToActivityId = new Map<string, string>()
    const allActiveOmniboxItems: OmniboxItem[] = []
    for (const item of activeItems) {
      if (item.bucket === 'unread_done' && !visibleDoneIdSet.has(item.id)) continue
      const meta = itemMetaById.get(item.id)
      if (meta === undefined) continue
      allActiveOmniboxItems.push(meta.omniboxItem)
      omniboxIdToActivityId.set(meta.omniboxItem.id, item.id)
    }

    setMarkAllPending(true)
    setOptimisticDismissedIds((prev) => {
      const next = new Set(prev)
      for (const id of targetIds) next.add(id)
      return next
    })
    try {
      const failedOmniboxIds = await executeMarkAllDoneActivityRead(allActiveOmniboxItems, {
        conversations,
        invokePluginAction,
        pushNotice,
        t,
      })
      if (failedOmniboxIds.length > 0) {
        const failedActivityIds = failedOmniboxIds
          .map((id) => omniboxIdToActivityId.get(id))
          .filter((id): id is string => id !== undefined)
        if (failedActivityIds.length > 0) {
          setOptimisticDismissedIds((prev) => {
            const next = new Set(prev)
            for (const id of failedActivityIds) next.delete(id)
            return next
          })
        }
      }
    } finally {
      setMarkAllPending(false)
    }
  }, [markAllPending, dismissibleDoneItems, activeItems, itemMetaById, conversations, invokePluginAction, pushNotice, t])

  const rowActionSelector = [
    '.activity-list-dismiss-btn',
    ...(allowPreview ? ['.activity-list-preview-btn'] : []),
    ...(allowSplit ? ['.activity-list-split-btn'] : []),
  ].join(', ')

  const arrowNav = useArrowItemNavigation<HTMLDivElement>({
    itemSelector: '.activity-list-item',
    rowSelector: '.activity-list-row',
    ...(rowActionSelector !== undefined ? { rowActionSelector } : {}),
    orientation: 'vertical',
    roving: true,
    enabled: visibleItems.length > 0 && previewOmniboxItem === null,
  })

  const handleSearchKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>): void => {
    if (isImeComposingEvent(event)) return
    if (event.key === 'ArrowDown') {
      const first = arrowNav.containerRef.current?.querySelector<HTMLElement>('.activity-list-item')
      if (first !== null && first !== undefined) {
        event.preventDefault()
        first.focus()
      }
      return
    }
    if (event.key === 'ArrowUp') {
      const items = arrowNav.containerRef.current?.querySelectorAll<HTMLElement>('.activity-list-item')
      const last = items !== undefined && items.length > 0 ? items[items.length - 1] : undefined
      if (last !== undefined) {
        event.preventDefault()
        last.focus()
      }
      return
    }
    if (event.key === 'Enter' && !event.altKey && !event.shiftKey) {
      const firstItem = visibleItems[0]
      if (firstItem !== undefined) {
        if (!event.ctrlKey && !event.metaKey) {
          event.preventDefault()
          onSelectItem(firstItem)
          return
        }
        if (allowSplit && isModModifier(event)) {
          event.preventDefault()
          onSelectItem(firstItem, { split: true })
          return
        }
      }
      return
    }
    if (event.key === 'Escape' && query !== '') {
      event.preventDefault()
      event.stopPropagation()
      setQuery('')
    }
  }

  const handleListKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (
      showSearch &&
      event.key === 'ArrowUp' &&
      !event.altKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.shiftKey &&
      !isImeComposingEvent(event)
    ) {
      const firstItem = arrowNav.containerRef.current?.querySelector<HTMLElement>('.activity-list-item')
      const firstRow = firstItem?.closest('.activity-list-row')
      if (
        firstRow !== null &&
        firstRow !== undefined &&
        event.target instanceof Element &&
        firstRow.contains(event.target)
      ) {
        const input = searchInputRef.current
        if (input !== null && input.isConnected) {
          event.preventDefault()
          input.focus({ preventScroll: true })
          return
        }
      }
    }
    arrowNav.onKeyDown(event)
  }

  const openCueLabel = t('shell.activity.openCue')

  if (previewActivityItem !== null && previewOmniboxItem !== null) {
    return (
      <div
        ref={setPreviewRootEl}
        className={className ? `activity-list-root ${className}` : 'activity-list-root'}
        data-testid="global-activity-list"
      >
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
            if (action === null || dismissPending) return
            const dismissingId = previewActivityItem.id
            setDismissPending(true)
            setOptimisticDismissedIds((prev) => {
              const next = new Set(prev)
              next.add(dismissingId)
              return next
            })
            void executeOmniboxDismissAction(action, {
              conversations,
              invokePluginAction,
              pushNotice,
              t,
            }).then((ok) => {
              setDismissPending(false)
              if (ok) {
                setPreviewItemId(null)
              } else {
                setOptimisticDismissedIds((prev) => {
                  const next = new Set(prev)
                  next.delete(dismissingId)
                  return next
                })
              }
            })
          }}
          onExecute={(_omniboxItem, options) => {
            setPreviewItemId(null)
            onSelectItem(previewActivityItem, options?.forceSplit ? { split: true } : undefined)
          }}
        />
      </div>
    )
  }

  const markAllDoneReadButton =
    dismissibleDoneItems.length > 0 ? (
      <Button
        variant="inline"
        size="xs"
        icon={<HelmxIcon name="check" size={11} />}
        pending={markAllPending}
        className="activity-list-mark-all-btn"
        data-activity-mark-all-read="true"
        onClick={() => void handleMarkAllDoneRead()}
      >
        {t('shell.activity.markAllDoneRead')}
      </Button>
    ) : null

  const renderActivityRow = (item: GlobalActivityItem): ReactNode => {
    const dismissAction = itemMetaById.get(item.id)?.dismissAction ?? null
    const dismissLabel = dismissAction !== null ? t(dismissAction.labelKey) : undefined
    return (
      <GlobalActivityRow
        key={item.id}
        item={item}
        allowSplit={allowSplit}
        allowPreview={allowPreview}
        dismissAction={dismissAction}
        dismissLabel={dismissLabel}
        onSelectItem={onSelectItem}
        onPreviewItem={(target) => setPreviewItemId(target.id)}
        onDismissItem={handleDismissItem}
        openCueLabel={openCueLabel}
        splitActionLabel={t('shell.activity.splitAction', { title: item.title })}
        previewActionLabel={t('shell.activity.previewAction', { title: item.title })}
      />
    )
  }

  return (
    <div
      className={className ? `activity-list-root ${className}` : 'activity-list-root'}
      data-testid="global-activity-list"
    >
      {showSearch && (
        <div className="activity-list-search">
          <SearchBox
            surface="frameless"
            size="sm"
            value={query}
            onChange={setQuery}
            placeholder={t('shell.activity.searchPlaceholder')}
            ariaLabel={t('shell.activity.searchPlaceholder')}
            inputRef={searchInputRef}
            onKeyDown={handleSearchKeyDown}
          />
        </div>
      )}

      {activeItems.length === 0 ? (
        <div className="activity-list-empty">
          <EmptyState
            compact
            icon="check-circle"
            title={t('shell.activity.emptyTitle')}
            hint={t('shell.activity.emptyDesc')}
          />
        </div>
      ) : visibleItems.length === 0 ? (
        <div className="activity-list-empty">
          <EmptyState compact title={t('shell.activity.noMatches')} />
        </div>
      ) : (
        <div
          ref={arrowNav.containerRef}
          role="list"
          aria-label={t('shell.activity.title')}
          className="activity-list-scroll"
          onKeyDown={handleListKeyDown}
          onFocusCapture={arrowNav.onFocusCapture}
        >
          {!showGroupHeaders && markAllDoneReadButton !== null && (
            <div className="activity-list-actions-bar">
              {markAllDoneReadButton}
            </div>
          )}
          {showGroupHeaders
            ? visibleGroups.map((group) => (
                <div
                  key={group.bucket}
                  className="activity-list-group"
                  data-activity-group={group.bucket}
                >
                  <div className="activity-list-group-header">
                    <span className="activity-list-group-label">{group.label}</span>
                    <span className="activity-list-group-trailing">
                      {group.bucket === 'unread_done' && markAllDoneReadButton}
                      <span className="activity-list-group-count tabular-nums">{group.items.length}</span>
                    </span>
                  </div>
                  {group.items.map(renderActivityRow)}
                </div>
              ))
            : visibleItems.map(renderActivityRow)}
        </div>
      )}
    </div>
  )
}
