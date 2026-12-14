/**
 * Shared Global Activity list UI (`@helmx/web`), mounted identically inside:
 * - Desktop `<GlobalActivityPopover>` (`allowSplit={true}`, `autoFocusSearch={true}`)
 * - Mobile `<TabSwitcherDialog>` Activity segment (`allowSplit={false}`, `autoFocusSearch={false}`)
 *
 * Follows Helmx UI HIG strictly:
 * - Adaptive bucket headers (`needs_attention` > `unread_done` > `running`) only when
 *   `>= 2` buckets and `>= 4` items are visible;
 * - Right-aligned `<StatusLight>` at a constant distance from the row edge;
 * - Sibling desktop split `<IconButton>` (zero nested interactive elements);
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
import type {
  GlobalActivityGroup,
  GlobalActivityItem,
  GlobalActivitySummary,
} from './activity-model.js'
import { isModModifier } from './shortcuts-model.js'

export interface GlobalActivityListProps {
  summary: GlobalActivitySummary
  onSelectItem: (item: GlobalActivityItem, options?: { split?: boolean }) => void
  allowSplit?: boolean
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
  onSelectItem,
  openCueLabel,
  splitActionLabel,
}: {
  item: GlobalActivityItem
  allowSplit: boolean
  onSelectItem: (item: GlobalActivityItem, options?: { split?: boolean }) => void
  openCueLabel: string
  splitActionLabel: string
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
  autoFocusSearch = false,
  searchThreshold = 8,
  className,
}: GlobalActivityListProps): ReactNode {
  const { t } = useWebLocale()
  const [query, setQuery] = useState('')
  const searchInputRef = useRef<HTMLInputElement | null>(null)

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

  const arrowNav = useArrowItemNavigation<HTMLDivElement>({
    itemSelector: '.activity-list-item',
    rowSelector: '.activity-list-row',
    ...(allowSplit ? { rowActionSelector: '.activity-list-split-btn' } : {}),
    orientation: 'vertical',
    roving: true,
    enabled: visibleItems.length > 0,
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
                      onSelectItem={onSelectItem}
                      openCueLabel={openCueLabel}
                      splitActionLabel={t('shell.activity.splitAction', { title: item.title })}
                    />
                  ))}
                </div>
              ))
            : visibleItems.map((item) => (
                <GlobalActivityRow
                  key={item.id}
                  item={item}
                  allowSplit={allowSplit}
                  onSelectItem={onSelectItem}
                  openCueLabel={openCueLabel}
                  splitActionLabel={t('shell.activity.splitAction', { title: item.title })}
                />
              ))}
        </div>
      )}
    </div>
  )
}
