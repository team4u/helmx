import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Button,
  EmptyState,
  HelmxIcon,
  OutlineTreeRow,
  Popover,
  PopoverContent,
  PopoverTrigger,
  SearchBox,
  SegmentedControl,
  scrollListItemIntoView,
  useListHoverGuard,
  useOutlineTree,
  type OutlineTreeItem,
} from '@helmx/ui'
import { usePanelShortcut, useSharedNowMs } from '@helmx/plugin-client'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { isElementVisibleInDocument } from '../lib/dom-visibility.js'
import { isImeComposing } from '../lib/ime.js'
import {
  formatDurationMs,
  formatMessageTime,
  formatStopwatchMs,
  resolveConversationTiming,
  type ConversationTimingInput,
} from '../lib/format.js'
import {
  countOutlineTurns,
  filterOutlineNodes,
  type OutlineAnchor,
  type OutlineFilterMode,
  type OutlineHeadingNode,
  type OutlineNode,
} from './outline-model.js'

export interface OutlineJumpTarget extends OutlineAnchor {
  nodeKey?: string
}

export interface ConversationOutlinePopoverProps {
  nodes: ReadonlyArray<OutlineNode>
  activeNodeKey?: string
  triggerLabel?: string
  searchPlaceholder?: string
  accessibilityLabel?: string
  showModeToggle?: boolean
  compact?: boolean
  portalled?: boolean
  forceMount?: boolean
  popoverAlign?: 'start' | 'center' | 'end'
  totalRunMs?: number
  liveTiming?: ConversationTimingInput
  summaryTurnCount?: number
  hasEarlierHistory?: boolean
  loadingEarlierHistory?: boolean
  onLoadEarlierHistory?: () => void
  open?: boolean
  onOpenChange?: (open: boolean) => void
  hasItems?: boolean
  panel?: 'primary' | 'split'
  onSelectTarget: (target: OutlineJumpTarget) => void
}

