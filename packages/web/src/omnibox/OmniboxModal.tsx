import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import {
  Button, ConfirmDialog, Dialog, DialogContent, DialogOverlay, DialogPortal,
  DialogTitle, EmptyState, HelmxIcon, IconButton, LoadingState, usePersistedState,
} from '@helmx/ui'
import { StatusCallout } from '../centers/CenterPrimitives.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { isImeComposing } from '../lib/ime.js'
import { paneLabel } from '../shell/pane-actions.js'
import { focusedPaneShortcutScope } from '../lib/pane-shortcuts.js'
import { resolvedTargetForShortcutPanel, resolveFocusedPanel } from '../lib/panel-focus.js'
import { useAuthConnection, useCatalogActions, useConversations, useGroupedUi, useHelmxExternalStore, useLocationTargets, usePlugins } from '../lib/store-context.js'
import { focusVisibleElementInContainer, formatModShortcut, isAltCloseTabKey, isAltShiftActivityKey } from '../shell/shortcuts-model.js'
import { canPreviewOmniboxItem, resolveOmniboxItemDismissAction } from './item-helpers.js'
import { resolveNextOmniboxScope, resolveOmniboxEscapeAction } from './matcher.js'
import { stripOmniboxPrefix } from './omnibox-labels.js'
import { OmniboxFooter, OmniboxHeader, OmniboxPreview, OmniboxScopeBar } from './OmniboxChrome.js'
import { OmniboxItemPreview } from './OmniboxItemPreview.js'
import { OmniboxList } from './OmniboxList.js'
import { getOmniboxQueryHistory } from './query-history.js'
import { resolveOmniboxSurfaceContext } from './surface-protocol.js'
import { OMNIBOX_SCOPES, type DedicatedOmniboxScope, type OmniboxItem, type OmniboxScope } from './types.js'
import { useOmniboxCatalog } from './use-omnibox-catalog.js'
import {
  OMNIBOX_CONTEXT_ONLY_REMOTE_LIMIT, OMNIBOX_DEFAULT_MESSAGES_THRESHOLD,
  OMNIBOX_DEFAULT_PLUGIN_THRESHOLD, OMNIBOX_PRIMARY_PLUGIN_THRESHOLD, useOmniboxSearch,
} from './use-omnibox-search.js'
import { useOmniboxSelection } from './use-omnibox-selection.js'
import { resolveWorkspaceFileSearchProviders } from './workspace-files.js'

type OmniboxVirtualRow =
  | { readonly kind: 'item'; readonly id: string; readonly item: OmniboxItem }
  | { readonly kind: 'view-all'; readonly id: string; readonly scope: DedicatedOmniboxScope }
  | { readonly kind: 'load-more'; readonly id: string }

const isAltLetterKey = (e: React.KeyboardEvent, letter: string): boolean =>
  e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey && (e.code === `Key${letter.toUpperCase()}` || e.key.toLowerCase() === letter)

const isPlainKey = (e: React.KeyboardEvent): boolean => !e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey

function isNarrowOmniboxViewport(): boolean {
  if (typeof window === 'undefined') return false
  if (typeof window.matchMedia === 'function' && window.matchMedia('(max-width: 680px)').matches) return true
  return typeof window.innerWidth === 'number' && window.innerWidth > 0 && window.innerWidth <= 680
}

export interface OmniboxModalProps {
  onClose: () => void
  splitMode?: boolean
  initialScope?: OmniboxScope
  searchDebounceMs?: number
  suggestNow?: () => number
}

