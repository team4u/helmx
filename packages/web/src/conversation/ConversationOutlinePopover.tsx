import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  isElementVisibleInDocument, Button,
  EmptyState, LoadingState,
  HelmxIcon,
  OutlineTreeRow,
  Popover,
  PopoverContent,
  PopoverTrigger,
  SearchBox,
  SegmentedControl,
  scrollListItemIntoView,
  useOutlineTree,
  type OutlineTreeItem,
  isCoarseTouchViewport,
} from '@helmx/ui'
import { usePanelShortcut, useSharedNowMs } from '@helmx/plugin-client'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useOutlineBrowser, type OutlineSource } from './use-outline-browser.js'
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
  isProcessText,
  outlineModeNodes,
  outlineNodeAnchor,
  outlineNodeMatchesQuery,
  type OutlineAnchor,
  type OutlineFilterMode,
  type OutlineHeadingNode,
  type OutlineNode,
} from './outline-model.js'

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
  source?: OutlineSource
  open?: boolean
  onOpenChange?: (open: boolean) => void
  hasItems?: boolean
  panel?: 'primary' | 'split'
  onSelectTarget: (target: OutlineAnchor) => void
}

export function ConversationOutlinePopover({
  nodes: localNodes,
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
  source,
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
  const [candidateId, setCandidateId] = useState<string>()
  const [keyboardNavigation, setKeyboardNavigation] = useState(false)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const popoverContentRef = useRef<HTMLDivElement | null>(null)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const listRef = useRef<HTMLDivElement | null>(null)
  const closedBySelectRef = useRef(false)
  const openRef = useRef(open)
  openRef.current = open
  const hasAnyItems = hasItems ?? localNodes.length > 0
  const effectiveMode: OutlineFilterMode = showModeToggle ? mode : 'all'
  const browser = useOutlineBrowser(source, localNodes, open, effectiveMode, query)
  const { nodes, page } = browser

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
    () => open && (!!source || nodes.some((n) => (n.kind === 'human' && n.origin !== 'human') || (n.kind !== 'human' && n.kind !== 'divider'))),
    [open, source, nodes],
  )
  const searching = query.trim() !== ''
  const treeNodes = useMemo(() => {
    if (!open && !forceMount) return []
    const visible = outlineModeNodes(nodes, effectiveMode, searching)
    const filtered = browser.remoteSearch && effectiveMode === 'questions'
      ? visible.filter(node => node.kind === 'human' && (node.matchEntryId === node.entryId || outlineNodeMatchesQuery(node, query.trim().toLowerCase())))
      : visible
    return filtered.map((node) => ({
      id: node.key,
      parentId: node.kind === 'heading' || node.kind === 'card' ? node.parentHeadingKey ?? node.parentHumanKey
        : node.kind === 'assistant' ? node.parentHumanKey : undefined,
      node,
    }))
  }, [open, forceMount, nodes, effectiveMode, searching, browser.remoteSearch, query])
  const matches = useMemo(() => {
    const normalized = query.trim().toLowerCase()
    return normalized === '' || browser.remoteSearch ? undefined : new Set(treeNodes.filter(({ node }) => outlineNodeMatchesQuery(node, normalized)).map(({ id }) => id))
  }, [treeNodes, query, browser.remoteSearch])
  const { rows, currentId, toggle, cancelOpeningScroll } = useOutlineTree(treeNodes, {
    matches, open, page, listRef, activeId: source?.paged && !page ? undefined : browser.activeKey ?? activeNodeKey,
  })
  const defaultIndex = rows.findIndex(({ node }) => matches === undefined ? node.id === currentId : matches.has(node.id))
  const candidateIndex = rows.findIndex(({ node }) => node.id === candidateId)
  const selectedIndex = candidateIndex >= 0 ? candidateIndex : Math.max(0, defaultIndex)

  useEffect(() => { if (!open) setQuery('') }, [open])
  useEffect(() => {
    setCandidateId(undefined)
    setKeyboardNavigation(false)
  }, [open, query, effectiveMode, page])
  useEffect(() => {
    if (page && listRef.current) listRef.current.scrollTop = 0
  }, [page])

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

  const triggerSelect = (node: OutlineNode, target = outlineNodeAnchor(node)): void => {
    closedBySelectRef.current = true
    setOpen(false)
    onSelectTarget(target)
  }

  const handleKeyDown = (e: React.KeyboardEvent): void => {
    if (e.defaultPrevented || isImeComposing(e) || e.altKey || e.ctrlKey || e.metaKey) return
    const target = e.target instanceof HTMLElement ? e.target : null
    const inControlBar = target?.closest('button:not([data-outline-node]), .conversation-outline-mode, [role="tablist"]') != null
    if (e.key === 'Escape') {
      if (query !== '') { e.preventDefault(); e.stopPropagation(); setQuery(''); searchInputRef.current?.focus({ preventScroll: true }) }
      return
    }
    if (rows.length === 0) return
    const moveTo = (nextIdx: number): void => {
      cancelOpeningScroll()
      setKeyboardNavigation(true)
      setCandidateId(rows[nextIdx]?.node.id)
      const row = listRef.current?.querySelector<HTMLElement>(`[data-outline-idx="${nextIdx}"]`)
      if (target?.closest('[role="treeitem"]') != null) row?.focus({ preventScroll: true })
      scrollListItemIntoView(row, listRef.current)
    }
    if (e.key === 'ArrowDown') { e.preventDefault(); moveTo((selectedIndex + 1) % rows.length) }
    else if (e.key === 'ArrowUp') { e.preventDefault(); moveTo((selectedIndex - 1 + rows.length) % rows.length) }
    else if ((e.key === 'Home' || e.key === 'End') && !inControlBar && (target !== searchInputRef.current || query === '')) {
      e.preventDefault(); moveTo(e.key === 'Home' ? 0 : rows.length - 1)
    } else if (e.key === 'Enter' && !inControlBar) {
      e.preventDefault()
      const targetNode = rows[selectedIndex]?.node.node
      if (targetNode?.kind === 'human' && targetNode.matchEntryId && target === searchInputRef.current && effectiveMode !== 'questions') {
        triggerSelect(targetNode, { entryId: targetNode.matchEntryId })
      } else if (targetNode !== undefined) triggerSelect(targetNode)
    }
  }

  const renderNodeRow = (item: OutlineTreeItem<(typeof treeNodes)[number]>, idx: number) => {
    const node = item.node.node
    const label = node.kind === 'heading' ? node.text : node.label
    const isSelected = idx === selectedIndex
    const isActive = node.kind !== 'divider' && node.key === currentId
    const root = node.kind === 'human' && browser.browsing && effectiveMode !== 'questions' ? node : undefined
    const answer = root?.answer
    const match = root?.matchEntryId
    const focusRow = () => { cancelOpeningScroll(); setCandidateId(node.key) }
    const expandable = root && (root.hasChildren || (effectiveMode === 'all' && root.hasExtras))
    const saved = browser.branches.get(node.key)
    const branch = expandable && !(saved?.expanded && !item.firstChildId)
      ? { ...item, expanded: saved?.expanded === true || browser.loadingTurn === node.key } : item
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
    } else if (isProcessText(node)) {
      kindCls = node.kind === 'heading' ? 'conversation-outline-heading' : 'conversation-outline-assistant'
      title = node.kind === 'heading' ? node.searchText : node.fullText
      body = (
        <>
          <HelmxIcon name="message-square" size={11} />
          <span className="conversation-outline-item-label">{label}</span>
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
          <HelmxIcon name={node.processEntryId ? 'list' : node.live ? 'loader' : 'sparkles'} size={11} className={node.live ? 'spin-slow' : undefined} />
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
          {browser.loadingTurn === node.key ? <HelmxIcon name="loader" size={11} className="spin-slow" /> : null}
          {timeText !== '' && !answer ? <span className="conversation-outline-time mono tabular-nums">{timeText}</span> : null}
        </>
      )
    }

    return (
      <OutlineTreeRow
        key={node.key}
        item={branch}
        trailing={root && <>
          {answer && (
            <button type="button" className="helmx-outline-entry conversation-outline-answer conversation-outline-assistant"
              tabIndex={isSelected ? 0 : -1} title={answer.fullText || answer.label} onFocus={focusRow} onClick={() => triggerSelect(answer)}>
              <HelmxIcon name={answer.live ? 'loader' : 'sparkles'} size={11} className={answer.live ? 'spin-slow' : undefined} />
              <span className="conversation-outline-item-label">{answer.label}</span>
              {answer.status === 'failed' && <span className="conversation-outline-status-badge">{t('status.failed')}</span>}
              {answer.durationMs && <span className="conversation-outline-duration mono tabular-nums">{formatDurationMs(answer.durationMs)}</span>}
            </button>
          )}
          {match && match !== node.entryId && match !== answer?.entryId && (
            <Button variant="inline" size="xs" tabIndex={isSelected ? 0 : -1} className="conversation-outline-match"
              onFocus={focusRow} onClick={() => triggerSelect(root, { entryId: match })}>{t('conv.outline.match')}</Button>
          )}
        </>}
        label={isProcessText(node) ? `${t('conv.exec.note')} · ${label}` : label}
        selected={isSelected}
        current={isActive}
        keyboardTarget={isSelected && keyboardNavigation}
        onToggleBranch={root ? () => { cancelOpeningScroll(); void browser.toggleTurn(root) } : matches === undefined ? toggle : undefined}
        data-outline-idx={idx}
        {...(dataStatus !== undefined ? { 'data-status': dataStatus } : {})}
        className={`conversation-outline-item ${kindCls}`}
        title={title}
        onFocus={focusRow}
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
            if (isCoarseTouchViewport()) popoverContentRef.current?.focus({ preventScroll: true })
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
          {browser.error && <EmptyState compact title={browser.error} action={
            <Button size="xs" variant="inline" onClick={browser.retry}>{t('common.retry')}</Button>
          } />}
          {page?.nextCursor && (
            <Button variant="ghost" size="xs" icon={<HelmxIcon name="arrow-up" size={11} />} disabled={browser.pending}
              className="conversation-outline-earlier-btn" onClick={() => browser.loadPage(page.nextCursor)}>
              {t('conv.outline.loadEarlier')}
            </Button>
          )}
          {browser.pending && <LoadingState />}
          <div ref={listRef} className="helmx-outline-tree" role="tree" aria-label={t('conv.outline.entries')}
            onPointerDown={() => { setKeyboardNavigation(false); cancelOpeningScroll() }} onWheel={cancelOpeningScroll} onTouchMove={cancelOpeningScroll}>
            {rows.length === 0 && !browser.error && !browser.pending ? <EmptyState compact title={t('conv.outline.noMatches')} /> : rows.map(renderNodeRow)}
          </div>
          {page?.newerCursor && (
            <Button variant="ghost" size="xs" icon={<HelmxIcon name="arrow-down" size={11} />} disabled={browser.pending}
              className="conversation-outline-newer-btn" onClick={() => browser.loadPage(page.newerCursor)}>
              {t('conv.outline.loadNewer')}
            </Button>
          )}
        </PopoverContent>
      ) : null}
    </Popover>
  )
}

export interface MarkdownOutlinePopoverProps {
  nodes: readonly OutlineHeadingNode[]
  activeHeadingIndex?: number
  onSelectHeading: (headingIndex: number) => void
  refreshReadingPosition: () => void
}

export function MarkdownOutlinePopover({ nodes, activeHeadingIndex, onSelectHeading, refreshReadingPosition }: MarkdownOutlinePopoverProps) {
  const { t } = useWebLocale()
  return (
    <ConversationOutlinePopover
      nodes={nodes}
      activeNodeKey={activeHeadingIndex === undefined ? undefined : `outline:markdown:${activeHeadingIndex}`}
      searchPlaceholder={t('conv.outline.markdownSearch')}
      accessibilityLabel={t('conv.outline.markdownAccessibility')}
      onOpenChange={(open) => { if (open) refreshReadingPosition() }}
      showModeToggle={false}
      compact
      portalled={false}
      forceMount
      popoverAlign="start"
      onSelectTarget={(target) => { if (target.headingIndex !== undefined) onSelectHeading(target.headingIndex) }}
    />
  )
}