export function ConversationOutlinePopover({
  nodes,
  activeNodeKey,
  triggerLabel,
  searchPlaceholder,
  accessibilityLabel,
  showModeToggle = true,
  compact = false,
  portalled = true,
  forceMount,
  popoverAlign = 'end',
  totalRunMs,
  liveTiming,
  summaryTurnCount,
  hasEarlierHistory = false,
  loadingEarlierHistory = false,
  onLoadEarlierHistory,
  open: openProp,
  onOpenChange,
  hasItems,
  panel = 'primary',
  onSelectTarget,
}: ConversationOutlinePopoverProps) {
  const { t } = useWebLocale()
  const effectiveTriggerLabel = triggerLabel ?? t('conv.outline.trigger')
  const effectiveSearchPlaceholder = searchPlaceholder ?? t('conv.outline.searchPlaceholder')
  const effectiveAccessibilityLabel = accessibilityLabel ?? t('conv.outline.accessibility')
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false)
  const open = openProp ?? uncontrolledOpen
  const setOpen = useCallback((next: boolean): void => {
    if (openProp === undefined) setUncontrolledOpen(next)
    onOpenChange?.(next)
  }, [openProp, onOpenChange])

  const [query, setQuery] = useState('')
  const [mode, setMode] = useState<OutlineFilterMode>('dialogue')
  const [selectedIdx, setSelectedIdx] = useState(0)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const popoverContentRef = useRef<HTMLDivElement | null>(null)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const listRef = useRef<HTMLDivElement | null>(null)
  const skipNextScrollRef = useRef(false)
  const hoverGuard = useListHoverGuard()
  const awaitingInitialAnchorRef = useRef(false)
  const closedBySelectRef = useRef(false)
  const openRef = useRef(open)
  openRef.current = open
  const hasAnyItems = hasItems ?? nodes.length > 0

  const liveClockActive =
    open &&
    liveTiming !== undefined &&
    (liveTiming.status === 'working' ||
      liveTiming.status === 'blocked' ||
      (typeof liveTiming.pendingAskCount === 'number' && liveTiming.pendingAskCount > 0)) &&
    typeof liveTiming.runStartedAt === 'number' &&
    Number.isFinite(liveTiming.runStartedAt) &&
    liveTiming.runStartedAt >= 0
  const liveNowMs = useSharedNowMs(liveClockActive)
  const resolvedTiming = liveTiming !== undefined ? resolveConversationTiming(liveTiming, liveNowMs) : undefined
  const effectiveTotalRunMs =
    resolvedTiming?.totalRunMs ?? (typeof totalRunMs === 'number' && Number.isFinite(totalRunMs) && totalRunMs > 0 ? totalRunMs : undefined)

  const effectiveMode: OutlineFilterMode = showModeToggle ? mode : 'all'
  const outlineSummaryText =
    open && effectiveTotalRunMs !== undefined && effectiveTotalRunMs > 0
      ? (() => {
          const summaryTurns = summaryTurnCount ?? countOutlineTurns(nodes)
          const duration = resolvedTiming?.currentRunMs !== undefined ? formatStopwatchMs(effectiveTotalRunMs) : formatDurationMs(effectiveTotalRunMs)
          return summaryTurns > 0
            ? t('conv.outline.summaryTurnsAndTotal', { count: summaryTurns, duration })
            : t('conv.outline.summaryTotalOnly', { duration })
        })()
      : ''

  const hasFilterableNodes = useMemo(
    () => open && nodes.some((n) => (n.kind === 'human' && n.origin !== 'human') || (n.kind !== 'human' && n.kind !== 'divider')),
    [open, nodes],
  )
  const treeNodes = useMemo(() => {
    if (!open && !forceMount) return []
    return filterOutlineNodes(nodes, { mode: effectiveMode }).map((node) => ({
      id: node.key,
      parentId: node.kind === 'heading' || node.kind === 'card' ? node.parentHeadingKey ?? node.parentHumanKey
        : node.kind === 'assistant' ? node.parentHumanKey : undefined,
      node,
    }))
  }, [open, forceMount, nodes, effectiveMode])
  const matches = useMemo(() => query.trim() === '' ? undefined
    : new Set(filterOutlineNodes(nodes, { mode: effectiveMode, query }).map(({ key }) => key)), [nodes, effectiveMode, query])
  const { rows, resolveCurrentId, toggle } = useOutlineTree(treeNodes, matches)
  const currentId = resolveCurrentId(activeNodeKey)
  const selectedIndex = Math.min(selectedIdx, Math.max(0, rows.length - 1))

  useEffect(() => {
    if (!open) {
      awaitingInitialAnchorRef.current = false
      skipNextScrollRef.current = false
      hoverGuard.unlock()
      setQuery('')
      return
    }
    skipNextScrollRef.current = false
    if (activeNodeKey !== undefined) {
      awaitingInitialAnchorRef.current = false
      const idx = rows.findIndex(({ node }) => node.id === currentId)
      if (idx >= 0) { setSelectedIdx(idx); return }
    } else {
      awaitingInitialAnchorRef.current = true
    }
    setSelectedIdx(Math.max(0, rows.length - 1))
  }, [open])

  useEffect(() => {
    if (!open || !awaitingInitialAnchorRef.current || activeNodeKey === undefined) return
    awaitingInitialAnchorRef.current = false
    if (query !== '') return
    const idx = rows.findIndex(({ node }) => node.id === currentId)
    if (idx >= 0) setSelectedIdx(idx)
  }, [open, activeNodeKey, currentId, rows, query])

  useEffect(() => {
    skipNextScrollRef.current = false
    hoverGuard.unlock()
    setSelectedIdx(0)
  }, [query, effectiveMode, hoverGuard])

  useEffect(() => {
    if (!open) return
    if (skipNextScrollRef.current) { skipNextScrollRef.current = false; return }
    const el = listRef.current?.querySelector<HTMLElement>(`[data-outline-idx="${selectedIndex}"]`)
    scrollListItemIntoView(el, listRef.current)
  }, [open, selectedIndex])

  // The host dispatches one cancelable `toggle-outline` to the focused panel; whichever outline
  // is mounted and visible there claims it (conversation, Markdown preview, plugin screens).
  usePanelShortcut(
    triggerRef,
    'toggle-outline',
    () => {
      const trigger = triggerRef.current
      if (
        !hasAnyItems || trigger === null || !isElementVisibleInDocument(trigger) ||
        trigger.closest('[inert], [aria-hidden="true"]') !== null
      ) return false
      setOpen(!openRef.current)
      return true
    },
    panel,
  )

  if (!hasAnyItems) return null

  const triggerSelect = (node: OutlineNode): void => {
    closedBySelectRef.current = true
    setOpen(false)
    onSelectTarget({
      entryId: node.entryId,
      nodeKey: node.key,
      ...(node.kind === 'heading' ? { headingIndex: node.headingIndex } : {}),
      ...(node.kind === 'card' && node.cardId !== undefined ? { cardId: node.cardId } : {}),
    })
  }

  const handleKeyDown = (e: React.KeyboardEvent): void => {
    if (isImeComposing(e) || e.altKey || e.ctrlKey || e.metaKey) return
    const target = e.target instanceof HTMLElement ? e.target : null
    const inControlBar = target?.closest('.conversation-outline-earlier-btn, .conversation-outline-mode, [role="tablist"], .search-box-clear, [data-outline-toggle]') != null
    if (e.key === 'Escape') {
      if (query !== '') { e.preventDefault(); e.stopPropagation(); setQuery(''); searchInputRef.current?.focus({ preventScroll: true }) }
      return
    }
    if (rows.length === 0) return
    const moveTo = (nextIdx: number): void => {
      skipNextScrollRef.current = false
      hoverGuard.lock((evTarget) => {
        if (!(evTarget instanceof Element)) return
        const row = evTarget.closest<HTMLElement>('[data-outline-idx]')
        if (row === null || listRef.current === null || !listRef.current.contains(row)) return
        const hoveredIdx = Number(row.dataset.outlineIdx)
        if (Number.isInteger(hoveredIdx) && hoveredIdx >= 0) {
          skipNextScrollRef.current = true
          setSelectedIdx(hoveredIdx)
        }
      })
      setSelectedIdx(nextIdx)
      if (target?.closest('[role="treeitem"]') != null) {
        listRef.current?.querySelector<HTMLElement>(`[data-outline-idx="${nextIdx}"]`)?.focus({ preventScroll: true })
      }
    }
    if (e.key === 'ArrowDown') { e.preventDefault(); moveTo((selectedIndex + 1) % rows.length) }
    else if (e.key === 'ArrowUp') { e.preventDefault(); moveTo((selectedIndex - 1 + rows.length) % rows.length) }
    else if ((e.key === 'Home' || e.key === 'End') && !inControlBar && (target !== searchInputRef.current || query === '')) {
      e.preventDefault(); moveTo(e.key === 'Home' ? 0 : rows.length - 1)
    } else if (e.key === 'Enter' && !inControlBar) {
      e.preventDefault()
      const targetNode = rows[selectedIndex]?.node.node
      if (targetNode !== undefined) triggerSelect(targetNode)
    }
  }

  const renderNodeRow = (item: OutlineTreeItem<(typeof treeNodes)[number]>, idx: number) => {
    const node = item.node.node
    const isSelected = idx === selectedIndex
    const isActive = node.kind !== 'divider' && node.key === currentId
    let kindCls = 'conversation-outline-human'
    let title: string | undefined
    let dataStatus: string | undefined
    let body: React.ReactNode

    if (node.kind === 'divider') {
      kindCls = 'conversation-outline-divider'
      body = (
        <>
          <HelmxIcon name={node.divider === 'reset' ? 'rotate-ccw' : 'archive'} size={11} />
          <span className="conversation-outline-divider-label">{node.label}</span>
        </>
      )
    } else if (node.kind === 'heading') {
      kindCls = 'conversation-outline-heading'
      title = node.text
      body = <span className="conversation-outline-item-label">{node.text}</span>
    } else if (node.kind === 'assistant') {
      kindCls = 'conversation-outline-assistant'
      title = node.fullText !== '' ? node.fullText : node.label
      const timeText = formatMessageTime(node.createdAt)
      const durationText = node.durationMs !== undefined && node.durationMs > 0 ? formatDurationMs(node.durationMs) : ''
      body = (
        <>
          <HelmxIcon name={node.live ? 'loader' : 'sparkles'} size={11} className={node.live ? 'spin-slow' : undefined} />
          <span className="conversation-outline-item-label">{node.label}</span>
          {node.status === 'failed' ? <span className="conversation-outline-status-badge">{t('status.failed')}</span> : null}
          {durationText !== '' || timeText !== '' ? (
            <span className="conversation-outline-meta mono tabular-nums">
              {durationText !== '' ? <span className="conversation-outline-duration">{durationText}</span> : null}
              {timeText !== '' ? <span className="conversation-outline-time">{timeText}</span> : null}
            </span>
          ) : null}
        </>
      )
    } else if (node.kind === 'card') {
      kindCls = 'conversation-outline-card'
      title = node.searchText
      dataStatus = node.status
      // A single failed tool call is only a left `×`: the label stays neutral and the row never
      // turns red; the turn-level failure keeps its own badge on the assistant row above.
      const failed = node.status === 'error'
      const icon = node.status === 'running' ? 'loader' : failed ? 'x' : 'layout-grid'
      body = (
        <>
          <HelmxIcon name={icon} size={11} className={node.status === 'running' ? 'spin-slow' : failed ? 'conversation-outline-card-error-icon' : undefined} />
          <span className="conversation-outline-item-label">{node.label}</span>
          {failed ? <span className="helmx-sr-only">{t('status.failed')}</span> : null}
        </>
      )
    } else {
      title = node.fullText
      const timeText = formatMessageTime(node.createdAt)
      body = (
        <>
          <span className="conversation-outline-turn-badge mono tabular-nums">#{node.turnIndex}</span>
          {node.origin !== 'human' ? (
            <HelmxIcon name={node.origin === 'trigger' ? 'webhook' : 'bot'} size={11} className="conversation-outline-origin-icon" />
          ) : null}
          <span className="conversation-outline-item-label">{node.label}</span>
          {timeText !== '' ? <span className="conversation-outline-time mono tabular-nums">{timeText}</span> : null}
        </>
      )
    }

    return (
      <OutlineTreeRow
        key={node.key}
        item={item}
        label={node.kind === 'heading' ? node.text : node.label}
        selected={isSelected}
        current={isActive}
        onToggleBranch={matches === undefined ? toggle : undefined}
        data-outline-idx={idx}
        {...(dataStatus !== undefined ? { 'data-status': dataStatus } : {})}
        className={`conversation-outline-item ${kindCls}`}
        title={title}
        onMouseEnter={(e) => {
          if (!hoverGuard.allowHover(e)) return
          skipNextScrollRef.current = true
          setSelectedIdx(idx)
        }}
        onFocus={() => setSelectedIdx(idx)}
        onClick={() => triggerSelect(node)}
      >
        {body}
      </OutlineTreeRow>
    )
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          ref={triggerRef}
          size="sm"
          icon={<HelmxIcon name="list-tree" size={12} />}
          className={`conversation-outline-trigger${open ? ' is-open' : ''}`}
          aria-label={t('conv.outline.nav', { label: effectiveAccessibilityLabel })}
          title={effectiveAccessibilityLabel}
        >
          <span className="pane-action-label">{effectiveTriggerLabel}</span>
        </Button>
      </PopoverTrigger>
      {!forceMount || open ? (
        <PopoverContent
          ref={popoverContentRef}
          tabIndex={-1}
          portalled={portalled}
          forceMount={forceMount ? true : undefined}
          align={popoverAlign}
          sideOffset={6}
          className={compact ? "conversation-outline-popover helmx-outline-popover-compact" : "conversation-outline-popover"}
          aria-label={effectiveAccessibilityLabel}
          onOpenAutoFocus={(e) => {
            e.preventDefault()
            const isCoarseTouch = typeof window !== 'undefined' && window.matchMedia?.('(hover: none) and (pointer: coarse)').matches === true
            if (isCoarseTouch) popoverContentRef.current?.focus({ preventScroll: true })
            else searchInputRef.current?.focus()
          }}
          onEscapeKeyDown={(e) => {
            if (isImeComposing(e)) { e.preventDefault(); return }
            if (query !== '') { e.preventDefault(); e.stopPropagation(); setQuery(''); searchInputRef.current?.focus({ preventScroll: true }) }
          }}
          onCloseAutoFocus={(e) => {
            if (closedBySelectRef.current) { closedBySelectRef.current = false; e.preventDefault(); return }
            const focused = document.activeElement
            if (focused !== null && focused !== document.body && focused !== document.documentElement) e.preventDefault()
          }}
          onKeyDown={handleKeyDown}
        >
          <div className="conversation-outline-header">
            <SearchBox
              size="sm"
              surface="subtle"
              className="conversation-outline-search"
              inputRef={searchInputRef}
              value={query}
              onChange={setQuery}
              clearOnEscape={query !== ''}
              placeholder={effectiveSearchPlaceholder}
              ariaLabel={t('conv.outline.filter', { label: effectiveAccessibilityLabel })}
              clearLabel={t('conv.outline.clearSearchAria')}
              onCleared={() => searchInputRef.current?.focus()}
            />
            {hasFilterableNodes && showModeToggle ? (
              <SegmentedControl<OutlineFilterMode>
                size="sm"
                rootClassName="conversation-outline-mode"
                aria-label={t('conv.outline.modeSwitch')}
                value={mode}
                onValueChange={setMode}
                items={[
                  { value: 'dialogue', label: t('conv.outline.modeDialogue') },
                  { value: 'questions', label: t('conv.outline.modeQuestions') },
                  { value: 'all', label: t('common.all') },
                ]}
              />
            ) : null}
          </div>
          {outlineSummaryText !== '' ? <div className="conversation-outline-summary mono tabular-nums">{outlineSummaryText}</div> : null}
          {hasEarlierHistory && onLoadEarlierHistory !== undefined ? (
            <div className="conversation-outline-earlier-bar">
              <Button
                variant="ghost"
                size="xs"
                icon={<HelmxIcon name="arrow-up" size={11} />}
                pending={loadingEarlierHistory}
                className="conversation-outline-earlier-btn"
                onClick={onLoadEarlierHistory}
              >
                {loadingEarlierHistory ? t('conv.outline.loadingEarlier') : t('conv.outline.loadEarlier')}
              </Button>
            </div>
          ) : null}
          <div ref={listRef} className="helmx-outline-tree" role="tree" aria-label={t('conv.outline.entries')}>
            {rows.length === 0 ? <EmptyState compact title={t('conv.outline.noMatches')} /> : rows.map(renderNodeRow)}
          </div>
        </PopoverContent>
      ) : null}
    </Popover>
  )
}

export interface MarkdownOutlinePopoverProps {
  nodes: readonly OutlineHeadingNode[]
  activeHeadingIndex?: number
  onSelectHeading: (headingIndex: number) => void
}

export function MarkdownOutlinePopover({ nodes, activeHeadingIndex, onSelectHeading }: MarkdownOutlinePopoverProps) {
  const { t } = useWebLocale()
  return (
    <ConversationOutlinePopover
      nodes={nodes}
      activeNodeKey={activeHeadingIndex === undefined ? undefined : `outline:markdown:${activeHeadingIndex}`}
      searchPlaceholder={t('conv.outline.markdownSearch')}
      accessibilityLabel={t('conv.outline.markdownAccessibility')}
      showModeToggle={false}
      compact
      portalled={false}
      forceMount
      popoverAlign="start"
      onSelectTarget={(target) => { if (target.headingIndex !== undefined) onSelectHeading(target.headingIndex) }}
    />
  )
}
