import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import {
  Dialog,
  DialogContent,
  DialogOverlay,
  DialogPortal,
  DialogTitle,
  EmptyState,
  HelmxIcon,
  LoadingState,
} from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { isImeComposing } from '../lib/ime.js'
import { activeTargetForPanel, resolveFocusedPanel } from '../lib/panel-focus.js'
import { useConversations, useLocationTargets, usePlugins } from '../lib/store-context.js'
import { formatModShortcut, isAltCloseTabKey } from '../shell/shortcuts-model.js'
import { resolveNextOmniboxScope, resolveOmniboxEscapeAction } from './matcher.js'
import { stripOmniboxPrefix } from './omnibox-labels.js'
import { OmniboxFooter } from './OmniboxFooter.js'
import { OmniboxHeader } from './OmniboxHeader.js'
import { OmniboxList } from './OmniboxList.js'
import { OmniboxPreview } from './OmniboxPreview.js'
import { OmniboxScopeBar } from './OmniboxScopeBar.js'
import { resolveOmniboxSurfaceContext } from './surface-protocol.js'
import type { OmniboxScope } from './types.js'
import { useOmniboxCatalog } from './use-omnibox-catalog.js'
import { useOmniboxSearch } from './use-omnibox-search.js'
import { useOmniboxSelection } from './use-omnibox-selection.js'

export interface OmniboxModalProps {
  onClose: () => void
  searchDebounceMs?: number
  suggestNow?: () => number
}

/**
 * Context-aware Global Omnibox ("Search Everywhere") modal:
 * - 5 static scope tabs (`All`, `Tabs`, `Conversations`, `Pages & Settings`, `Commands`) cycled via `Tab` / `Shift+Tab`
 * - Removable Context Pill (`contextOnly`) to scope results to the active surface (suspended cleanly by `>` / `#`)
 * - 0ms domain-autonomous local catalog (including all open/closed workspace tabs) + 0ms SWR empty-state `/api/omnibox/suggest`
 * - 200ms debounced `/api/omnibox/search` protected by First-Paint Anchor anti-race selection
 * - Single-entity dedup with `Alt+W` in-place tab close, `Alt+Enter` secondary action, and `Cmd/Ctrl+Enter` split navigation
 */
