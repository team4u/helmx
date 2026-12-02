/**
 * Shared cross-node working directory picker modal (`DirectoryPickerModal`):
 * - Consumes `@helmx/ui` primitives and `PluginClientNodesPort.listNodeDirs`;
 * - On initial open, probes up to 4 parent directories + node home when `initialPath` is missing
 *   and displays an honest fallback notice; manual path jumps fail explicitly with diagnostics;
 * - Avoids nested `<form>` inside host/plugin forms by handling Enter on the path jump field;
 * - Supports keyboard navigation (ArrowDown/Up, Home/End, Enter to descend, Alt+ArrowUp for parent,
 *   Cmd/Ctrl+Enter to select current directory, layered Esc to clear filter before closing).
 *
 * Exports only the component and its props type (Fast Refresh compliant).
 */
import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react'
import { isAbsoluteTargetPath, type HelmxLocale, type NodeDirectoryListing } from '@helmx/protocol/browser'
import {
  Badge,
  Button,
  Callout,
  EmptyState,
  HelmxIcon,
  IconButton,
  Input,
  List,
  ListRow,
  LoadingState,
  ModalDialog,
  SearchBox,
  useListKeyboardNav,
} from '@helmx/ui'
import { PluginClientHostContext, type PluginClientNodesPort } from '../host-port.js'
import { usePluginLocale } from '../i18n.js'
import {
  ancestorPathsOf,
  filterDirectoryEntries,
  formatDirectoryPickerCopy,
  isMissingDirectoryError,
  mergeDirectoryPickerCopy,
  resolveDirectoryPickerCopy,
  splitPathBreadcrumbs,
  type DirectoryPickerCopy,
} from './directory-picker-model.js'

export interface DirectoryPickerModalProps {
  open: boolean
  nodeId: string
  initialPath?: string
  inline?: boolean
  locale?: HelmxLocale
  copy?: Partial<DirectoryPickerCopy>
  /** Optional override for host `PluginClientNodesPort.listNodeDirs` (useful in isolated tests). */
  listDirs?: PluginClientNodesPort['listNodeDirs']
  onClose: () => void
  onSelect: (path: string) => void
}

const COARSE_TOUCH_MEDIA_QUERY = '(pointer: coarse), (hover: none)'

function isCoarseTouchViewport(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  try {
    return window.matchMedia(COARSE_TOUCH_MEDIA_QUERY).matches === true
  } catch {
    return false
  }
}

function useIsNarrowViewport(maxWidth = 680): boolean {
  const [matches, setMatches] = useState<boolean>(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
    try {
      return window.matchMedia(`(max-width: ${maxWidth}px)`).matches === true
    } catch {
      return false
    }
  })

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const query = `(max-width: ${maxWidth}px)`
    const mql = window.matchMedia(query)
    const sync = (): void => setMatches(mql.matches === true)
    sync()
    if (typeof mql.addEventListener === 'function') {
      mql.addEventListener('change', sync)
      return () => mql.removeEventListener('change', sync)
    }
    if (typeof mql.addListener === 'function') {
      mql.addListener(sync)
      return () => mql.removeListener(sync)
    }
    return undefined
  }, [maxWidth])

  return matches
}

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true
  return error instanceof Error && error.name === 'AbortError'
}

function isTildeOrAbsolute(path: string): boolean {
  return path === '~' || path.startsWith('~/') || path.startsWith('~\\') || isAbsoluteTargetPath(path)
}

