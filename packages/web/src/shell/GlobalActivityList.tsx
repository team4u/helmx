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
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react'
import {
  createNavigableItemHandlers,
  EmptyState,
  HelmxIcon,
  IconButton,
  isImeComposingEvent,
  SearchBox,
  StatusLight,
  useArrowItemNavigation,
} from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useConversations, useStoreActions, useWorkspaceTabs } from '../lib/store-context.js'
import { resolveOmniboxItemDismissAction } from '../omnibox/item-helpers.js'
import { OmniboxItemPreview } from '../omnibox/OmniboxItemPreview.js'
import { executeOmniboxDismissAction } from './activity-dismiss.js'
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
  onSelectItem,
  onPreviewItem,
  openCueLabel,
  splitActionLabel,
  previewActionLabel,
}: {
  item: GlobalActivityItem
  allowSplit: boolean
  allowPreview: boolean
  onSelectItem: (item: GlobalActivityItem, options?: { split?: boolean }) => void
  onPreviewItem: (item: GlobalActivityItem) => void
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
  const searchInputRef = useRef<HTMLInputElement | null>(null)

  const previewActivityItem = useMemo(
    () => (previewItemId !== null ? summary.items.find((item) => item.id === previewItemId) ?? null : null),
    [previewItemId, summary.items],
  )
  const previewOmniboxItem = useMemo(
    () =>
      previewActivityItem !== null
        ? buildActivityScopeOmniboxItem(previewActivityItem, {
            conversations,
            workspaceTabs,
            t,
          })
        : null,
    [previewActivityItem, conversations, workspaceTabs, t],
  )

  useEffect(() => {
    if (previewItemId !== null && previewActivityItem === null) {
      setPreviewItemId(null)
    }
  }, [previewItemId, previewActivityItem])

  const showSearch = summary.items.length >= searchThreshold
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
    if (normalizedQuery === '') return summary.groups
    const filtered: GlobalActivityGroup[] = []
    for (const group of summary.groups) {
      const matched = group.items.filter((item) => matchesActivityQuery(item, normalizedQuery))
      if (matched.length > 0) {
        filtered.push({ ...group, items: matched })
      }
    }
    return filtered
  }, [summary.groups, normalizedQuery])

  const visibleItems = useMemo<ReadonlyArray<GlobalActivityItem>>(
    () => visibleGroups.flatMap((group) => group.items),
    [visibleGroups],
  )

  const showGroupHeaders = visibleGroups.length >= 2 && visibleItems.length >= 4

  const rowActionSelector =
    allowPreview && allowSplit
      ? '.activity-list-preview-btn, .activity-list-split-btn'
      : allowPreview
        ? '.activity-list-preview-btn'
        : allowSplit
          ? '.activity-list-split-btn'
          : undefined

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
            setDismissPending(true)
            void executeOmniboxDismissAction(action, {
              conversations,
              invokePluginAction,
              pushNotice,
              t,
            }).then((ok) => {
              setDismissPending(false)
              if (ok) setPreviewItemId(null)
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

      {summary.items.length === 0 ? (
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
          {showGroupHeaders
            ? visibleGroups.map((group) => (
                <div
                  key={group.bucket}
                  className="activity-list-group"
                  data-activity-group={group.bucket}
                >
                  <div className="activity-list-group-header">
                    <span className="activity-list-group-label">{group.label}</span>
                    <span className="activity-list-group-count tabular-nums">{group.items.length}</span>
                  </div>
                  {group.items.map((item) => (
                    <GlobalActivityRow
                      key={item.id}
                      item={item}
                      allowSplit={allowSplit}
                      allowPreview={allowPreview}
                      onSelectItem={onSelectItem}
                      onPreviewItem={(target) => setPreviewItemId(target.id)}
                      openCueLabel={openCueLabel}
                      splitActionLabel={t('shell.activity.splitAction', { title: item.title })}
                      previewActionLabel={t('shell.activity.previewAction', { title: item.title })}
                    />
                  ))}
                </div>
              ))
            : visibleItems.map((item) => (
                <GlobalActivityRow
                  key={item.id}
                  item={item}
                  allowSplit={allowSplit}
                  allowPreview={allowPreview}
                  onSelectItem={onSelectItem}
                  onPreviewItem={(target) => setPreviewItemId(target.id)}
                  openCueLabel={openCueLabel}
                  splitActionLabel={t('shell.activity.splitAction', { title: item.title })}
                  previewActionLabel={t('shell.activity.previewAction', { title: item.title })}
                />
              ))}
        </div>
      )}
    </div>
  )
}