export function OmniboxModal({
  onClose,
  searchDebounceMs = 200,
  suggestNow,
}: OmniboxModalProps) {
  const { locale, t } = useWebLocale()
  const { primaryTarget, rightTarget, rightOpen, focusedPanel } = useLocationTargets()
  const conversations = useConversations()
  const plugins = usePlugins()
  const [scope, setScope] = useState<OmniboxScope>('all')
  const [contextOnly, setContextOnly] = useState(false)
  const [inputEl, setInputEl] = useState<HTMLInputElement | null>(null)
  const [modalEl, setModalEl] = useState<HTMLDivElement | null>(null)

  const listboxId = useId()
  const inputRef = useRef<HTMLInputElement | null>(null)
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

  const { activeConversationId, activeSurface } = useMemo(() => {
    const panel = resolveFocusedPanel(focusedPanel ?? 'primary', rightOpen)
    const activeTarget = activeTargetForPanel(primaryTarget, rightTarget, panel, rightOpen)
    const activeConv =
      activeTarget.kind === 'conversation'
        ? conversations.find((c) => c.id === activeTarget.conversationId)
        : undefined
    return {
      activeConversationId: activeTarget.kind === 'conversation' ? activeTarget.conversationId : undefined,
      activeSurface: resolveOmniboxSurfaceContext(activeTarget, activeConv),
    }
  }, [focusedPanel, primaryTarget, rightTarget, rightOpen, conversations])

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
    surface: activeSurface,
    contextOnly,
    enabledPluginsKey,
    ...(suggestNow !== undefined ? { suggestNow } : {}),
  })
  const { setQuery } = search

  const catalog = useOmniboxCatalog({
    onClose,
    query: search.query,
    scope,
    contextOnly,
    asyncMessages: search.messages,
    asyncPluginHits: search.pluginItems,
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
    close,
    invokePluginCommand,
    executeItem,
  } = catalog

  const remoteQuery = parsed.exactConversationId !== null ? '' : parsed.searchText
  const isSearchPending =
    effectiveScope !== 'tabs' &&
    remoteQuery !== '' &&
    (search.isComposing || search.searching || !search.settledForCurrentSearch)
  const settledCurrentQuery = remoteQuery !== '' && search.settledForCurrentSearch

  const selection = useOmniboxSelection(rows, {
    query: parsed.searchText,
    scope: effectiveScope,
    contextOnly: effectiveContextOnly,
    isSearchPending,
  })
  const { selectedIdx, rowIndexById, listRef, resetSelection, moveSelection, handleRowPointerHover } = selection

  const handleQueryChange = useCallback(
    (next: string) => {
      setQuery(next)
      resetSelection()
    },
    [setQuery, resetSelection],
  )

  const handleSelectScope = useCallback(
    (nextScope: OmniboxScope) => {
      setScope(nextScope)
      if (parsed.prefixMode !== null) {
        setQuery(stripOmniboxPrefix(search.query))
      }
      resetSelection()
      inputRef.current?.focus()
    },
    [parsed.prefixMode, resetSelection, search.query, setQuery],
  )

  const handleEnableContextOnly = useCallback(() => {
    setContextOnly(true)
    if (parsed.prefixMode !== null) {
      setQuery(stripOmniboxPrefix(search.query))
    }
    resetSelection()
    inputRef.current?.focus()
  }, [parsed.prefixMode, resetSelection, search.query, setQuery])

  const handleClearContextOnly = useCallback(() => {
    setContextOnly(false)
    resetSelection()
    inputRef.current?.focus()
  }, [resetSelection])

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (search.composingRef.current || isImeComposing(e)) return
    if (isAltCloseTabKey(e)) {
      // Unconditionally suppress macOS Option+W (`∑`) character injection into the search box.
      e.preventDefault()
      const row = selectedIdx >= 0 ? rows[selectedIdx] : undefined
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
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      moveSelection(1)
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      moveSelection(-1)
    } else if (e.key === 'Enter') {
      e.preventDefault()
      const row = selectedIdx >= 0 ? rows[selectedIdx] : undefined
      if (row === undefined) return
      const secondary = e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey && row.secondaryAction !== undefined
      const forceSplit = (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey
      executeItem(row, { forceSplit, secondary })
    }
  }

  const handleEscapeKeyDown = (event: KeyboardEvent) => {
    const action = resolveOmniboxEscapeAction({
      isComposing: search.composingRef.current || isImeComposing(event),
      hasPreview: previewCmd !== null,
      query: search.query,
      contextOnly,
      scope,
    })
    if (action === 'ignore-ime') {
      event.preventDefault()
      return
    }
    if (action === 'close-preview') {
      event.preventDefault()
      setPreviewCmd(null)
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
      setScope('all')
      resetSelection()
      inputRef.current?.focus()
    }
  }

  const isEmptyQuery = parsed.trimmed === ''
  const degradedMessages: string[] = []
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
    if (search.failedPlugins.length > 0) {
      degradedMessages.push(t('modals.omnibox.failedPlugins', { plugins: search.failedPlugins.join(', ') }))
    }
  }

  const previewMatchingCommand = useMemo(
    () =>
      previewCmd !== null
        ? scopedPluginCommands.find(
            (c) => c.pluginId === previewCmd.pluginId && c.spec.id === previewCmd.spec.id,
          )
        : undefined,
    [previewCmd, scopedPluginCommands],
  )

  const selectedRow = selectedIdx >= 0 ? rows[selectedIdx] : undefined
  const activeDescendantId =
    selectedRow !== undefined ? `${listboxId}-opt-${selectedIdx}` : undefined
  const contextSuspended = contextOnly && parsed.prefixMode !== null
  const isBusy =
    effectiveScope !== 'tabs' && (search.searching || (isEmptyQuery && search.suggestLoading))

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose() }}>
      <DialogPortal>
        <DialogOverlay className="helmx-modal-backdrop palette-backdrop">
          <DialogContent
            ref={attachModalRef}
            className="helmx-modal palette-modal"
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
            />

            <OmniboxScopeBar
              effectiveScope={effectiveScope}
              scopeCounts={scopeCounts}
              onSelectScope={handleSelectScope}
              contextOnly={contextOnly}
              canFilterToSurface={activeSurfaceSpec.filterable !== false}
              surfaceLabel={activeSurfaceSpec.label}
              {...(activeSurfaceSpec.icon !== undefined ? { surfaceIcon: activeSurfaceSpec.icon } : {})}
              onEnableContextOnly={handleEnableContextOnly}
            />

            <div className="helmx-modal-body palette-body" ref={listRef}>
              {previewCmd && (
                <OmniboxPreview
                  pluginId={previewCmd.pluginId}
                  spec={previewCmd.spec}
                  matchingCommand={previewMatchingCommand}
                  conversationId={catalog.activeConversation?.id}
                  locale={locale}
                  t={t}
                  onRun={() => {
                    close()
                    if (previewMatchingCommand !== undefined) invokePluginCommand(previewMatchingCommand)
                  }}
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
                isSearchPending || (effectiveScope !== 'tabs' && isEmptyQuery && search.suggestLoading) ? (
                  <LoadingState
                    label={t('modals.palette.searchingHint')}
                    iconSize={13}
                    className="palette-empty"
                  />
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
                rowIndexById={rowIndexById}
                navRowTitle={t('modals.palette.navRowTitle', { modEnter: formatModShortcut('Enter') })}
                background={catalog.background}
                t={t}
                onExecute={executeItem}
                onCloseTab={catalog.closeWorkspaceTabFromOmnibox}
                onOpenDirectory={catalog.openDirectoryTarget}
                onHover={handleRowPointerHover}
                onJumpScope={handleSelectScope}
                onEnableContextOnly={handleEnableContextOnly}
              />
            </div>

            <OmniboxFooter
              secondaryActionLabel={selectedRow?.secondaryAction?.label}
              canCloseTab={selectedRow?.workspaceTabClosable === true}
              canArrowSwitchScope={search.query === '' && previewCmd === null}
              onOpenShortcuts={catalog.openShortcutsModal}
            />
          </DialogContent>
        </DialogOverlay>
      </DialogPortal>
    </Dialog>
  )
}