export function DirectoryPickerModal({
  open,
  nodeId,
  initialPath,
  inline = false,
  locale: localeProp,
  copy: copyOverride,
  listDirs: listDirsProp,
  onClose,
  onSelect,
}: DirectoryPickerModalProps) {
  const hostLocale = usePluginLocale()
  const hostPort = useContext(PluginClientHostContext)
  const effectiveLocale = localeProp ?? hostLocale
  const copy = useMemo(
    () => mergeDirectoryPickerCopy(resolveDirectoryPickerCopy(effectiveLocale), copyOverride),
    [effectiveLocale, copyOverride],
  )
  const isMobile = useIsNarrowViewport(680)
  const effectiveNodeId = nodeId.trim() || 'local'
  const effectiveListDirs = listDirsProp ?? hostPort?.listNodeDirs
  const hasListDirs = effectiveListDirs !== undefined

  const [listing, setListing] = useState<NodeDirectoryListing | null>(null)
  const [pathInput, setPathInput] = useState('')
  const [query, setQuery] = useState('')
  const [showHidden, setShowHidden] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [fallbackNotice, setFallbackNotice] = useState<string | null>(null)

  const initialPathRef = useRef(initialPath)
  initialPathRef.current = initialPath
  const copyRef = useRef(copy)
  copyRef.current = copy
  const listDirsRef = useRef(effectiveListDirs)
  listDirsRef.current = effectiveListDirs

  const loadGenRef = useRef(0)
  const abortRef = useRef<AbortController | null>(null)
  const filterInputRef = useRef<HTMLInputElement | null>(null)
  const pathInputRef = useRef<HTMLInputElement | null>(null)
  const breadcrumbsRef = useRef<HTMLDivElement | null>(null)
  const bodyRef = useRef<HTMLDivElement | null>(null)

  const abortInFlight = useCallback(() => {
    if (abortRef.current !== null) {
      abortRef.current.abort()
      abortRef.current = null
    }
  }, [])

  const loadDir = useCallback(
    async (targetPath?: string) => {
      abortInFlight()
      const gen = ++loadGenRef.current
      const listFn = listDirsRef.current
      if (listFn === undefined) {
        setLoading(false)
        setFallbackNotice(null)
        setError(copyRef.current.nodeUnavailableTooltip)
        return
      }
      const controller = new AbortController()
      abortRef.current = controller

      setLoading(true)
      setError(null)
      setFallbackNotice(null)

      try {
        const res = await listFn(effectiveNodeId, {
          ...(targetPath !== undefined && targetPath !== '' ? { path: targetPath } : {}),
          signal: controller.signal,
        })
        if (loadGenRef.current !== gen || controller.signal.aborted) return
        setListing(res)
        setPathInput(res.path)
        setQuery('')
      } catch (err) {
        if (loadGenRef.current !== gen || isAbortError(err, controller.signal)) return
        setError(err instanceof Error ? err.message : copyRef.current.loadFailed)
      } finally {
        if (loadGenRef.current === gen) {
          setLoading(false)
          if (abortRef.current === controller) abortRef.current = null
        }
      }
    },
    [abortInFlight, effectiveNodeId],
  )

  // Initial load on open / node change: probe parent directories + home if `initialPath` is missing.
  useEffect(() => {
    if (!open) {
      loadGenRef.current += 1
      abortInFlight()
      setLoading(false)
      setError(null)
      setFallbackNotice(null)
      setQuery('')
      return
    }

    abortInFlight()
    const listFn = listDirsRef.current
    if (!hasListDirs || listFn === undefined) {
      loadGenRef.current += 1
      setListing(null)
      setQuery('')
      setShowHidden(false)
      setFallbackNotice(null)
      setLoading(false)
      setError(copyRef.current.nodeUnavailableTooltip)
      return
    }

    const gen = ++loadGenRef.current
    const controller = new AbortController()
    abortRef.current = controller

    const rawInitial = (initialPathRef.current ?? '').trim()
    const canTryInitial = rawInitial !== '' && isTildeOrAbsolute(rawInitial)

    setListing(null)
    setPathInput(canTryInitial ? rawInitial : '')
    setQuery('')
    setShowHidden(false)
    setError(null)
    setFallbackNotice(null)
    setLoading(true)

    void (async () => {
      try {
        if (!canTryInitial) {
          const homeListing = await listFn(effectiveNodeId, { signal: controller.signal })
          if (loadGenRef.current !== gen || controller.signal.aborted) return
          setListing(homeListing)
          setPathInput(homeListing.path)
          return
        }

        try {
          const initialListing = await listFn(effectiveNodeId, {
            path: rawInitial,
            signal: controller.signal,
          })
          if (loadGenRef.current !== gen || controller.signal.aborted) return
          setListing(initialListing)
          setPathInput(initialListing.path)
          return
        } catch (initialErr) {
          if (loadGenRef.current !== gen || isAbortError(initialErr, controller.signal)) return
          if (!isMissingDirectoryError(initialErr)) {
            setError(initialErr instanceof Error ? initialErr.message : copyRef.current.loadFailed)
            return
          }

          const candidates: Array<string | undefined> = [...ancestorPathsOf(rawInitial), undefined]
          for (const candidate of candidates) {
            try {
              const fallbackListing = await listFn(effectiveNodeId, {
                ...(candidate !== undefined ? { path: candidate } : {}),
                signal: controller.signal,
              })
              if (loadGenRef.current !== gen || controller.signal.aborted) return
              setListing(fallbackListing)
              setPathInput(fallbackListing.path)
              setFallbackNotice(
                formatDirectoryPickerCopy(copyRef.current.fallbackNotice, {
                  requested: rawInitial,
                  resolved: fallbackListing.path,
                }),
              )
              return
            } catch (candidateErr) {
              if (loadGenRef.current !== gen || isAbortError(candidateErr, controller.signal)) return
              if (!isMissingDirectoryError(candidateErr) || candidate === undefined) {
                setError(candidateErr instanceof Error ? candidateErr.message : copyRef.current.loadFailed)
                return
              }
            }
          }
        }
      } catch (err) {
        if (loadGenRef.current !== gen || isAbortError(err, controller.signal)) return
        setError(err instanceof Error ? err.message : copyRef.current.loadFailed)
      } finally {
        if (loadGenRef.current === gen) {
          setLoading(false)
          if (abortRef.current === controller) abortRef.current = null
        }
      }
    })()

    return () => {
      loadGenRef.current += 1
      controller.abort()
    }
  }, [open, effectiveNodeId, hasListDirs, abortInFlight])

  // Keep breadcrumb tail visible and reset vertical scroll when navigating between directories.
  useEffect(() => {
    if (!open) return
    if (breadcrumbsRef.current !== null) {
      breadcrumbsRef.current.scrollLeft = breadcrumbsRef.current.scrollWidth
    }
    if (bodyRef.current !== null) {
      bodyRef.current.scrollTop = 0
    }
  }, [open, listing?.path])

  const filtered = useMemo(
    () => filterDirectoryEntries(listing?.entries ?? [], { query, showHidden }),
    [listing, query, showHidden],
  )

  const nav = useListKeyboardNav({
    count: filtered.visible.length,
    enabled: open && !loading && filtered.visible.length > 0,
    onSelect: (index) => {
      const entry = filtered.visible[index]
      if (entry !== undefined) {
        void loadDir(entry.path)
      }
    },
  })

  // Reset highlighted row whenever directory or filter query changes.
  useEffect(() => {
    nav.setActiveIndex(-1)
  }, [listing?.path, query, showHidden, nav.setActiveIndex])

  if (!open) return null

  const breadcrumbs = listing !== null ? splitPathBreadcrumbs(listing.path, listing.platform) : []
  const canGoUp = !loading && listing !== null && listing.parent !== null

  const submitJumpPath = () => {
    const trimmed = pathInput.trim()
    if (trimmed !== '' && !loading) {
      void loadDir(trimmed)
    }
  }

  const handleEscapeKeyDown = (event: KeyboardEvent) => {
    if (event.isComposing || event.keyCode === 229) {
      event.preventDefault()
      return
    }
    if (query !== '') {
      event.preventDefault()
      setQuery('')
    }
  }

  const handleContainerKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent?.isComposing || event.keyCode === 229) return

    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter' && listing !== null && !loading) {
      event.preventDefault()
      event.stopPropagation()
      onSelect(listing.path)
      return
    }

    if (event.altKey && event.key === 'ArrowUp' && canGoUp && listing?.parent !== null && listing?.parent !== undefined) {
      event.preventDefault()
      event.stopPropagation()
      void loadDir(listing.parent)
      return
    }

    // Do not intercept cursor movement or Enter jump inside the path input or buttons.
    if (event.target === pathInputRef.current) return
    if ((event.key === 'Home' || event.key === 'End') && event.target instanceof HTMLInputElement) return
    if (event.key === 'Enter' && event.target instanceof HTMLButtonElement) return

    nav.onKeyDown(event)
  }

  return (
    <ModalDialog
      open={open}
      onClose={onClose}
      inline={inline}
      size="md"
      flushBody
      className="dir-picker-modal"
      icon="folder-open"
      title={copy.title}
      titleExtra={
        <Badge mono icon={effectiveNodeId === 'local' ? 'laptop' : 'server'}>
          {effectiveNodeId}
        </Badge>
      }
      onOpenAutoFocus={
        isMobile || isCoarseTouchViewport()
          ? undefined
          : (event) => {
              event.preventDefault()
              filterInputRef.current?.focus({ preventScroll: true })
            }
      }
      onEscapeKeyDown={handleEscapeKeyDown}
      footer={
        <div className="dir-picker-footer">
          <div className="dir-picker-footer-path mono" title={listing?.path ?? ''}>
            {listing?.path ?? '--'}
          </div>
          <div className="dir-picker-footer-actions">
            <Button size="sm" variant="ghost" onClick={onClose}>
              {copy.cancel}
            </Button>
            <Button
              size="sm"
              variant="primary"
              icon="check"
              disabled={loading || listing === null}
              onClick={() => {
                if (listing !== null) onSelect(listing.path)
              }}
            >
              {copy.confirm}
            </Button>
          </div>
        </div>
      }
    >
      <div className="dir-picker-shell" onKeyDown={handleContainerKeyDown}>
        <div className="dir-picker-nav">
          <IconButton
            size="sm"
            variant="secondary"
            icon="arrow-up"
            label={copy.up}
            disabled={!canGoUp}
            onClick={() => {
              if (listing?.parent !== null && listing?.parent !== undefined) {
                void loadDir(listing.parent)
              }
            }}
          />
          <IconButton
            size="sm"
            variant="secondary"
            icon="home"
            label={copy.home}
            disabled={loading || !hasListDirs}
            onClick={() => void loadDir(listing?.home ?? '~')}
          />
          <div className="dir-picker-path-form" role="group" aria-label={copy.pathInputAria}>
            <Input
              ref={pathInputRef}
              size="sm"
              mono
              className="dir-picker-path-input"
              aria-label={copy.pathInputAria}
              placeholder={copy.pathInputPlaceholder}
              value={pathInput}
              disabled={loading || !hasListDirs}
              onChange={(event) => setPathInput(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  if (event.nativeEvent?.isComposing || event.keyCode === 229) return
                  event.preventDefault()
                  event.stopPropagation()
                  submitJumpPath()
                }
              }}
            />
            <IconButton
              type="button"
              size="sm"
              variant="secondary"
              icon="arrow-right"
              label={copy.go}
              disabled={loading || !hasListDirs || pathInput.trim() === ''}
              onClick={submitJumpPath}
            />
          </div>
          <IconButton
            size="sm"
            variant="ghost"
            icon="refresh-cw"
            label={copy.refresh}
            disabled={loading || !hasListDirs}
            onClick={() => void loadDir(listing?.path ?? (pathInput.trim() || undefined))}
          />
        </div>

        {breadcrumbs.length > 0 && (
          <nav
            ref={breadcrumbsRef}
            className="dir-picker-breadcrumbs"
            aria-label={copy.breadcrumbsAria}
          >
            {breadcrumbs.map((crumb, idx) => {
              const isLast = idx === breadcrumbs.length - 1
              return (
                <span key={crumb.path} className="dir-picker-crumb-item">
                  {idx > 0 && (
                    <HelmxIcon name="chevron-right" size={11} className="dir-picker-crumb-sep" />
                  )}
                  <Button
                    size="xs"
                    variant="ghost"
                    className={isLast ? 'dir-picker-crumb mono is-current' : 'dir-picker-crumb mono'}
                    disabled={loading}
                    onClick={() => void loadDir(crumb.path)}
                  >
                    {crumb.label}
                  </Button>
                </span>
              )
            })}
          </nav>
        )}

        <div className="dir-picker-filter-bar">
          <SearchBox
            size="sm"
            surface="subtle"
            className="dir-picker-search"
            inputRef={filterInputRef}
            ariaLabel={copy.filterAria}
            placeholder={copy.filterPlaceholder}
            value={query}
            onChange={setQuery}
            clearOnEscape={false}
            onCleared={() => filterInputRef.current?.focus()}
          />
          <Button
            size="sm"
            variant="ghost"
            icon={showHidden ? 'eye' : 'eye-off'}
            aria-pressed={showHidden}
            className={showHidden ? 'dir-picker-hidden-toggle is-active' : 'dir-picker-hidden-toggle'}
            onClick={() => setShowHidden((prev) => !prev)}
          >
            {filtered.hiddenCount > 0
              ? `${copy.hiddenToggle} (${filtered.hiddenCount})`
              : copy.hiddenToggle}
          </Button>
        </div>

        <div ref={bodyRef} className="dir-picker-body">
          {fallbackNotice !== null && (
            <Callout tone="warn">
              <span className="callout-text">{fallbackNotice}</span>
            </Callout>
          )}
          {listing?.truncated === true && (
            <Callout tone="warn">
              <span className="callout-text">
                {formatDirectoryPickerCopy(copy.truncatedNotice, { count: listing.entries.length })}
              </span>
            </Callout>
          )}
          {error !== null && listing !== null && (
            <Callout tone="err">
              <span className="callout-text" role="alert">
                {error}
              </span>
            </Callout>
          )}

          {loading ? (
            <div className="dir-picker-loading">
              <LoadingState label={copy.loading} />
            </div>
          ) : listing !== null ? (
            filtered.visible.length > 0 ? (
              <List density="compact" label={copy.listAria}>
                {filtered.visible.map((entry, index) => (
                  <ListRow
                    key={entry.path}
                    ref={nav.getItemRef(index)}
                    selected={nav.activeIndex === index}
                    leading={<HelmxIcon name="folder" size={14} className="dir-picker-folder-icon" />}
                    title={
                      <span className="dir-picker-row-title">
                        <span className="mono dir-picker-row-name">{entry.name}</span>
                        {entry.isSymlink ? <Badge>{copy.symlinkBadge}</Badge> : null}
                      </span>
                    }
                    trailing={<HelmxIcon name="chevron-right" size={13} className="dir-picker-chevron" />}
                    actions={
                      <Button
                        size="xs"
                        variant="secondary"
                        onClick={() => onSelect(entry.path)}
                      >
                        {copy.pickRow}
                      </Button>
                    }
                    onSelect={() => void loadDir(entry.path)}
                  />
                ))}
              </List>
            ) : query.trim() !== '' ? (
              <EmptyState
                compact
                icon="search"
                title={copy.noMatchTitle}
                hint={copy.noMatchDesc}
              />
            ) : filtered.hiddenCount > 0 ? (
              <EmptyState
                compact
                icon="eye-off"
                title={copy.onlyHiddenTitle}
                hint={formatDirectoryPickerCopy(copy.onlyHiddenDesc, { count: filtered.hiddenCount })}
                action={
                  <Button
                    size="sm"
                    variant="secondary"
                    icon="eye"
                    onClick={() => setShowHidden(true)}
                  >
                    {copy.showHidden}
                  </Button>
                }
              />
            ) : (
              <EmptyState
                compact
                icon="folder-open"
                title={copy.emptyTitle}
                hint={copy.emptyDesc}
              />
            )
          ) : error !== null ? (
            <EmptyState
              compact
              icon="alert-circle"
              title={copy.loadFailed}
              hint={error}
              action={
                hasListDirs ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    icon="refresh-cw"
                    onClick={() => void loadDir(pathInput.trim() || undefined)}
                  >
                    {copy.retry}
                  </Button>
                ) : undefined
              }
            />
          ) : null}
        </div>
      </div>
    </ModalDialog>
  )
}
