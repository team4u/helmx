import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import {
  Button,
  ConfirmDialog,
  Dialog,
  DialogContent,
  DialogOverlay,
  DialogPortal,
  DialogTitle,
  EmptyState,
  HelmxIcon,
  LoadingState,
  usePersistedState,
} from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { isImeComposing } from '../lib/ime.js'
import { activeTargetForPanel, resolveFocusedPanel } from '../lib/panel-focus.js'
import {
  useAuthConnection,
  useCatalogActions,
  useConversations,
  useGroupedUi,
  useLocationTargets,
  usePlugins,
} from '../lib/store-context.js'
import { resolveWorkspaceFileSearchProviders } from './workspace-files.js'
import {
  focusVisibleElementInContainer,
  formatModShortcut,
  isAltCloseTabKey,
  isAltShiftActivityKey,
} from '../shell/shortcuts-model.js'
import { canPreviewOmniboxItem, resolveOmniboxItemDismissAction } from './item-helpers.js'
import { resolveNextOmniboxScope, resolveOmniboxEscapeAction } from './matcher.js'
import { stripOmniboxPrefix } from './omnibox-labels.js'
import {
  OmniboxFooter,
  OmniboxHeader,
  OmniboxPreview,
  OmniboxScopeBar,
} from './OmniboxChrome.js'
import { OmniboxItemPreview } from './OmniboxItemPreview.js'
import { OmniboxList } from './OmniboxList.js'
import { getOmniboxQueryHistory } from './query-history.js'
import { resolveOmniboxSurfaceContext } from './surface-protocol.js'
import { OMNIBOX_SCOPES, type DedicatedOmniboxScope, type OmniboxItem, type OmniboxScope } from './types.js'
import { useOmniboxCatalog } from './use-omnibox-catalog.js'
import {
  OMNIBOX_CONTEXT_ONLY_REMOTE_LIMIT,
  OMNIBOX_DEFAULT_MESSAGES_THRESHOLD,
  OMNIBOX_DEFAULT_PLUGIN_THRESHOLD,
  OMNIBOX_PRIMARY_PLUGIN_THRESHOLD,
  useOmniboxSearch,
} from './use-omnibox-search.js'
import { useOmniboxSelection } from './use-omnibox-selection.js'

type OmniboxVirtualRow =
  | { readonly kind: 'item'; readonly id: string; readonly item: OmniboxItem }
  | { readonly kind: 'view-all'; readonly id: string; readonly scope: DedicatedOmniboxScope }
  | { readonly kind: 'load-more'; readonly id: string }

function isAltContextToggleKey(e: React.KeyboardEvent): boolean {
  return (
    e.altKey &&
    !e.metaKey &&
    !e.ctrlKey &&
    !e.shiftKey &&
    (e.code === 'KeyC' || e.key.toLowerCase() === 'c')
  )
}

function isAltPreviewToggleKey(e: React.KeyboardEvent): boolean {
  return (
    e.altKey &&
    !e.metaKey &&
    !e.ctrlKey &&
    !e.shiftKey &&
    (e.code === 'KeyP' || e.key.toLowerCase() === 'p')
  )
}

function isRenameShortcutKey(e: React.KeyboardEvent): boolean {
  if (e.key === 'F2' && !e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey) return true
  return (
    e.altKey &&
    !e.metaKey &&
    !e.ctrlKey &&
    !e.shiftKey &&
    (e.code === 'KeyR' || e.key.toLowerCase() === 'r')
  )
}

function isAltMarkReadKey(e: React.KeyboardEvent): boolean {
  return (
    e.altKey &&
    !e.metaKey &&
    !e.ctrlKey &&
    !e.shiftKey &&
    (e.code === 'KeyM' || e.key.toLowerCase() === 'm')
  )
}

function isNarrowOmniboxViewport(): boolean {
  if (typeof window === 'undefined') return false
  if (typeof window.matchMedia === 'function' && window.matchMedia('(max-width: 680px)').matches) {
    return true
  }
  return typeof window.innerWidth === 'number' && window.innerWidth > 0 && window.innerWidth <= 680
}

export interface OmniboxModalProps {
  onClose: () => void
  splitMode?: boolean
  initialScope?: OmniboxScope
  searchDebounceMs?: number
  suggestNow?: () => number
}

