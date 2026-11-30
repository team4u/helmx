/**
 * Cross-node working directory picker modal (`DirectoryPickerModal`):
 * - Uses shared `@helmx/ui` primitives (`ModalDialog`, `Input`, `SearchBox`, `List`, `ListRow`,
 *   `Button`, `IconButton`, `Badge`, `Callout`, `LoadingState`, `EmptyState`, `useListKeyboardNav`);
 * - Queries `GET /api/nodes/:id/dirs` with generation guards and AbortController cancellation;
 * - On initial open, probes up to 4 parent directories + node home when `initialPath` is missing
 *   and displays an honest fallback notice; manual path jumps fail explicitly with diagnostics;
 * - Supports keyboard navigation (ArrowDown/Up, Home/End, Enter to descend, Alt+ArrowUp for parent,
 *   Cmd/Ctrl+Enter to select current directory, layered Esc to clear filter before closing).
 *
 * Exports only the component and its props type (Fast Refresh compliant).
 */
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { isAbsoluteTargetPath, type NodeDirectoryListing } from '@helmx/protocol/browser'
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
import { useIsMobile } from '../conversation/composer-model.js'
import { isCoarseTouchViewport } from '../conversation/standby-model.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { nodesApi } from '../lib/api.js'
import {
  ancestorPathsOf,
  filterDirectoryEntries,
  isMissingDirectoryError,
  splitPathBreadcrumbs,
} from './directory-picker-model.js'

