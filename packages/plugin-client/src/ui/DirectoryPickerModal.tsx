/**
 * Shared cross-node working directory/file picker modal (`DirectoryPickerModal`).
 * Exports only the component and its props type (Fast Refresh compliant).
 */
import { useCallback, useContext, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import type { HelmxLocale, NodeDirectoryListing } from '@helmx/protocol/browser'
import {
  Badge, Button, Callout, EmptyState, HelmxIcon, IconButton, Input,
  List, ListRow, LoadingState, ModalDialog, SearchBox, useListKeyboardNav,
} from '@helmx/ui'
import { PluginClientHostContext, type PluginClientNodesPort } from '../host-port.js'
import { usePluginLocale } from '../i18n.js'
import { formatErrorMessage } from '../client-utils.js'
import { useAsyncRequest, useLatest, useResolvedCopy } from '../internal/hooks.js'
import {
  DIRECTORY_PICKER_COPY, ancestorPathsOf, filterDirectoryEntries, resolveDirectorySelection,
  formatDirectoryPickerCopy, isFileDirectoryEntry, isNotDirectoryError, isTildeOrAbsolutePath,
  resolveInitialDirectoryProbe, splitPathBreadcrumbs,
  type DirectoryPickerCopy, type DirectoryPickerMode, type InitialDirectoryProbeResult,
} from './directory-picker-model.js'

export interface DirectoryPickerModalProps {
  open: boolean
  nodeId: string
  initialPath?: string
  mode?: DirectoryPickerMode
  inline?: boolean
  locale?: HelmxLocale
  copy?: Partial<DirectoryPickerCopy>
  listDirs?: PluginClientNodesPort['listNodeDirs']
  onClose: () => void
  onSelect: (path: string) => void
}

function isNarrowOrCoarseViewport(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  try { return window.matchMedia('(max-width: 680px), (pointer: coarse), (hover: none)').matches === true }
  catch { return false }
}

export function DirectoryPickerModal({
  open, nodeId, initialPath, mode = 'directory', inline = false,
  locale: localeProp, copy: copyOverride, listDirs: listDirsProp, onClose, onSelect,
}: DirectoryPickerModalProps) {
  const isFileMode = mode === 'file'
  const hostLocale = usePluginLocale()
  const hostPort = useContext(PluginClientHostContext)
  const copy = useResolvedCopy(DIRECTORY_PICKER_COPY, localeProp ?? hostLocale, copyOverride)
  const effectiveNodeId = nodeId.trim() || 'local'
  const effectiveListDirs = listDirsProp ?? hostPort?.listNodeDirs
  const hasListDirs = effectiveListDirs !== undefined

  const [listing, setListing] = useState<NodeDirectoryListing | null>(null)
  const [selectedFilePath, setSelectedFilePath] = useState<string | null>(null)
  const [pathInput, setPathInput] = useState('')
  const [query, setQuery] = useState('')
  const [showHidden, setShowHidden] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [fallbackNotice, setFallbackNotice] = useState<string | null>(null)

  const { loading, start, abort, setLoading, isAbort } = useAsyncRequest()
  const initialPathRef = useLatest(initialPath)
  const copyRef = useLatest(copy)
  const listDirsRef = useLatest(effectiveListDirs)

  const filterInputRef = useRef<HTMLInputElement | null>(null)
  const pathInputRef = useRef<HTMLInputElement | null>(null)
  const breadcrumbsRef = useRef<HTMLDivElement | null>(null)
  const bodyRef = useRef<HTMLDivElement | null>(null)

  const loadDir = useCallback(async (targetPath?: string, initial = false) => {
    const listFn = listDirsRef.current
    setFallbackNotice(null)
    if (!listFn) {
      abort()
      setLoading(false)
      setError(copyRef.current.nodeUnavailableTooltip)
      return
    }
    const { signal, isCurrent, finish } = start()
    const list = (path?: string) => listFn(effectiveNodeId, {
      ...(path !== undefined && path !== '' ? { path } : {}),
      ...(isFileMode ? { includeFiles: true } : {}),
      signal,
    })
    setError(null)
    try {
      let result: InitialDirectoryProbeResult
      if (initial) {
        result = await resolveInitialDirectoryProbe(targetPath, { isFileMode, list })
      } else {
        // An explicit jump can resolve a file in its parent, but must surface other failures.
        try {
          result = { listing: await list(targetPath) }
        } catch (error) {
          if (!isCurrent() || isAbort(error, signal)) return
          if (!isFileMode || !targetPath || !isNotDirectoryError(error)) throw error
          const parent = ancestorPathsOf(targetPath, undefined, 1)[0]
          if (parent === undefined) throw error
          const listing = await list(parent)
          if (!isCurrent()) return
          result = resolveDirectorySelection(listing, targetPath, true)
        }
      }
      if (!isCurrent()) return
      const { listing, matchedFilePath, matchedFileHidden, fellBackFrom } = result
      setListing(listing)
      setPathInput(listing.path)
      setQuery('')
      setSelectedFilePath(matchedFilePath ?? null)
      if (matchedFileHidden) setShowHidden(true)
      if (fellBackFrom !== undefined) {
        setFallbackNotice(formatDirectoryPickerCopy(copyRef.current.fallbackNotice, { requested: fellBackFrom, resolved: listing.path }))
      }
    } catch (error) {
      if (isCurrent() && !isAbort(error, signal)) setError(formatErrorMessage(error, copyRef.current.loadFailed))
    } finally {
      finish()
    }
  }, [abort, copyRef, effectiveNodeId, isAbort, isFileMode, listDirsRef, setLoading, start])

  useEffect(() => {
    setSelectedFilePath(null)
    setQuery('')
    if (!open) {
      abort()
      setLoading(false)
      setError(null)
      setFallbackNotice(null)
      return
    }
    setListing(null)
    setShowHidden(false)
    const path = (initialPathRef.current ?? '').trim()
    if (hasListDirs) setPathInput(isTildeOrAbsolutePath(path) ? path : '')
    void loadDir(path, true)
    if (hasListDirs) return abort
  }, [open, hasListDirs, abort, loadDir, initialPathRef, setLoading])

  useEffect(() => {
    if (!open) return
    if (breadcrumbsRef.current !== null) breadcrumbsRef.current.scrollLeft = breadcrumbsRef.current.scrollWidth
    if (bodyRef.current !== null) bodyRef.current.scrollTop = 0
  }, [open, listing?.path])

  const filtered = useMemo(() => filterDirectoryEntries(listing?.entries ?? [], { query, showHidden }), [listing, query, showHidden])
  const nav = useListKeyboardNav({
    count: filtered.visible.length,
    enabled: open && !loading && filtered.visible.length > 0,
    onSelect: (index) => {
      const entry = filtered.visible[index]
      if (entry === undefined) return
      if (isFileMode && isFileDirectoryEntry(entry)) onSelect(entry.path)
      else void loadDir(entry.path)
    },
  })

  useEffect(() => { nav.setActiveIndex(-1) }, [listing?.path, query, showHidden, nav.setActiveIndex])

  if (!open) return null

  const breadcrumbs = listing !== null ? splitPathBreadcrumbs(listing.path, listing.platform) : []
  const canGoUp = !loading && listing !== null && listing.parent !== null
  const activeSelectionPath = isFileMode ? selectedFilePath : (listing?.path ?? null)
  const canConfirm = !loading && activeSelectionPath !== null
  const hiddenToggleLabel = isFileMode ? copy.hiddenToggleFile : copy.hiddenToggle

  const submitJumpPath = () => {
    const trimmed = pathInput.trim()
    if (trimmed !== '' && !loading) void loadDir(trimmed)
  }

  const handleContainerKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent?.isComposing || event.keyCode === 229) return
    const goParent = () => { event.preventDefault(); event.stopPropagation(); void loadDir(listing!.parent!) }
    if (event.metaKey !== event.ctrlKey && !event.altKey && !event.shiftKey && event.key === 'Enter') {
      event.preventDefault()
      event.stopPropagation()
      if (canConfirm) onSelect(activeSelectionPath)
      return
    }
    if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && event.key === 'ArrowUp' && canGoUp) { goParent(); return }
    if (event.target === pathInputRef.current || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    if (canGoUp && (event.key === 'Backspace' || event.key === 'ArrowLeft')) {
      if (event.key === 'Backspace' ? (query === '' && !(event.target instanceof HTMLInputElement && event.target.value !== '')) : (event.target !== filterInputRef.current || query === '')) {
        goParent(); return
      }
    }
    if ((event.key === 'Home' || event.key === 'End') && event.target instanceof HTMLInputElement) return
    if (event.key === 'Enter' && event.target instanceof HTMLButtonElement) return
    nav.onKeyDown(event)
  }

  return (
    <ModalDialog
      open={open} onClose={onClose} inline={inline} size="md" flushBody className="dir-picker-modal"
      icon={isFileMode ? 'file' : 'folder-open'} title={isFileMode ? copy.titleFile : copy.title}
      titleExtra={<Badge mono icon={effectiveNodeId === 'local' ? 'laptop' : 'server'}>{effectiveNodeId}</Badge>}
      onOpenAutoFocus={isNarrowOrCoarseViewport() ? undefined : (event) => { event.preventDefault(); filterInputRef.current?.focus({ preventScroll: true }) }}
      onEscapeKeyDown={(event) => {
        if (event.isComposing || event.keyCode === 229) { event.preventDefault(); return }
        if (query !== '') { event.preventDefault(); setQuery('') }
      }}
      footer={
        <div className="dir-picker-footer">
          <div className="dir-picker-footer-path mono" title={activeSelectionPath ?? ''}>{activeSelectionPath ?? '--'}</div>
          <div className="dir-picker-footer-actions">
            <Button size="sm" variant="ghost" onClick={onClose}>{copy.cancel}</Button>
            <Button size="sm" variant="primary" icon="check" disabled={!canConfirm} onClick={() => { if (activeSelectionPath !== null) onSelect(activeSelectionPath) }}>
              {isFileMode ? copy.confirmFile : copy.confirm}
            </Button>
          </div>
        </div>
      }
    >
      <div className="dir-picker-shell" onKeyDown={handleContainerKeyDown}>
        <div className="dir-picker-nav">
          <IconButton size="sm" variant="secondary" icon="arrow-up" label={copy.up} disabled={!canGoUp} onClick={() => { if (listing?.parent != null) void loadDir(listing.parent) }} />
          <IconButton size="sm" variant="secondary" icon="home" label={copy.home} disabled={loading || !hasListDirs} onClick={() => void loadDir(listing?.home ?? '~')} />
          <div className="dir-picker-path-form" role="group" aria-label={copy.pathInputAria}>
            <Input
              ref={pathInputRef} size="sm" mono className="dir-picker-path-input"
              aria-label={copy.pathInputAria} placeholder={copy.pathInputPlaceholder}
              value={pathInput} disabled={loading || !hasListDirs}
              onChange={(event) => setPathInput(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.nativeEvent?.isComposing && event.keyCode !== 229) {
                  event.preventDefault(); event.stopPropagation(); submitJumpPath()
                }
              }}
            />
            <IconButton type="button" size="sm" variant="secondary" icon="arrow-right" label={copy.go} disabled={loading || !hasListDirs || pathInput.trim() === ''} onClick={submitJumpPath} />
          </div>
          <IconButton size="sm" variant="ghost" icon="refresh-cw" label={copy.refresh} disabled={loading || !hasListDirs} onClick={() => void loadDir(listing?.path ?? (pathInput.trim() || undefined))} />
        </div>

        {breadcrumbs.length > 0 && (
          <nav ref={breadcrumbsRef} className="dir-picker-breadcrumbs" aria-label={copy.breadcrumbsAria}>
            {breadcrumbs.map((crumb, idx) => (
              <span key={crumb.path} className="dir-picker-crumb-item">
                {idx > 0 && <HelmxIcon name="chevron-right" size={11} className="dir-picker-crumb-sep" />}
                <Button
                  size="xs" variant="ghost" disabled={loading} onClick={() => void loadDir(crumb.path)}
                  className={idx === breadcrumbs.length - 1 ? 'dir-picker-crumb mono is-current' : 'dir-picker-crumb mono'}
                >
                  {crumb.label}
                </Button>
              </span>
            ))}
          </nav>
        )}

        <div className="dir-picker-filter-bar">
          <SearchBox
            size="sm" surface="subtle" className="dir-picker-search" inputRef={filterInputRef}
            ariaLabel={copy.filterAria} placeholder={isFileMode ? copy.filterPlaceholderFile : copy.filterPlaceholder}
            value={query} onChange={setQuery} clearOnEscape={false} onCleared={() => filterInputRef.current?.focus()}
          />
          <Button
            size="sm" variant="ghost" icon={showHidden ? 'eye' : 'eye-off'} aria-pressed={showHidden}
            className={showHidden ? 'dir-picker-hidden-toggle is-active' : 'dir-picker-hidden-toggle'}
            onClick={() => setShowHidden((prev) => !prev)}
          >
            {filtered.hiddenCount > 0 ? `${hiddenToggleLabel} (${filtered.hiddenCount})` : hiddenToggleLabel}
          </Button>
        </div>

        <div ref={bodyRef} className="dir-picker-body">
          {fallbackNotice !== null && <Callout tone="warn"><span className="callout-text">{fallbackNotice}</span></Callout>}
          {listing?.truncated === true && (
            <Callout tone="warn">
              <span className="callout-text">
                {formatDirectoryPickerCopy(isFileMode ? copy.truncatedFileNotice : copy.truncatedNotice, { count: listing.entries.length })}
              </span>
            </Callout>
          )}
          {error !== null && listing !== null && <Callout tone="err"><span className="callout-text" role="alert">{error}</span></Callout>}

          {loading ? (
            <div className="dir-picker-loading"><LoadingState label={copy.loading} /></div>
          ) : listing !== null ? (
            filtered.visible.length > 0 ? (
              <List density="compact" label={isFileMode ? copy.listAriaFile : copy.listAria}>
                {filtered.visible.map((entry, index) => {
                  const isFileEntry = isFileDirectoryEntry(entry)
                  const isRowSelected = nav.activeIndex === index || (isFileMode && isFileEntry && selectedFilePath === entry.path)
                  return (
                    <ListRow
                      key={entry.path} ref={nav.getItemRef(index)} selected={isRowSelected}
                      leading={<HelmxIcon name={isFileEntry ? 'file' : 'folder'} size={14} className="dir-picker-folder-icon" />}
                      title={
                        <span className="dir-picker-row-title">
                          <span className="mono dir-picker-row-name">{entry.name}</span>
                          {entry.isSymlink ? <Badge>{copy.symlinkBadge}</Badge> : null}
                        </span>
                      }
                      trailing={isFileEntry ? undefined : <HelmxIcon name="chevron-right" size={13} className="dir-picker-chevron" />}
                      actions={!isFileMode || isFileEntry ? <Button size="xs" variant="secondary" onClick={() => onSelect(entry.path)}>{copy.pickRow}</Button> : undefined}
                      onSelect={() => { if (isFileEntry) setSelectedFilePath(entry.path); else void loadDir(entry.path) }}
                    />
                  )
                })}
              </List>
            ) : query.trim() !== '' ? (
              <EmptyState compact icon="search" title={isFileMode ? copy.noMatchFileTitle : copy.noMatchTitle} hint={copy.noMatchDesc} />
            ) : filtered.hiddenCount > 0 ? (
              <EmptyState
                compact icon="eye-off"
                title={isFileMode ? copy.onlyHiddenFileTitle : copy.onlyHiddenTitle}
                hint={formatDirectoryPickerCopy(isFileMode ? copy.onlyHiddenFileDesc : copy.onlyHiddenDesc, { count: filtered.hiddenCount })}
                action={<Button size="sm" variant="secondary" icon="eye" onClick={() => setShowHidden(true)}>{isFileMode ? copy.showHiddenFile : copy.showHidden}</Button>}
              />
            ) : (
              <EmptyState compact icon={isFileMode ? 'file' : 'folder-open'} title={isFileMode ? copy.emptyFileTitle : copy.emptyTitle} hint={isFileMode ? copy.emptyFileDesc : copy.emptyDesc} />
            )
          ) : error !== null ? (
            <EmptyState
              compact icon="alert-circle" title={copy.loadFailed} hint={error}
              action={hasListDirs ? <Button size="sm" variant="secondary" icon="refresh-cw" onClick={() => void loadDir(pathInput.trim() || undefined)}>{copy.retry}</Button> : undefined}
            />
          ) : null}
        </div>
      </div>
    </ModalDialog>
  )
}