export function OmniboxModal({ onClose, splitMode = false, initialScope, searchDebounceMs = 200, suggestNow }: OmniboxModalProps) {
  const { locale, t } = useWebLocale()
  const { authenticated } = useAuthConnection()
  const { primaryTarget, rightTarget, rightOpen, focusedPanel } = useLocationTargets()
  const store = useHelmxExternalStore()
  const paneTarget = store ? focusedPaneShortcutScope(store)?.target : undefined
  const conversations = useConversations()
  const plugins = usePlugins()
  const groupedUi = useGroupedUi()
  const catalogActions = useCatalogActions(authenticated)
  const homeScope: OmniboxScope = initialScope ?? 'all'
  const openedForActivity = homeScope === 'activity'

  const [scope, setScope] = useState<OmniboxScope>(homeScope)
  const [contextOnly, setContextOnly] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const [activityPreviewPref, setActivityPreviewPref] = usePersistedState<boolean>('omnibox-activity-preview', true, {
    tier: 'local', parse: (raw) => (typeof raw === 'boolean' ? raw : undefined),
  })
  const [itemPreviewOpen, setItemPreviewOpenState] = useState<boolean>(() => openedForActivity && !isNarrowOmniboxViewport() && activityPreviewPref)
  const [renamingItemId, setRenamingItemId] = useState<string | null>(null)
  const [inputEl, setInputEl] = useState<HTMLInputElement | null>(null)
  const [modalEl, setModalEl] = useState<HTMLDivElement | null>(null)

  const prevInitialScopeRef = useRef(initialScope)
  useEffect(() => {
    const prev = prevInitialScopeRef.current
    prevInitialScopeRef.current = initialScope
    if (initialScope !== undefined && initialScope !== prev) {
      setScope(initialScope)
      if (initialScope === 'activity' && !isNarrowOmniboxViewport()) setItemPreviewOpenState(activityPreviewPref)
    }
  }, [initialScope, activityPreviewPref])

  const listboxId = useId()
  const inputRef = useRef<HTMLInputElement | null>(null)
  const feedbackActionRef = useRef<HTMLButtonElement | null>(null)
  const activityActionRef = useRef<HTMLButtonElement | null>(null)
  const previewRef = useRef<HTMLDivElement | null>(null)
  const historyIdxRef = useRef(-1)
  const draftBeforeHistoryRef = useRef('')
  const attachInputRef = useCallback((el: HTMLInputElement | null) => { inputRef.current = el; setInputEl(el) }, [])
  const attachModalRef = useCallback((el: HTMLDivElement | null) => { setModalEl(el) }, [])

  useEffect(() => { inputEl?.focus() }, [inputEl])
  useEffect(() => {
    const vv = modalEl && typeof window !== 'undefined' ? window.visualViewport : null
    if (!modalEl || !vv) return
    const sync = () => modalEl.style.setProperty('--palette-vvh', `${Math.round(vv.height)}px`)
    sync()
    vv.addEventListener('resize', sync)
    vv.addEventListener('scroll', sync)
    return () => { vv.removeEventListener('resize', sync); vv.removeEventListener('scroll', sync); modalEl.style.removeProperty('--palette-vvh') }
  }, [modalEl])

  const { activeConversation, activeConversationId, activeWorkspaceKey, activeSurface } = useMemo(() => {
    const panel = paneTarget ? 'primary' : resolveFocusedPanel(focusedPanel ?? 'primary', rightOpen)
    const activeTarget = resolvedTargetForShortcutPanel(primaryTarget, rightTarget, panel, rightOpen, paneTarget)
    const frame = paneTarget ?? activeTarget
    const activeConv = frame.kind === 'conversation' ? conversations.find((c) => c.id === frame.conversationId) : undefined
    return {
      activeConversation: activeConv,
      activeConversationId: frame.kind === 'conversation' ? frame.conversationId : undefined,
      activeWorkspaceKey: activeConv ? `${activeConv.id}:${activeConv.nodeId ?? ''}:${activeConv.cwd}` : '',
      activeSurface: resolveOmniboxSurfaceContext(activeTarget, activeConv),
    }
  }, [focusedPanel, primaryTarget, rightTarget, rightOpen, paneTarget, conversations])

  const workspaceFileProviders = useMemo(
    () => resolveWorkspaceFileSearchProviders({ composerCompleters: groupedUi.composerCompleters, plugins, actions: catalogActions, activeConversation }),
    [groupedUi.composerCompleters, plugins, catalogActions, activeConversation],
  )
  const enabledPluginsKey = useMemo(() => plugins.filter((p) => p.enabled).map((p) => p.id).sort().join(','), [plugins])

  const search = useOmniboxSearch({
    inputEl, searchDebounceMs, locale, conversationId: activeConversationId, workspaceKey: activeWorkspaceKey,
    workspaceFileProviders, authenticated, surface: activeSurface, contextOnly, expanded, enabledPluginsKey,
    ...(suggestNow !== undefined ? { suggestNow } : {}),
  })
  const { setQuery } = search

  const catalog = useOmniboxCatalog({
    onClose, query: search.query, scope, contextOnly, expanded,
    asyncMessages: search.messages, asyncPluginHits: search.pluginItems,
    asyncWorkspaceFiles: search.workspaceFiles, asyncSuggestHits: search.suggestItems,
  })
  const {
    activeSurfaceSpec, parsed, effectiveScope, effectiveContextOnly, sections, rows, scopeCounts,
    scopedPluginCommands, previewCmd, setPreviewCmd, pendingConfirmAction, confirmActionPending,
    confirmPendingAction, cancelPendingAction, close, invokePluginCommand, executeItem: rawExecuteItem,
  } = catalog

  const executeItem = useCallback(
    (item: OmniboxItem, options?: { forceSplit?: boolean; secondary?: boolean }) =>
      rawExecuteItem(item, { ...options, forceSplit: splitMode || options?.forceSplit === true }),
    [rawExecuteItem, splitMode],
  )

  const isLocalOnlyScope = effectiveScope === 'tabs' || effectiveScope === 'activity'
  const remoteQuery = parsed.exactConversationId !== null ? '' : parsed.searchText
  const isSearchPending = !isLocalOnlyScope && remoteQuery !== '' && (search.isComposing || search.searching || !search.settledForCurrentSearch)
  const settledCurrentQuery = remoteQuery !== '' && search.settledForCurrentSearch
  const isActivityDesktopSession = openedForActivity && !isNarrowOmniboxViewport()

  const setItemPreviewOpen = useCallback((next: boolean | ((prev: boolean) => boolean)) => {
    setItemPreviewOpenState((prev) => {
      const resolved = typeof next === 'function' ? next(prev) : next
      if (isActivityDesktopSession) setActivityPreviewPref(resolved)
      return resolved
    })
  }, [isActivityDesktopSession, setActivityPreviewPref])

  const previewMatchingCommand = useMemo(
    () => (previewCmd ? scopedPluginCommands.find((c) => c.pluginId === previewCmd.pluginId && c.spec.id === previewCmd.spec.id) : undefined),
    [previewCmd, scopedPluginCommands],
  )

  const canLoadMoreRemote = useMemo(() => {
    if (expanded || (effectiveScope === 'all' && !effectiveContextOnly) || isLocalOnlyScope || remoteQuery === '' || !search.settledForCurrentSearch || search.requestFailed) return false
    const msgThreshold = effectiveContextOnly ? OMNIBOX_CONTEXT_ONLY_REMOTE_LIMIT : OMNIBOX_DEFAULT_MESSAGES_THRESHOLD
    if ((effectiveScope === 'conversations' || effectiveContextOnly) && search.messages.length >= msgThreshold) return true
    if (effectiveScope === 'pages' || effectiveScope === 'commands' || effectiveContextOnly) {
      const byPlugin = new Map<string, { count: number; primary: boolean }>()
      for (const h of search.pluginItems) {
        const prev = byPlugin.get(h.pluginId)
        byPlugin.set(h.pluginId, { count: (prev?.count ?? 0) + 1, primary: prev?.primary === true || h.contextMatch === 'primary' })
      }
      for (const { count, primary } of byPlugin.values()) {
        if (count >= (effectiveContextOnly ? OMNIBOX_CONTEXT_ONLY_REMOTE_LIMIT : primary ? OMNIBOX_PRIMARY_PLUGIN_THRESHOLD : OMNIBOX_DEFAULT_PLUGIN_THRESHOLD)) return true
      }
    }
    return false
  }, [expanded, effectiveScope, effectiveContextOnly, isLocalOnlyScope, remoteQuery, search.settledForCurrentSearch, search.requestFailed, search.messages.length, search.pluginItems])

  const showLoadMore = !expanded && (effectiveScope !== 'all' || effectiveContextOnly) && (catalog.hasMoreLocal || canLoadMoreRemote)

  const virtualRows = useMemo<OmniboxVirtualRow[]>(() => {
    const out: OmniboxVirtualRow[] = []
    for (const s of sections) {
      for (const item of s.items) out.push({ kind: 'item', id: item.id, item })
      if (s.viewAllScope !== undefined) out.push({ kind: 'view-all', id: `omnibox:view-all:${s.sectionId ?? s.key}`, scope: s.viewAllScope })
    }
    if (showLoadMore) out.push({ kind: 'load-more', id: 'omnibox:load-more' })
    return out
  }, [sections, showLoadMore])

  const selection = useOmniboxSelection(virtualRows, {
    query: parsed.searchText, scope: effectiveScope, contextOnly: effectiveContextOnly,
    isSearchPending, pinSelection: itemPreviewOpen && previewCmd === null,
  })
  const { selectedIdx, rowIndexById, listRef, resetSelection, selectRowId, moveSelection, stepSelection, jumpToBoundary, handleRowPointerHover } = selection

  const prevPreviewCmdRef = useRef(previewCmd)
  useEffect(() => {
    const prev = prevPreviewCmdRef.current
    prevPreviewCmdRef.current = previewCmd
    if (previewCmd !== null && prev !== previewCmd && previewRef.current !== null) focusVisibleElementInContainer(previewRef.current)
  }, [previewCmd])

  const handleQueryChange = useCallback((next: string) => {
    historyIdxRef.current = -1; setExpanded(false); setRenamingItemId(null); setQuery(next); resetSelection()
  }, [setQuery, resetSelection])

  const stripPrefixAndFocus = useCallback((stripPrefix: boolean) => {
    setExpanded(false); setRenamingItemId(null)
    if (stripPrefix && parsed.prefixMode !== null) { historyIdxRef.current = -1; setQuery(stripOmniboxPrefix(search.query)) }
    resetSelection()
    inputRef.current?.focus()
  }, [parsed.prefixMode, resetSelection, search.query, setQuery])

  const handleSelectScope = useCallback((next: OmniboxScope) => { setScope(next); stripPrefixAndFocus(true) }, [stripPrefixAndFocus])
  const handleEnableContextOnly = useCallback(() => { setContextOnly(true); stripPrefixAndFocus(true) }, [stripPrefixAndFocus])
  const handleClearContextOnly = useCallback(() => { setContextOnly(false); stripPrefixAndFocus(false) }, [stripPrefixAndFocus])
  const handleLoadMore = useCallback(() => { setExpanded(true); inputRef.current?.focus() }, [])
  const handleStartRename = useCallback((item: OmniboxItem) => { if (item.conv !== undefined) setRenamingItemId(item.id) }, [])
  const handleCancelRename = useCallback(() => { setRenamingItemId(null); inputRef.current?.focus() }, [])
  const handleCommitRename = useCallback(async (item: OmniboxItem, nextTitle: string): Promise<boolean> => {
    const ok = await catalog.renameConversationFromOmnibox(item, nextTitle)
    if (ok) { setRenamingItemId(null); inputRef.current?.focus() }
    return ok
  }, [catalog])
  const handlePreviewItem = useCallback((item: OmniboxItem) => {
    if (!canPreviewOmniboxItem(item)) return
    setPreviewCmd(null); selectRowId(item.id); setItemPreviewOpen(true)
  }, [selectRowId, setItemPreviewOpen, setPreviewCmd])

  const canFilterToSurface = activeSurfaceSpec.filterable !== false && activeSurfaceSpec.label !== ''
  const runPreviewCommand = useCallback(() => {
    setPreviewCmd(null); close()
    if (previewMatchingCommand !== undefined) invokePluginCommand(previewMatchingCommand)
  }, [close, invokePluginCommand, previewMatchingCommand, setPreviewCmd])

  const selectedVirtualRow = selectedIdx >= 0 ? virtualRows[selectedIdx] : undefined
  const selectedRow = selectedVirtualRow?.kind === 'item' ? selectedVirtualRow.item : undefined
  const showItemPreview = itemPreviewOpen && previewCmd === null && selectedRow !== undefined && canPreviewOmniboxItem(selectedRow)

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (search.composingRef.current || isImeComposing(e)) return
    const targetEl = e.target instanceof HTMLElement ? e.target : null
    if (targetEl?.closest('.omnibox-rename-form') !== null) return
    const headerActions = [activityActionRef.current, feedbackActionRef.current].filter((button) => button !== null)
    const actionIndex = headerActions.findIndex((button) => button === targetEl)
    if (actionIndex !== -1) {
      if (e.key === 'Tab' && !e.metaKey && !e.ctrlKey && !e.altKey) {
        const next = e.shiftKey ? (headerActions[actionIndex - 1] ?? inputRef.current) : headerActions[actionIndex + 1]
        if (next) { e.preventDefault(); next.focus() }
      }
      return
    }
    if (headerActions.length > 0 && targetEl === inputRef.current && e.key === 'Tab' && isPlainKey(e)) {
      e.preventDefault(); headerActions[0]?.focus(); return
    }
    const insidePreview = previewCmd !== null && e.target instanceof Node && previewRef.current?.contains(e.target) === true

    if (previewCmd !== null) {
      if (e.key === 'Enter' && !e.altKey && !e.shiftKey) {
        const isMod = e.metaKey || e.ctrlKey
        const isInnerInteractive = !isMod && insidePreview && targetEl !== null && targetEl !== previewRef.current &&
          targetEl.closest('button, a[href], input, textarea, select, [contenteditable="true"], [role="button"]') !== null
        if (isInnerInteractive) return
        e.preventDefault()
        if (previewCmd.spec.actionId !== undefined && previewMatchingCommand !== undefined) runPreviewCommand()
        return
      }
      if (insidePreview) return
    }

    if (isAltLetterKey(e, 'c') && canFilterToSurface) { e.preventDefault(); if (contextOnly) handleClearContextOnly(); else handleEnableContextOnly(); return }
    if (isAltLetterKey(e, 'p')) { e.preventDefault(); if (selectedRow && canPreviewOmniboxItem(selectedRow)) { setPreviewCmd(null); setItemPreviewOpen((p) => !p) }; return }
    if ((e.key === 'F2' && isPlainKey(e)) || isAltLetterKey(e, 'r')) { if (selectedRow?.conv) { e.preventDefault(); handleStartRename(selectedRow) }; return }
    if (isAltShiftActivityKey(e)) { e.preventDefault(); if (effectiveScope === 'activity') close(); else { setPreviewCmd(null); handleSelectScope('activity') }; return }
    if (isAltLetterKey(e, 'm')) { e.preventDefault(); if (selectedRow && resolveOmniboxItemDismissAction(selectedRow)) void catalog.dismissItemIndicatorFromOmnibox(selectedRow); return }
    if (isAltCloseTabKey(e)) { e.preventDefault(); if (selectedRow?.workspaceTabClosable && selectedRow.workspaceTabKey) catalog.closeWorkspaceTabFromOmnibox(selectedRow.workspaceTabKey); return }
    if (e.key === 'Backspace' && !e.metaKey && !e.ctrlKey && !e.altKey && search.query === '' && contextOnly) { e.preventDefault(); handleClearContextOnly(); return }
    if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && isPlainKey(e) && search.query === '' && previewCmd === null) {
      e.preventDefault(); handleSelectScope(resolveNextOmniboxScope(effectiveScope, e.key === 'ArrowRight' ? 1 : -1)); return
    }
    if (e.key === 'Tab' && !e.metaKey && !e.ctrlKey && !e.altKey) {
      e.preventDefault(); handleSelectScope(resolveNextOmniboxScope(effectiveScope, e.shiftKey ? -1 : 1)); return
    }
    if (e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      const history = getOmniboxQueryHistory()
      if (!history.length) return
      e.preventDefault()
      if (e.key === 'ArrowUp') {
        if (historyIdxRef.current === -1) { draftBeforeHistoryRef.current = search.query; historyIdxRef.current = 0 }
        else historyIdxRef.current = Math.min(history.length - 1, historyIdxRef.current + 1)
        setExpanded(false); setQuery(history[historyIdxRef.current]!); resetSelection()
      } else if (historyIdxRef.current !== -1) {
        const nextQuery = historyIdxRef.current === 0 ? draftBeforeHistoryRef.current : history[historyIdxRef.current - 1]!
        historyIdxRef.current -= 1
        setExpanded(false); setQuery(nextQuery); resetSelection()
      }
      return
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); moveSelection(e.key === 'ArrowDown' ? 1 : -1) }
    else if ((e.key === 'PageDown' || e.key === 'PageUp') && isPlainKey(e) && virtualRows.length > 0) { e.preventDefault(); stepSelection(e.key === 'PageDown' ? 6 : -6) }
    else if ((e.key === 'Home' || e.key === 'End') && isPlainKey(e) && virtualRows.length > 0) { e.preventDefault(); jumpToBoundary(e.key === 'Home' ? 'start' : 'end') }
    else if (e.key === 'Enter') {
      e.preventDefault()
      if (!selectedVirtualRow) return
      if (selectedVirtualRow.kind === 'view-all') { handleSelectScope(selectedVirtualRow.scope); return }
      if (selectedVirtualRow.kind === 'load-more') { handleLoadMore(); return }
      const row = selectedVirtualRow.item
      executeItem(row, {
        forceSplit: (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey,
        secondary: e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey && row.secondaryAction !== undefined,
      })
    }
  }

  const handleEscapeKeyDown = (event: KeyboardEvent) => {
    const action = resolveOmniboxEscapeAction({
      isComposing: search.composingRef.current || isImeComposing(event),
      isRenaming: renamingItemId !== null,
      hasPreview: previewCmd !== null || (showItemPreview && !isActivityDesktopSession),
      query: search.query, contextOnly, scope, homeScope,
    })
    if (action === 'close-modal') return
    event.preventDefault()
    if (action === 'cancel-rename') handleCancelRename()
    else if (action === 'close-preview') { setPreviewCmd(null); setItemPreviewOpen(false); inputRef.current?.focus() }
    else if (action === 'clear-query') { handleQueryChange(''); inputRef.current?.focus() }
    else if (action === 'clear-context-only') handleClearContextOnly()
    else if (action === 'reset-scope') { setScope(homeScope); setExpanded(false); resetSelection(); inputRef.current?.focus() }
  }

  const isEmptyQuery = parsed.trimmed === ''
  const degradedMessages: string[] = []
  if (!isLocalOnlyScope) {
    if (isEmptyQuery) {
      if (search.suggestFailed) degradedMessages.push(t('modals.omnibox.suggestFailed'))
      else if (search.suggestFailedPlugins.length > 0) degradedMessages.push(t('modals.omnibox.failedPlugins', { plugins: search.suggestFailedPlugins.join(', ') }))
    } else if (settledCurrentQuery && search.requestFailed) {
      degradedMessages.push(t('modals.omnibox.searchFailed'))
    } else if (settledCurrentQuery) {
      if (search.messagesUnavailable) degradedMessages.push(t('modals.palette.searchUnavailable'))
      if (search.workspaceFilesUnavailable) degradedMessages.push(t('modals.omnibox.workspaceFilesUnavailable'))
      if (search.failedPlugins.length > 0) degradedMessages.push(t('modals.omnibox.failedPlugins', { plugins: search.failedPlugins.join(', ') }))
    }
  }

  const canPreviewSelected = selectedRow !== undefined && canPreviewOmniboxItem(selectedRow)
  const selectedDismissAction = resolveOmniboxItemDismissAction(selectedRow)
  const emptyTitle = effectiveContextOnly
    ? (degradedMessages[0] ?? t('modals.omnibox.emptyContextHint', { label: activeSurfaceSpec.label }))
    : parsed.searchText === '' ? t('modals.palette.emptyHint') : (degradedMessages[0] ?? t('modals.palette.noResults'))

  return (
    <>
      <Dialog open={pendingConfirmAction === null} onOpenChange={(open) => { if (!open && pendingConfirmAction === null) close() }}>
        <DialogPortal>
          <DialogOverlay className="helmx-modal-backdrop palette-backdrop">
            <DialogContent
              ref={attachModalRef}
              className={`helmx-modal palette-modal${showItemPreview ? ' has-item-preview' : ''}`}
              aria-label={t('modals.palette.dialogTitle')}
              onKeyDown={onKeyDown}
              onOpenAutoFocus={(event) => { event.preventDefault(); inputRef.current?.focus({ preventScroll: true }) }}
              onEscapeKeyDown={handleEscapeKeyDown}
              onCloseAutoFocus={catalog.handleCloseAutoFocus}
            >
              <DialogTitle className="helmx-sr-only">{t('modals.palette.dialogTitle')}</DialogTitle>
              <OmniboxHeader
                query={search.query} onQueryChange={handleQueryChange}
                searching={!isLocalOnlyScope && (search.searching || (isEmptyQuery && search.suggestLoading))}
                listboxId={listboxId} ariaExpanded={rows.length > 0}
                activeDescendantId={selectedVirtualRow ? `${listboxId}-opt-${selectedIdx}` : undefined}
                attachInputRef={attachInputRef} onCleared={() => { resetSelection(); inputRef.current?.focus() }}
                contextOnly={contextOnly} contextSuspended={contextOnly && parsed.prefixMode !== null}
                surfaceLabel={activeSurfaceSpec.label}
                {...(activeSurfaceSpec.icon !== undefined ? { surfaceIcon: activeSurfaceSpec.icon } : {})}
                onClearContextOnly={handleClearContextOnly} splitMode={splitMode} effectiveScope={effectiveScope}
              />

              <OmniboxScopeBar
                effectiveScope={effectiveScope} scopeCounts={scopeCounts} visibleScopes={OMNIBOX_SCOPES}
                activityHighestTone={catalog.activityHighestTone} onSelectScope={handleSelectScope}
                contextOnly={contextOnly} canFilterToSurface={activeSurfaceSpec.filterable !== false}
                surfaceLabel={activeSurfaceSpec.label}
                {...(activeSurfaceSpec.icon !== undefined ? { surfaceIcon: activeSurfaceSpec.icon } : {})}
                onEnableContextOnly={handleEnableContextOnly} itemPreviewOpen={showItemPreview}
                canPreview={canPreviewSelected}
                onToggleItemPreview={() => { setPreviewCmd(null); setItemPreviewOpen((prev) => !prev) }}
                activityAction={effectiveScope === 'activity' && catalog.tileActivity && (
                  <IconButton ref={activityActionRef} size="xs" icon="layout-grid" label={paneLabel(locale, 'tileActivity')} title={paneLabel(locale, 'tileActivity')} onClick={catalog.tileActivity} />
                )}
              />

              {catalog.feedback && (
                <div className="palette-status-notice">
                  <StatusCallout
                    tone={catalog.feedback.level === 'error' ? 'err' : catalog.feedback.level === 'warning' ? 'warn' : catalog.feedback.level === 'success' ? 'ok' : 'info'}
                    role={catalog.feedback.level === 'error' ? 'alert' : 'status'} breakWord
                    action={catalog.feedback.action && (
                      <Button ref={feedbackActionRef} size="xs" onClick={() => {
                        inputRef.current?.focus()
                        void catalog.runFeedbackAction()
                      }}>{catalog.feedback.action.label}</Button>
                    )}
                  >
                    {catalog.feedback.title}{catalog.feedback.body && <span className="block">{catalog.feedback.body}</span>}
                  </StatusCallout>
                </div>
              )}
              <div className={`omnibox-split-body${showItemPreview ? ' has-preview' : ''}`}>
                <div className="helmx-modal-body palette-body" ref={listRef}>
                  {previewCmd && (
                    <OmniboxPreview
                      pluginId={previewCmd.pluginId} spec={previewCmd.spec} matchingCommand={previewMatchingCommand}
                      conversationId={catalog.activeConversation?.id} locale={locale} t={t} previewRef={previewRef}
                      onRun={runPreviewCommand} onCollapse={() => { setPreviewCmd(null); inputRef.current?.focus() }}
                    />
                  )}
                  {degradedMessages.length > 0 && (
                    <div className="callout callout-warn palette-status-notice" role="status">
                      <HelmxIcon name="alert-triangle" size={13} />
                      <span>{degradedMessages.join(' · ')}</span>
                    </div>
                  )}
                  {rows.length === 0 && (
                    isSearchPending || (!isLocalOnlyScope && isEmptyQuery && search.suggestLoading) ? (
                      <LoadingState label={t('modals.palette.searchingHint')} iconSize={13} className="palette-empty" />
                    ) : effectiveScope === 'activity' ? (
                      <div role="status">
                        {parsed.searchText === '' ? (
                          <EmptyState
                            compact icon="check-circle" className="palette-empty"
                            title={t('shell.activity.emptyTitle')} hint={t('shell.activity.emptyDesc')}
                            action={primaryTarget.kind !== 'overview' ? (
                              <Button type="button" variant="secondary" size="sm" onClick={() => catalog.openDirectoryTarget({ kind: 'overview' })}>
                                {t('shell.activity.openOverview')}
                              </Button>
                            ) : undefined}
                          />
                        ) : <EmptyState compact className="palette-empty" title={t('shell.activity.noMatches')} />}
                      </div>
                    ) : <div role="status"><EmptyState compact className="palette-empty" title={emptyTitle} /></div>
                  )}

                  <OmniboxList
                    listboxId={listboxId} rows={rows} sections={sections} searchText={parsed.searchText}
                    selectedIdx={selectedIdx} renamingItemId={renamingItemId} rowIndexById={rowIndexById}
                    navRowTitle={t('modals.palette.navRowTitle', { modEnter: formatModShortcut('Enter') })}
                    background={catalog.background} t={t} onExecute={executeItem} onPaneAction={catalog.runPaneAction} allowSplit={!catalog.groupActive}
                    onCloseTab={catalog.closeWorkspaceTabFromOmnibox} onPreviewItem={handlePreviewItem}
                    onStartRename={handleStartRename} onCommitRename={handleCommitRename} onCancelRename={handleCancelRename}
                    onToggleArchive={(item) => { void catalog.toggleArchiveConversationFromOmnibox(item) }}
                    onCopyText={catalog.copyTextFromOmnibox}
                    onDismissIndicator={(item) => { void catalog.dismissItemIndicatorFromOmnibox(item) }}
                    onSectionAction={(id) => { if (id === 'mark-all-done-read') void catalog.markAllDoneActivityReadFromOmnibox() }}
                    onOpenDirectory={catalog.openDirectoryTarget} onHover={handleRowPointerHover}
                    onJumpScope={handleSelectScope} onEnableContextOnly={handleEnableContextOnly}
                    showLoadMore={showLoadMore} onLoadMore={handleLoadMore}
                  />
                </div>

                {showItemPreview && (
                  <OmniboxItemPreview
                    key={selectedRow.id} item={selectedRow} searchText={parsed.searchText} t={t} allowSplit={!catalog.groupActive}
                    onClose={() => { setItemPreviewOpen(false); inputRef.current?.focus() }}
                    onExecute={executeItem}
                    onStartRename={(item) => { if (!isActivityDesktopSession) setItemPreviewOpenState(false); handleStartRename(item) }}
                    onToggleArchive={(item) => { void catalog.toggleArchiveConversationFromOmnibox(item) }}
                    onCloseTab={catalog.closeWorkspaceTabFromOmnibox} onCopyText={catalog.copyTextFromOmnibox}
                    onDismissIndicator={(item) => { void catalog.dismissItemIndicatorFromOmnibox(item) }}
                  />
                )}
              </div>

              <OmniboxFooter
                secondaryActionLabel={selectedRow?.secondaryAction?.label}
                dismissIndicatorLabel={selectedDismissAction !== null ? t(selectedDismissAction.footerKey) : undefined}
                canCloseTab={selectedRow?.workspaceTabClosable === true}
                allowSplit={!catalog.groupActive}
                canPreview={canPreviewSelected}
                canRename={selectedRow?.conv !== undefined}
                canArrowSwitchScope={search.query === '' && previewCmd === null}
                canRecallQuery={search.query === '' && getOmniboxQueryHistory().length > 0}
                onOpenShortcuts={catalog.openShortcutsModal}
              />
            </DialogContent>
          </DialogOverlay>
        </DialogPortal>
      </Dialog>

      {pendingConfirmAction?.confirm !== undefined && (
        <ConfirmDialog
          open onOpenChange={(open) => { if (!open) cancelPendingAction() }}
          title={pendingConfirmAction.confirm.title}
          description={pendingConfirmAction.confirm.description}
          confirmText={pendingConfirmAction.confirm.confirmText ?? pendingConfirmAction.confirm.title}
          cancelText={t('common.cancel')}
          danger={pendingConfirmAction.confirm.danger}
          pending={confirmActionPending}
          onConfirm={confirmPendingAction}
          onCancel={cancelPendingAction}
        />
      )}
    </>
  )
}