export interface DirectoryPickerModalProps {
  open: boolean
  nodeId: string
  initialPath?: string
  inline?: boolean
  onClose: () => void
  onSelect: (path: string) => void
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
  onClose,
  onSelect,
}: DirectoryPickerModalProps) {
  const { t } = useWebLocale()
  const isMobile = useIsMobile(680)
  const effectiveNodeId = nodeId.trim() || 'local'

  const [listing, setListing] = useState<NodeDirectoryListing | null>(null)
  const [pathInput, setPathInput] = useState('')
  const [query, setQuery] = useState('')
  const [showHidden, setShowHidden] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [fallbackNotice, setFallbackNotice] = useState<string | null>(null)

  const initialPathRef = useRef(initialPath)
  initialPathRef.current = initialPath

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
      const controller = new AbortController()
      abortRef.current = controller

      setLoading(true)
      setError(null)
      setFallbackNotice(null)

      try {
        const res = await nodesApi.listDirs(effectiveNodeId, {
          ...(targetPath !== undefined && targetPath !== '' ? { path: targetPath } : {}),
          signal: controller.signal,
        })
        if (loadGenRef.current !== gen || controller.signal.aborted) return
        setListing(res)
        setPathInput(res.path)
        setQuery('')
      } catch (err) {
        if (loadGenRef.current !== gen || isAbortError(err, controller.signal)) return
        setError(err instanceof Error ? err.message : t('modals.dirPicker.loadFailed'))
      } finally {
        if (loadGenRef.current === gen) {
          setLoading(false)
          if (abortRef.current === controller) abortRef.current = null
        }
      }
    },
    [abortInFlight, effectiveNodeId, t],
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
          const homeListing = await nodesApi.listDirs(effectiveNodeId, { signal: controller.signal })
          if (loadGenRef.current !== gen || controller.signal.aborted) return
          setListing(homeListing)
          setPathInput(homeListing.path)
          return
        }

        try {
          const initialListing = await nodesApi.listDirs(effectiveNodeId, {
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
            setError(initialErr instanceof Error ? initialErr.message : t('modals.dirPicker.loadFailed'))
            return
          }

          const candidates: Array<string | undefined> = [...ancestorPathsOf(rawInitial), undefined]
          for (const candidate of candidates) {
            try {
              const fallbackListing = await nodesApi.listDirs(effectiveNodeId, {
                ...(candidate !== undefined ? { path: candidate } : {}),
                signal: controller.signal,
              })
              if (loadGenRef.current !== gen || controller.signal.aborted) return
              setListing(fallbackListing)
              setPathInput(fallbackListing.path)
              setFallbackNotice(
                t('modals.dirPicker.fallbackNotice', {
                  requested: rawInitial,
                  resolved: fallbackListing.path,
                }),
              )
              return
            } catch (candidateErr) {
              if (loadGenRef.current !== gen || isAbortError(candidateErr, controller.signal)) return
              if (!isMissingDirectoryError(candidateErr) || candidate === undefined) {
                setError(candidateErr instanceof Error ? candidateErr.message : t('modals.dirPicker.loadFailed'))
                return
              }
            }
          }
        }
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
  }, [open, effectiveNodeId, abortInFlight, t])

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

    // Do not intercept cursor movement or form submission inside the path jump input or buttons.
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
      title={t('modals.dirPicker.title')}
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
              {t('common.cancel')}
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
              {t('modals.dirPicker.confirm')}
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
            label={t('modals.dirPicker.up')}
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
            label={t('modals.dirPicker.home')}
            disabled={loading}
            onClick={() => void loadDir(listing?.home ?? '~')}
          />
          <form
            className="dir-picker-path-form"
            onSubmit={(event) => {
              event.preventDefault()
              const trimmed = pathInput.trim()
              if (trimmed !== '') void loadDir(trimmed)
            }}
          >
            <Input
              ref={pathInputRef}
              size="sm"
              mono
              className="dir-picker-path-input"
              aria-label={t('modals.dirPicker.pathInputAria')}
              placeholder={t('modals.dirPicker.pathInputPlaceholder')}
              value={pathInput}
              disabled={loading}
              onChange={(event) => setPathInput(event.target.value)}
            />
            <IconButton
              type="submit"
              size="sm"
              variant="secondary"
              icon="arrow-right"
              label={t('modals.dirPicker.go')}
              disabled={loading || pathInput.trim() === ''}
            />
          </form>
          <IconButton
            size="sm"
            variant="ghost"
            icon="refresh-cw"
            label={t('common.refresh')}
            disabled={loading}
            onClick={() => void loadDir(listing?.path ?? (pathInput.trim() || undefined))}
          />
        </div>

        {breadcrumbs.length > 0 && (
          <nav
            ref={breadcrumbsRef}
            className="dir-picker-breadcrumbs"
            aria-label={t('modals.dirPicker.breadcrumbsAria')}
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
            ariaLabel={t('modals.dirPicker.filterAria')}
            placeholder={t('modals.dirPicker.filterPlaceholder')}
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
              ? `${t('modals.dirPicker.hiddenToggle')} (${filtered.hiddenCount})`
              : t('modals.dirPicker.hiddenToggle')}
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
                {t('modals.dirPicker.truncatedNotice', { count: listing.entries.length })}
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
              <LoadingState label={t('common.loading')} />
            </div>
          ) : listing !== null ? (
            filtered.visible.length > 0 ? (
              <List density="compact" label={t('modals.dirPicker.listAria')}>
                {filtered.visible.map((entry, index) => (
                  <ListRow
                    key={entry.path}
                    ref={nav.getItemRef(index)}
                    selected={nav.activeIndex === index}
                    leading={<HelmxIcon name="folder" size={14} className="dir-picker-folder-icon" />}
                    title={
                      <span className="dir-picker-row-title">
                        <span className="mono dir-picker-row-name">{entry.name}</span>
                        {entry.isSymlink ? <Badge>{t('modals.dirPicker.symlinkBadge')}</Badge> : null}
                      </span>
                    }
                    trailing={<HelmxIcon name="chevron-right" size={13} className="dir-picker-chevron" />}
                    actions={
                      <Button
                        size="xs"
                        variant="secondary"
                        onClick={() => onSelect(entry.path)}
                      >
                        {t('modals.dirPicker.pickRow')}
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
                title={t('modals.dirPicker.noMatchTitle')}
                hint={t('modals.dirPicker.noMatchDesc')}
              />
            ) : filtered.hiddenCount > 0 ? (
              <EmptyState
                compact
                icon="eye-off"
                title={t('modals.dirPicker.onlyHiddenTitle')}
                hint={t('modals.dirPicker.onlyHiddenDesc', { count: filtered.hiddenCount })}
                action={
                  <Button
                    size="sm"
                    variant="secondary"
                    icon="eye"
                    onClick={() => setShowHidden(true)}
                  >
                    {t('modals.dirPicker.showHidden')}
                  </Button>
                }
              />
            ) : (
              <EmptyState
                compact
                icon="folder-open"
                title={t('modals.dirPicker.emptyTitle')}
                hint={t('modals.dirPicker.emptyDesc')}
              />
            )
          ) : error !== null ? (
            <EmptyState
              compact
              icon="alert-circle"
              title={t('modals.dirPicker.loadFailed')}
              hint={error}
              action={
                <Button
                  size="sm"
                  variant="secondary"
                  icon="refresh-cw"
                  onClick={() => void loadDir(pathInput.trim() || undefined)}
                >
                  {t('common.retry')}
                </Button>
              }
            />
          ) : null}
        </div>
      </div>
    </ModalDialog>
  )
}