/**
 * Context-aware Global Omnibox ("Search Everywhere") modal:
 * - Static scope tabs (`All`, conditional `Activity`, `Tabs`, `Conversations`, `Pages & Settings`, `Commands`) cycled via `Tab` / `Shift+Tab`
 * - Removable Context Pill (`contextOnly`) to scope results to the active surface (suspended cleanly by `>` / `#`)
 * - 0ms domain-autonomous local catalog (including Global Activity & open/closed workspace tabs) + 0ms SWR empty-state `/api/omnibox/suggest`
 * - 200ms debounced `/api/omnibox/search` protected by First-Paint Anchor anti-race selection
 * - Single-entity dedup with `Alt+W` in-place tab close, `Alt+Enter` secondary action, `Alt+P` preview, and `Cmd/Ctrl+Enter` split navigation
 */
export function OmniboxModal({
  onClose,
  splitMode = false,
  initialScope,
  searchDebounceMs = 200,
  suggestNow,
}: OmniboxModalProps) {
  const { locale, t } = useWebLocale()
  const { authenticated } = useAuthConnection()
  const { primaryTarget, rightTarget, rightOpen, focusedPanel } = useLocationTargets()
  const conversations = useConversations()
  const plugins = usePlugins()
  const groupedUi = useGroupedUi()
  const catalogActions = useCatalogActions(authenticated)
  const homeScope: OmniboxScope = initialScope ?? 'all'
  const openedForActivity = homeScope === 'activity'
  const [scope, setScope] = useState<OmniboxScope>(homeScope)
  const [contextOnly, setContextOnly] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const [activityPreviewPref, setActivityPreviewPref] = usePersistedState<boolean>(
    'omnibox-activity-preview',
    true,
    {
      tier: 'local',
      parse: (raw) => (typeof raw === 'boolean' ? raw : undefined),
    },
  )
  const [itemPreviewOpen, setItemPreviewOpenState] = useState<boolean>(
    () => openedForActivity && !isNarrowOmniboxViewport() && activityPreviewPref,
  )
  const [renamingItemId, setRenamingItemId] = useState<string | null>(null)
  const [inputEl, setInputEl] = useState<HTMLInputElement | null>(null)
  const [modalEl, setModalEl] = useState<HTMLDivElement | null>(null)

  const prevInitialScopeRef = useRef(initialScope)
  useEffect(() => {
    const prev = prevInitialScopeRef.current
    prevInitialScopeRef.current = initialScope
    if (initialScope !== undefined && initialScope !== prev) {
      setScope(initialScope)
      if (initialScope === 'activity' && !isNarrowOmniboxViewport()) {
        setItemPreviewOpenState(activityPreviewPref)
      }
    }
  }, [initialScope, activityPreviewPref])

  const listboxId = useId()
  const inputRef = useRef<HTMLInputElement | null>(null)
  const previewRef = useRef<HTMLDivElement | null>(null)
  const historyIdxRef = useRef(-1)
  const draftBeforeHistoryRef = useRef('')
  const attachInputRef = useCallback((el: HTMLInputElement | null) => {
    inputRef.current = el
    setInputEl(el)
  }, [])
  const attachModalRef = useCallback((el: HTMLDivElement | null) => {
    setModalEl(el)
  }, [])

  useEffect(() => {
    inputEl?.focus()
  }, [inputEl])

  // Sync mobile soft-keyboard visualViewport height onto `--palette-vvh` so the search bar never gets clipped.
  useEffect(() => {
    if (!modalEl) return
    const vv = typeof window !== 'undefined' ? window.visualViewport : null
    if (!vv) return
    const syncViewportHeight = () => {
      modalEl.style.setProperty('--palette-vvh', `${Math.round(vv.height)}px`)
    }
    syncViewportHeight()
    vv.addEventListener('resize', syncViewportHeight)
    vv.addEventListener('scroll', syncViewportHeight)
    return () => {
      vv.removeEventListener('resize', syncViewportHeight)
      vv.removeEventListener('scroll', syncViewportHeight)
      modalEl.style.removeProperty('--palette-vvh')
    }
  }, [modalEl])

  const { activeConversation, activeConversationId, activeWorkspaceKey, activeSurface } = useMemo(() => {
    const panel = resolveFocusedPanel(focusedPanel ?? 'primary', rightOpen)
    const activeTarget = activeTargetForPanel(primaryTarget, rightTarget, panel, rightOpen)
    const activeConv =
      activeTarget.kind === 'conversation'
        ? conversations.find((c) => c.id === activeTarget.conversationId)
        : undefined
    return {
      activeConversation: activeConv,
      activeConversationId: activeTarget.kind === 'conversation' ? activeTarget.conversationId : undefined,
      activeWorkspaceKey:
        activeConv !== undefined ? `${activeConv.id}:${activeConv.nodeId ?? ''}:${activeConv.cwd}` : '',
      activeSurface: resolveOmniboxSurfaceContext(activeTarget, activeConv),
    }
  }, [focusedPanel, primaryTarget, rightTarget, rightOpen, conversations])

  const workspaceFileProviders = useMemo(
    () =>
      resolveWorkspaceFileSearchProviders({
        composerCompleters: groupedUi.composerCompleters,
        plugins,
        actions: catalogActions,
        activeConversation,
      }),
    [groupedUi.composerCompleters, plugins, catalogActions, activeConversation],
  )
  const enabledPluginsKey = useMemo(
    () =>
      plugins
        .filter((p) => p.enabled)
        .map((p) => p.id)
        .sort()
        .join(','),
    [plugins],
  )

  const search = useOmniboxSearch({
    inputEl,
    searchDebounceMs,
    locale,
    conversationId: activeConversationId,
    workspaceKey: activeWorkspaceKey,
    workspaceFileProviders,
    authenticated,
    surface: activeSurface,
    contextOnly,
    expanded,
    enabledPluginsKey,
    ...(suggestNow !== undefined ? { suggestNow } : {}),
  })
  const { setQuery } = search

  const catalog = useOmniboxCatalog({
    onClose,
    query: search.query,
    scope,
    contextOnly,
    expanded,
    asyncMessages: search.messages,
    asyncPluginHits: search.pluginItems,
    asyncWorkspaceFiles: search.workspaceFiles,
    asyncSuggestHits: search.suggestItems,
  })
  const {
    activeSurfaceSpec,
    parsed,
    effectiveScope,
    effectiveContextOnly,
    sections,
    rows,
    scopeCounts,
    scopedPluginCommands,
    previewCmd,
    setPreviewCmd,
    pendingConfirmAction,
    confirmActionPending,
    confirmPendingAction,
    cancelPendingAction,
    close,
    invokePluginCommand,
    executeItem: rawExecuteItem,
  } = catalog

  const executeItem = useCallback(
    (item: OmniboxItem, options?: { forceSplit?: boolean; secondary?: boolean }) => {
      rawExecuteItem(item, {
        ...options,
        forceSplit: splitMode || options?.forceSplit === true,
      })
    },
    [rawExecuteItem, splitMode],
  )

  const isLocalOnlyScope = effectiveScope === 'tabs' || effectiveScope === 'activity'
  const remoteQuery = parsed.exactConversationId !== null ? '' : parsed.searchText
  const isSearchPending =
    !isLocalOnlyScope &&
    remoteQuery !== '' &&
    (search.isComposing || search.searching || !search.settledForCurrentSearch)
  const settledCurrentQuery = remoteQuery !== '' && search.settledForCurrentSearch

  const isNarrowViewport = isNarrowOmniboxViewport()
  const isActivityDesktopSession = openedForActivity && !isNarrowViewport
  const setItemPreviewOpen = useCallback(
    (next: boolean | ((prev: boolean) => boolean)) => {
      setItemPreviewOpenState((prev) => {
        const resolved = typeof next === 'function' ? next(prev) : next
        if (isActivityDesktopSession) {
          setActivityPreviewPref(resolved)
        }
        return resolved
      })
    },
    [isActivityDesktopSession, setActivityPreviewPref],
  )

  const previewMatchingCommand = useMemo(
    () =>
      previewCmd !== null
        ? scopedPluginCommands.find(
            (c) => c.pluginId === previewCmd.pluginId && c.spec.id === previewCmd.spec.id,
          )
        : undefined,
    [previewCmd, scopedPluginCommands],
  )

  const canLoadMoreRemote = useMemo(() => {
    if (
      expanded ||
      (effectiveScope === 'all' && !effectiveContextOnly) ||
      isLocalOnlyScope ||
      remoteQuery === '' ||
      !search.settledForCurrentSearch ||
      search.requestFailed
    ) {
      return false
    }
    const msgThreshold = effectiveContextOnly
      ? OMNIBOX_CONTEXT_ONLY_REMOTE_LIMIT
      : OMNIBOX_DEFAULT_MESSAGES_THRESHOLD
    if (
      (effectiveScope === 'conversations' || effectiveContextOnly) &&
      search.messages.length >= msgThreshold
    ) {
      return true
    }
    if (effectiveScope === 'pages' || effectiveScope === 'commands' || effectiveContextOnly) {
      const countsByPlugin = new Map<string, { count: number; primary: boolean }>()
      for (const hit of search.pluginItems) {
        const prev = countsByPlugin.get(hit.pluginId)
        countsByPlugin.set(hit.pluginId, {
          count: (prev?.count ?? 0) + 1,
          primary: prev?.primary === true || hit.contextMatch === 'primary',
        })
      }
      for (const { count, primary } of countsByPlugin.values()) {
        const threshold = effectiveContextOnly
          ? OMNIBOX_CONTEXT_ONLY_REMOTE_LIMIT
          : primary
            ? OMNIBOX_PRIMARY_PLUGIN_THRESHOLD
            : OMNIBOX_DEFAULT_PLUGIN_THRESHOLD
        if (count >= threshold) return true
      }
    }
    return false
  }, [
    expanded,
    effectiveScope,
    effectiveContextOnly,
    remoteQuery,
    search.settledForCurrentSearch,
    search.requestFailed,
    search.messages.length,
    search.pluginItems,
  ])

  const showLoadMore =
    !expanded &&
    (effectiveScope !== 'all' || effectiveContextOnly) &&
    (catalog.hasMoreLocal || canLoadMoreRemote)

  const virtualRows = useMemo<OmniboxVirtualRow[]>(() => {
    const out: OmniboxVirtualRow[] = []
    for (const section of sections) {
      for (const item of section.items) {
        out.push({ kind: 'item', id: item.id, item })
      }
      if (section.viewAllScope !== undefined) {
        const sectionKey = section.sectionId ?? section.key
        out.push({
          kind: 'view-all',
          id: `omnibox:view-all:${sectionKey}`,
          scope: section.viewAllScope,
        })
      }
    }
    if (showLoadMore) {
      out.push({ kind: 'load-more', id: 'omnibox:load-more' })
    }
    return out
  }, [sections, showLoadMore])

  const selection = useOmniboxSelection(virtualRows, {
    query: parsed.searchText,
    scope: effectiveScope,
    contextOnly: effectiveContextOnly,
    isSearchPending,
    pinSelection: itemPreviewOpen && previewCmd === null,
  })
  const { selectedIdx, rowIndexById, listRef, resetSelection, selectRowId, moveSelection, stepSelection, jumpToBoundary, handleRowPointerHover } = selection

  const prevPreviewCmdRef = useRef(previewCmd)
  useEffect(() => {
    const prev = prevPreviewCmdRef.current
    prevPreviewCmdRef.current = previewCmd
    if (previewCmd !== null && prev !== previewCmd && previewRef.current !== null) {
      focusVisibleElementInContainer(previewRef.current)
    }
  }, [previewCmd])

  const handleQueryChange = useCallback(
    (next: string) => {
      historyIdxRef.current = -1
      setExpanded(false)
      setRenamingItemId(null)
      setQuery(next)
      resetSelection()
    },
    [setQuery, resetSelection],
  )

  const handleSelectScope = useCallback(
    (nextScope: OmniboxScope) => {
      setScope(nextScope)
      setExpanded(false)
      setRenamingItemId(null)
      if (parsed.prefixMode !== null) {
        historyIdxRef.current = -1
        setQuery(stripOmniboxPrefix(search.query))
      }
      resetSelection()
      inputRef.current?.focus()
    },
    [parsed.prefixMode, resetSelection, search.query, setQuery],
  )

  const handleEnableContextOnly = useCallback(() => {
    setContextOnly(true)
    setExpanded(false)
    setRenamingItemId(null)
    if (parsed.prefixMode !== null) {
      historyIdxRef.current = -1
      setQuery(stripOmniboxPrefix(search.query))
    }
    resetSelection()
    inputRef.current?.focus()
  }, [parsed.prefixMode, resetSelection, search.query, setQuery])

  const handleClearContextOnly = useCallback(() => {
    setContextOnly(false)
    setExpanded(false)
    setRenamingItemId(null)
    resetSelection()
    inputRef.current?.focus()
  }, [resetSelection])

  const handleLoadMore = useCallback(() => {
    setExpanded(true)
    inputRef.current?.focus()
  }, [])

  const handleStartRename = useCallback((item: OmniboxItem) => {
    if (item.conv === undefined) return
    setRenamingItemId(item.id)
  }, [])

  const handleCommitRename = useCallback(
    async (item: OmniboxItem, nextTitle: string): Promise<boolean> => {
      const ok = await catalog.renameConversationFromOmnibox(item, nextTitle)
      if (ok) {
        setRenamingItemId(null)
        inputRef.current?.focus()
      }
      return ok
    },
    [catalog],
  )

  const handleCancelRename = useCallback(() => {
    setRenamingItemId(null)
    inputRef.current?.focus()
  }, [])

  const handlePreviewItem = useCallback((item: OmniboxItem) => {
    if (!canPreviewOmniboxItem(item)) return
    setPreviewCmd(null)
    selectRowId(item.id)
    setItemPreviewOpen(true)
  }, [selectRowId, setItemPreviewOpen, setPreviewCmd])

  const canFilterToSurface = activeSurfaceSpec.filterable !== false && activeSurfaceSpec.label !== ''

  const runPreviewCommand = useCallback(() => {
    setPreviewCmd(null)
    close()
    if (previewMatchingCommand !== undefined) invokePluginCommand(previewMatchingCommand)
  }, [close, invokePluginCommand, previewMatchingCommand])

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (search.composingRef.current || isImeComposing(e)) return
    const targetNode = e.target instanceof Node ? e.target : null
    const targetEl = e.target instanceof HTMLElement ? e.target : null
    if (targetEl?.closest('.omnibox-rename-form') !== null) {
      return
    }
    const insidePreview = previewCmd !== null && targetNode !== null && previewRef.current?.contains(targetNode) === true

    if (previewCmd !== null) {
      if (e.key === 'Enter' && !e.altKey && !e.shiftKey) {
        const isMod = e.metaKey || e.ctrlKey
        if (isMod) {
          e.preventDefault()
          if (previewCmd.spec.actionId !== undefined && previewMatchingCommand !== undefined) {
            runPreviewCommand()
          }
          return
        }
        const targetEl = e.target instanceof HTMLElement ? e.target : null
        const isInnerInteractive =
          insidePreview &&
          targetEl !== null &&
          targetEl !== previewRef.current &&
          targetEl.closest('button, a[href], input, textarea, select, [contenteditable="true"], [role="button"]') !== null
        if (isInnerInteractive) {
          return
        }
        e.preventDefault()
        if (previewCmd.spec.actionId !== undefined && previewMatchingCommand !== undefined) {
          runPreviewCommand()
        }
        return
      }
      if (insidePreview) {
        // Inside the command preview panel, restore standard Tab and arrow/edit behavior.
        return
      }
    }

    if (isAltContextToggleKey(e) && canFilterToSurface) {
      e.preventDefault()
      if (contextOnly) {
        handleClearContextOnly()
      } else {
        handleEnableContextOnly()
      }
      return
    }
    if (isAltPreviewToggleKey(e)) {
      e.preventDefault()
      const selectedVirtual = selectedIdx >= 0 ? virtualRows[selectedIdx] : undefined
      const row = selectedVirtual?.kind === 'item' ? selectedVirtual.item : undefined
      if (row !== undefined && canPreviewOmniboxItem(row)) {
        setPreviewCmd(null)
        setItemPreviewOpen((prev) => !prev)
      }
      return
    }
    if (isRenameShortcutKey(e)) {
      const selectedVirtual = selectedIdx >= 0 ? virtualRows[selectedIdx] : undefined
      const row = selectedVirtual?.kind === 'item' ? selectedVirtual.item : undefined
      if (row?.conv !== undefined) {
        e.preventDefault()
        handleStartRename(row)
      }
      return
    }
    if (isAltShiftActivityKey(e)) {
      e.preventDefault()
      if (effectiveScope === 'activity') {
        onClose()
      } else {
        setPreviewCmd(null)
        handleSelectScope('activity')
      }
      return
    }
    if (isAltMarkReadKey(e)) {
      // Unconditionally suppress macOS Option+M (`µ`) character injection into the search box.
      e.preventDefault()
      const selectedVirtual = selectedIdx >= 0 ? virtualRows[selectedIdx] : undefined
      const row = selectedVirtual?.kind === 'item' ? selectedVirtual.item : undefined
      if (row !== undefined && resolveOmniboxItemDismissAction(row) !== null) {
        void catalog.dismissItemIndicatorFromOmnibox(row)
      }
      return
    }
    if (isAltCloseTabKey(e)) {
      // Unconditionally suppress macOS Option+W (`∑`) character injection into the search box.
      e.preventDefault()
      const selectedVirtual = selectedIdx >= 0 ? virtualRows[selectedIdx] : undefined
      const row = selectedVirtual?.kind === 'item' ? selectedVirtual.item : undefined
      if (row?.workspaceTabClosable === true && row.workspaceTabKey !== undefined) {
        catalog.closeWorkspaceTabFromOmnibox(row.workspaceTabKey)
      }
      return
    }
    if (
      e.key === 'Backspace' &&
      !e.metaKey &&
      !e.ctrlKey &&
      !e.altKey &&
      search.query === '' &&
      contextOnly
    ) {
      e.preventDefault()
      handleClearContextOnly()
      return
    }
    if (
      (e.key === 'ArrowLeft' || e.key === 'ArrowRight') &&
      !e.metaKey &&
      !e.ctrlKey &&
      !e.altKey &&
      !e.shiftKey &&
      search.query === '' &&
      previewCmd === null
    ) {
      e.preventDefault()
      const nextScope = resolveNextOmniboxScope(effectiveScope, e.key === 'ArrowRight' ? 1 : -1)
      handleSelectScope(nextScope)
      return
    }
    if (e.key === 'Tab' && !e.metaKey && !e.ctrlKey && !e.altKey) {
      e.preventDefault()
      const nextScope = resolveNextOmniboxScope(effectiveScope, e.shiftKey ? -1 : 1)
      handleSelectScope(nextScope)
      return
    }
    if (
      e.altKey &&
      !e.metaKey &&
      !e.ctrlKey &&
      !e.shiftKey &&
      (e.key === 'ArrowUp' || e.key === 'ArrowDown')
    ) {
      const history = getOmniboxQueryHistory()
      if (history.length === 0) return
      e.preventDefault()
      if (e.key === 'ArrowUp') {
        if (historyIdxRef.current === -1) {
          draftBeforeHistoryRef.current = search.query
          historyIdxRef.current = 0
        } else {
          historyIdxRef.current = Math.min(history.length - 1, historyIdxRef.current + 1)
        }
        setExpanded(false)
        setQuery(history[historyIdxRef.current]!)
        resetSelection()
      } else if (historyIdxRef.current !== -1) {
        if (historyIdxRef.current === 0) {
          historyIdxRef.current = -1
          setExpanded(false)
          setQuery(draftBeforeHistoryRef.current)
          resetSelection()
        } else {
          historyIdxRef.current -= 1
          setExpanded(false)
          setQuery(history[historyIdxRef.current]!)
          resetSelection()
        }
      }
      return
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      moveSelection(1)
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      moveSelection(-1)
    } else if (e.key === 'PageDown' && !e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
      if (virtualRows.length === 0) return
      e.preventDefault()
      stepSelection(6)
    } else if (e.key === 'PageUp' && !e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
      if (virtualRows.length === 0) return
      e.preventDefault()
      stepSelection(-6)
    } else if ((e.key === 'Home' || e.key === 'End') && !e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
      if (virtualRows.length === 0) return
      e.preventDefault()
      jumpToBoundary(e.key === 'Home' ? 'start' : 'end')
    } else if (e.key === 'Enter') {
      e.preventDefault()
      const virtualRow = selectedIdx >= 0 ? virtualRows[selectedIdx] : undefined
      if (virtualRow === undefined) return
      if (virtualRow.kind === 'view-all') {
        handleSelectScope(virtualRow.scope)
        return
      }
      if (virtualRow.kind === 'load-more') {
        handleLoadMore()
        return
      }
      const row = virtualRow.item
      const secondary = e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey && row.secondaryAction !== undefined
      const forceSplit = (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey
      executeItem(row, { forceSplit, secondary })
    }
  }

  const selectedVirtualRow = selectedIdx >= 0 ? virtualRows[selectedIdx] : undefined
  const selectedRow = selectedVirtualRow?.kind === 'item' ? selectedVirtualRow.item : undefined
  const showItemPreview = itemPreviewOpen && previewCmd === null && selectedRow !== undefined && canPreviewOmniboxItem(selectedRow)

  const handleEscapeKeyDown = (event: KeyboardEvent) => {
    const hasDismissiblePreview =
      previewCmd !== null || (showItemPreview && !isActivityDesktopSession)
    const action = resolveOmniboxEscapeAction({
      isComposing: search.composingRef.current || isImeComposing(event),
      isRenaming: renamingItemId !== null,
      hasPreview: hasDismissiblePreview,
      query: search.query,
      contextOnly,
      scope,
      homeScope,
    })
    if (action === 'ignore-ime') {
      event.preventDefault()
      return
    }
    if (action === 'cancel-rename') {
      event.preventDefault()
      handleCancelRename()
      return
    }
    if (action === 'close-preview') {
      event.preventDefault()
      setPreviewCmd(null)
      setItemPreviewOpen(false)
      inputRef.current?.focus()
      return
    }
    if (action === 'clear-query') {
      event.preventDefault()
      handleQueryChange('')
      inputRef.current?.focus()
      return
    }
    if (action === 'clear-context-only') {
      event.preventDefault()
      handleClearContextOnly()
      return
    }
    if (action === 'reset-scope') {
      event.preventDefault()
      setScope(homeScope)
      setExpanded(false)
      resetSelection()
      inputRef.current?.focus()
    }
  }

  const isEmptyQuery = parsed.trimmed === ''
  const degradedMessages: string[] = []
  if (!isLocalOnlyScope) {
    if (isEmptyQuery) {
      if (search.suggestFailed) {
        degradedMessages.push(t('modals.omnibox.suggestFailed'))
      } else if (search.suggestFailedPlugins.length > 0) {
        degradedMessages.push(
          t('modals.omnibox.failedPlugins', { plugins: search.suggestFailedPlugins.join(', ') }),
        )
      }
    } else if (settledCurrentQuery && search.requestFailed) {
      degradedMessages.push(t('modals.omnibox.searchFailed'))
    } else if (settledCurrentQuery) {
      if (search.messagesUnavailable) {
        degradedMessages.push(t('modals.palette.searchUnavailable'))
      }
      if (search.workspaceFilesUnavailable) {
        degradedMessages.push(t('modals.omnibox.workspaceFilesUnavailable'))
      }
      if (search.failedPlugins.length > 0) {
        degradedMessages.push(t('modals.omnibox.failedPlugins', { plugins: search.failedPlugins.join(', ') }))
      }
    }
  }

  const canRecallQuery = search.query === '' && getOmniboxQueryHistory().length > 0

  const activeDescendantId =
    selectedVirtualRow !== undefined ? `${listboxId}-opt-${selectedIdx}` : undefined
  const contextSuspended = contextOnly && parsed.prefixMode !== null
  const isBusy =
    !isLocalOnlyScope && (search.searching || (isEmptyQuery && search.suggestLoading))
  const canPreviewSelected = selectedRow !== undefined && canPreviewOmniboxItem(selectedRow)
  const canRenameSelected = selectedRow?.conv !== undefined
  const selectedDismissAction = resolveOmniboxItemDismissAction(selectedRow)

  return (
    <>
      <Dialog
        open={pendingConfirmAction === null}
        onOpenChange={(open) => {
          if (!open && pendingConfirmAction === null) onClose()
        }}
      >
      <DialogPortal>
        <DialogOverlay className="helmx-modal-backdrop palette-backdrop">
          <DialogContent
            ref={attachModalRef}
            className={`helmx-modal palette-modal${showItemPreview ? ' has-item-preview' : ''}`}
            aria-label={t('modals.palette.dialogTitle')}
            onKeyDown={onKeyDown}
            onOpenAutoFocus={(event) => {
              event.preventDefault()
              inputRef.current?.focus({ preventScroll: true })
            }}
            onEscapeKeyDown={handleEscapeKeyDown}
            onCloseAutoFocus={catalog.handleCloseAutoFocus}
          >
            <DialogTitle className="helmx-sr-only">{t('modals.palette.dialogTitle')}</DialogTitle>
            <OmniboxHeader
              query={search.query}
              onQueryChange={handleQueryChange}
              searching={isBusy}
              listboxId={listboxId}
              ariaExpanded={rows.length > 0}
              activeDescendantId={activeDescendantId}
              attachInputRef={attachInputRef}
              onCleared={() => {
                resetSelection()
                inputRef.current?.focus()
              }}
              contextOnly={contextOnly}
              contextSuspended={contextSuspended}
              surfaceLabel={activeSurfaceSpec.label}
              {...(activeSurfaceSpec.icon !== undefined ? { surfaceIcon: activeSurfaceSpec.icon } : {})}
              onClearContextOnly={handleClearContextOnly}
              splitMode={splitMode}
              effectiveScope={effectiveScope}
            />

            <OmniboxScopeBar
              effectiveScope={effectiveScope}
              scopeCounts={scopeCounts}
              visibleScopes={OMNIBOX_SCOPES}
              activityHighestTone={catalog.activityHighestTone}
              onSelectScope={handleSelectScope}
              contextOnly={contextOnly}
              canFilterToSurface={activeSurfaceSpec.filterable !== false}
              surfaceLabel={activeSurfaceSpec.label}
              {...(activeSurfaceSpec.icon !== undefined ? { surfaceIcon: activeSurfaceSpec.icon } : {})}
              onEnableContextOnly={handleEnableContextOnly}
              itemPreviewOpen={showItemPreview}
              canPreview={canPreviewSelected}
              onToggleItemPreview={() => {
                setPreviewCmd(null)
                setItemPreviewOpen((prev) => !prev)
              }}
            />

            <div className={`omnibox-split-body${showItemPreview ? ' has-preview' : ''}`}>
              <div className="helmx-modal-body palette-body" ref={listRef}>
                {previewCmd && (
                  <OmniboxPreview
                    pluginId={previewCmd.pluginId}
                    spec={previewCmd.spec}
                    matchingCommand={previewMatchingCommand}
                    conversationId={catalog.activeConversation?.id}
                    locale={locale}
                    t={t}
                    previewRef={previewRef}
                    onRun={runPreviewCommand}
                    onCollapse={() => {
                      setPreviewCmd(null)
                      inputRef.current?.focus()
                    }}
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
                    <LoadingState
                      label={t('modals.palette.searchingHint')}
                      iconSize={13}
                      className="palette-empty"
                    />
                  ) : effectiveScope === 'activity' ? (
                    <div role="status">
                      {parsed.searchText === '' ? (
                        <EmptyState
                          compact
                          icon="check-circle"
                          className="palette-empty"
                          title={t('shell.activity.emptyTitle')}
                          hint={t('shell.activity.emptyDesc')}
                          action={
                            primaryTarget.kind !== 'overview' ? (
                              <Button
                                type="button"
                                variant="secondary"
                                size="sm"
                                onClick={() => catalog.openDirectoryTarget({ kind: 'overview' })}
                              >
                                {t('shell.activity.openOverview')}
                              </Button>
                            ) : undefined
                          }
                        />
                      ) : (
                        <EmptyState
                          compact
                          className="palette-empty"
                          title={t('shell.activity.noMatches')}
                        />
                      )}
                    </div>
                  ) : (
                    <div role="status">
                      <EmptyState
                        compact
                        className="palette-empty"
                        title={
                          effectiveContextOnly
                            ? degradedMessages.length > 0
                              ? degradedMessages[0]!
                              : t('modals.omnibox.emptyContextHint', { label: activeSurfaceSpec.label })
                            : parsed.searchText === ''
                              ? t('modals.palette.emptyHint')
                              : degradedMessages.length > 0
                                ? degradedMessages[0]!
                                : t('modals.palette.noResults')
                        }
                      />
                    </div>
                  )
                )}

                <OmniboxList
                  listboxId={listboxId}
                  rows={rows}
                  sections={sections}
                  searchText={parsed.searchText}
                  selectedIdx={selectedIdx}
                  renamingItemId={renamingItemId}
                  rowIndexById={rowIndexById}
                  navRowTitle={t('modals.palette.navRowTitle', { modEnter: formatModShortcut('Enter') })}
                  background={catalog.background}
                  t={t}
                  onExecute={executeItem}
                  onCloseTab={catalog.closeWorkspaceTabFromOmnibox}
                  onPreviewItem={handlePreviewItem}
                  onStartRename={handleStartRename}
                  onCommitRename={handleCommitRename}
                  onCancelRename={handleCancelRename}
                  onToggleArchive={(item) => {
                    void catalog.toggleArchiveConversationFromOmnibox(item)
                  }}
                  onCopyText={catalog.copyTextFromOmnibox}
                  onDismissIndicator={(item) => {
                    void catalog.dismissItemIndicatorFromOmnibox(item)
                  }}
                  onSectionAction={(actionId) => {
                    if (actionId === 'mark-all-done-read') {
                      void catalog.markAllDoneActivityReadFromOmnibox()
                    }
                  }}
                  onOpenDirectory={catalog.openDirectoryTarget}
                  onHover={handleRowPointerHover}
                  onJumpScope={handleSelectScope}
                  onEnableContextOnly={handleEnableContextOnly}
                  showLoadMore={showLoadMore}
                  onLoadMore={handleLoadMore}
                />
              </div>

              {showItemPreview && (
                <OmniboxItemPreview
                  key={selectedRow.id}
                  item={selectedRow}
                  searchText={parsed.searchText}
                  t={t}
                  onClose={() => {
                    setItemPreviewOpen(false)
                    inputRef.current?.focus()
                  }}
                  onExecute={executeItem}
                  onStartRename={(item) => {
                    if (!isActivityDesktopSession) {
                      setItemPreviewOpenState(false)
                    }
                    handleStartRename(item)
                  }}
                  onToggleArchive={(item) => {
                    void catalog.toggleArchiveConversationFromOmnibox(item)
                  }}
                  onCloseTab={catalog.closeWorkspaceTabFromOmnibox}
                  onCopyText={catalog.copyTextFromOmnibox}
                  onDismissIndicator={(item) => {
                    void catalog.dismissItemIndicatorFromOmnibox(item)
                  }}
                />
              )}
            </div>

            <OmniboxFooter
              secondaryActionLabel={selectedRow?.secondaryAction?.label}
              dismissIndicatorLabel={selectedDismissAction !== null ? t(selectedDismissAction.footerKey) : undefined}
              canCloseTab={selectedRow?.workspaceTabClosable === true}
              canPreview={canPreviewSelected}
              canRename={canRenameSelected}
              canArrowSwitchScope={search.query === '' && previewCmd === null}
              canRecallQuery={canRecallQuery}
              onOpenShortcuts={catalog.openShortcutsModal}
            />
          </DialogContent>
        </DialogOverlay>
      </DialogPortal>
    </Dialog>

    {pendingConfirmAction?.confirm !== undefined && (
      <ConfirmDialog
        open
        onOpenChange={(open) => {
          if (!open) cancelPendingAction()
        }}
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
