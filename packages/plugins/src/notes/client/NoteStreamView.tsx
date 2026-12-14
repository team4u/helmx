/**
 * Unified Note Card Stream (`NoteStreamView`):
 * Hairline Quiet Surface paper canvas with folder-scope breadcrumb, incremental
 * card batches, and cross-folder search rescue.
 * Fast Refresh compliant: exports only React components and TS types.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react'
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuPortal,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  EmptyState,
  HelmxIcon,
  IconButton,
  PointDropdownMenu,
  SearchBox,
  Stack,
  useArrowItemNavigation,
  useContextMenuTrigger,
} from '@helmx/ui'
import { usePluginTranslator } from '@helmx/plugin-client'
import type { HelmxLocale } from '@helmx/protocol/browser'
import {
  NOTES_STREAM_BATCH_SIZE,
  formatModifiedTimestamp,
  formatNoteShortTimestamp,
  formatRelativeFolderLabel,
  splitFolderSegments,
  type NoteSummary,
} from './models.ts'
import {
  NOTES_COPY,
  notesLoadMoreLabel,
  notesNoteActionsAria,
  notesSearchAllMatchesLabel,
} from './copy.ts'
import { NoteCardPreview } from './NoteCardPreview.tsx'

export interface NoteStreamViewProps {
  locale: HelmxLocale
  folder: string
  totalNoteCount: number
  notes: readonly NoteSummary[]
  query: string
  searchSnippetsByPath?: Readonly<Record<string, string>>
  globalSearchMatchCount: number
  creating?: boolean
  active?: boolean
  portalContainer?: HTMLElement | null
  foldersTrigger?: ReactNode
  onQueryChange?: (query: string) => void
  onSelectFolder: (folder: string) => void
  onSelectAllNotes: () => void
  onOpenNotePinned: (notePath: string) => void
  onResetFilters: () => void
  onRescueSearchInAllNotes: () => void
  onCreateNote: () => void
  onOpenAssistant: () => void
  onRequestRenameNote?: (notePath: string, title: string) => void
  onRequestMoveNote?: (notePath: string, title: string) => void
  onRequestDeleteNote?: (notePath: string, title: string) => void
}

export function NoteStreamView({
  locale,
  folder,
  totalNoteCount,
  notes,
  query,
  searchSnippetsByPath,
  globalSearchMatchCount,
  creating = false,
  active = true,
  portalContainer,
  foldersTrigger,
  onQueryChange,
  onSelectFolder,
  onSelectAllNotes,
  onOpenNotePinned,
  onResetFilters,
  onRescueSearchInAllNotes,
  onCreateNote,
  onOpenAssistant,
  onRequestRenameNote,
  onRequestMoveNote,
  onRequestDeleteNote,
}: NoteStreamViewProps): ReactNode {
  const t = usePluginTranslator()
  const [visibleCount, setVisibleCount] = useState(NOTES_STREAM_BATCH_SIZE)
  const [openBtnMenuPath, setOpenBtnMenuPath] = useState<string | null>(null)
  const closeBtnMenu = useCallback(() => setOpenBtnMenuPath(null), [])
  const stageRef = useRef<HTMLDivElement | null>(null)
  const loadMoreRef = useRef<HTMLDivElement | null>(null)
  const streamNav = useArrowItemNavigation<HTMLDivElement>({
    itemSelector: '.notes-card-main',
    rowSelector: '.notes-card',
    rowActionSelector: '.notes-card-more-btn',
    orientation: 'vertical',
    roving: true,
  })

  const hasNoteMenu =
    onRequestRenameNote !== undefined ||
    onRequestMoveNote !== undefined ||
    onRequestDeleteNote !== undefined

  const contextMenu = useContextMenuTrigger<string>({
    returnFocusSelector: '.notes-card-main',
    disabled: !hasNoteMenu,
    onOpen: closeBtnMenu,
  })
  const closeContextMenu = contextMenu.close

  const handleCardSurfaceClick = useCallback(
    (event: ReactMouseEvent<HTMLElement>, notePath: string): void => {
      if (event.defaultPrevented) return
      const target = event.target
      if (target instanceof Element && target.closest('button, a, [role="menu"]') !== null) {
        return
      }
      if (typeof window !== 'undefined') {
        const sel = window.getSelection?.()
        if (sel && !sel.isCollapsed && sel.toString().trim() !== '') {
          return
        }
      }
      onOpenNotePinned(notePath)
    },
    [onOpenNotePinned],
  )

  useEffect(() => {
    setVisibleCount(NOTES_STREAM_BATCH_SIZE)
  }, [folder, query])

  const folderSegments = splitFolderSegments(folder)
  const hasFilters = query.trim() !== ''
  const showCrossFolderRescue =
    notes.length === 0 && folder !== '' && query.trim() !== '' && globalSearchMatchCount > 0

  const showScopeLabel = totalNoteCount > 0 || folderSegments.length > 0
  const showStreamSearch = onQueryChange !== undefined && (totalNoteCount > 0 || query.trim() !== '')
  const showStreamHeader = showScopeLabel || showStreamSearch || foldersTrigger !== undefined
  const visibleNotes = useMemo(() => notes.slice(0, visibleCount), [notes, visibleCount])
  const remainingCount = Math.max(0, notes.length - visibleNotes.length)

  const contextTargetNote = useMemo(
    () =>
      contextMenu.target !== null
        ? (visibleNotes.find((item) => item.path === contextMenu.target) ?? null)
        : null,
    [visibleNotes, contextMenu.target],
  )

  useEffect(() => {
    if (contextMenu.open && contextTargetNote === null) {
      closeContextMenu()
    }
  }, [contextMenu.open, contextTargetNote, closeContextMenu])

  useEffect(() => {
    if (openBtnMenuPath !== null && !visibleNotes.some((item) => item.path === openBtnMenuPath)) {
      setOpenBtnMenuPath(null)
    }
  }, [openBtnMenuPath, visibleNotes])

  const renderNoteMenuItems = useCallback(
    (item: NoteSummary, closeMenu: () => void): ReactNode => (
      <>
        {onRequestRenameNote !== undefined ? (
          <DropdownMenuItem
            icon="edit-3"
            onSelect={() => {
              closeMenu()
              onRequestRenameNote(item.path, item.title)
            }}
          >
            {t(NOTES_COPY.renameNote)}
          </DropdownMenuItem>
        ) : null}
        {onRequestMoveNote !== undefined ? (
          <DropdownMenuItem
            icon="folder"
            onSelect={() => {
              closeMenu()
              onRequestMoveNote(item.path, item.title)
            }}
          >
            {t(NOTES_COPY.moveNote)}
          </DropdownMenuItem>
        ) : null}
        {onRequestDeleteNote !== undefined ? (
          <>
            {onRequestRenameNote !== undefined || onRequestMoveNote !== undefined ? (
              <DropdownMenuSeparator />
            ) : null}
            <DropdownMenuItem
              icon="trash-2"
              danger
              onSelect={() => {
                closeMenu()
                onRequestDeleteNote(item.path, item.title)
              }}
            >
              {t(NOTES_COPY.delete)}
            </DropdownMenuItem>
          </>
        ) : null}
      </>
    ),
    [onRequestRenameNote, onRequestMoveNote, onRequestDeleteNote, t],
  )

  useEffect(() => {
    if (!active || remainingCount <= 0 || typeof IntersectionObserver !== 'function') return
    const sentinel = loadMoreRef.current
    const root = stageRef.current
    if (sentinel === null || root === null) return
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisibleCount((prev) => Math.min(notes.length, prev + NOTES_STREAM_BATCH_SIZE))
        }
      },
      { root, rootMargin: '240px 0px' },
    )
    observer.observe(sentinel)
    return () => {
      observer.disconnect()
    }
  }, [active, remainingCount, notes.length])

  const renderNewNoteButton = (): ReactNode => (
    <Button
      variant="primary"
      size="sm"
      icon="plus"
      pending={creating}
      disabled={creating}
      onClick={onCreateNote}
    >
      {t(NOTES_COPY.newNote)}
    </Button>
  )

  const renderBody = (): ReactNode => {
    if (totalNoteCount === 0) {
      return (
        <EmptyState
          prominent
          icon="notebook-pen"
          title={t(NOTES_COPY.emptyVaultTitle)}
          hint={t(NOTES_COPY.emptyVaultHint)}
          action={
            <Stack direction="horizontal" gap="xs" wrap justify="center">
              {renderNewNoteButton()}
              <Button variant="secondary" size="sm" icon="notebook-pen" onClick={onOpenAssistant}>
                {t(NOTES_COPY.openAssistant)}
              </Button>
            </Stack>
          }
        />
      )
    }
    if (showCrossFolderRescue) {
      return (
        <EmptyState
          compact
          icon="search"
          title={t(NOTES_COPY.emptyFolderSearchTitle)}
          hint={t(NOTES_COPY.emptyFolderSearchHint)}
          action={
            <Stack direction="horizontal" gap="xs" wrap justify="center">
              <Button variant="secondary" size="sm" onClick={onRescueSearchInAllNotes}>
                {notesSearchAllMatchesLabel(globalSearchMatchCount, locale)}
              </Button>
              <Button variant="ghost" size="sm" onClick={onResetFilters}>
                {t(NOTES_COPY.resetFilters)}
              </Button>
            </Stack>
          }
        />
      )
    }
    if (notes.length === 0) {
      return hasFilters ? (
        <EmptyState
          compact
          icon="search"
          title={t(NOTES_COPY.emptyFilterTitle)}
          hint={t(NOTES_COPY.emptyFilterHint)}
          action={
            <Button variant="secondary" size="sm" onClick={onResetFilters}>
              {t(NOTES_COPY.resetFilters)}
            </Button>
          }
        />
      ) : (
        <EmptyState
          compact
          icon="folder"
          title={t(NOTES_COPY.emptyFolderTitle)}
          hint={t(NOTES_COPY.emptyFolderHint)}
          action={
            <Stack direction="horizontal" gap="xs" wrap justify="center">
              {renderNewNoteButton()}
              {folder !== '' ? (
                <Button variant="secondary" size="sm" onClick={onSelectAllNotes}>
                  {t(NOTES_COPY.allNotes)}
                </Button>
              ) : null}
            </Stack>
          }
        />
      )
    }

    return (
      <>
        <div
          ref={streamNav.containerRef}
          className="notes-card-stream flex-col"
          role="list"
          onKeyDown={streamNav.onKeyDown}
          onFocusCapture={streamNav.onFocusCapture}
        >
          {visibleNotes.map((item) => {
            const shortTs = formatNoteShortTimestamp(item.modifiedAt)
            const fullTs = formatModifiedTimestamp(item.modifiedAt, locale)
            const relFolder = formatRelativeFolderLabel(item.folder, folder)
            const matchSnippet = query.trim() !== '' ? searchSnippetsByPath?.[item.path] : undefined
            const hasSearchSnippet = matchSnippet !== undefined && matchSnippet !== ''
            const markdownPreview =
              !hasSearchSnippet
                ? item.preview !== undefined && item.preview !== ''
                  ? item.preview
                  : item.excerpt
                : ''
            return (
              <article
                key={item.path}
                className="notes-card flex-col"
                role="listitem"
                onClick={(ev) => handleCardSurfaceClick(ev, item.path)}
                {...contextMenu.getTriggerProps(item.path, { disabled: !hasNoteMenu })}
              >
                <button
                  type="button"
                  className="notes-card-main flex-col w-full"
                  onClick={() => onOpenNotePinned(item.path)}
                >
                  <div className={`notes-card-head flex-between min-w-0${hasNoteMenu ? ' has-actions' : ''}`}>
                    <span className="notes-card-title truncate min-w-0">{item.title}</span>
                    {shortTs !== '' ? (
                      <span className="notes-card-time nowrap shrink-0 text-muted tabular-nums" title={fullTs || undefined}>
                        {shortTs}
                      </span>
                    ) : null}
                  </div>
                </button>
                {hasSearchSnippet ? (
                  <div className="notes-card-preview">
                    <p className="notes-card-excerpt">{matchSnippet}</p>
                  </div>
                ) : markdownPreview !== '' ? (
                  <NoteCardPreview text={markdownPreview} locale={locale} />
                ) : null}
                {hasNoteMenu ? (
                  <DropdownMenu
                    open={openBtnMenuPath === item.path}
                    onOpenChange={(open) => {
                      if (open) closeContextMenu()
                      setOpenBtnMenuPath(open ? item.path : null)
                    }}
                  >
                    <DropdownMenuTrigger asChild>
                      <IconButton
                        variant="ghost"
                        size="xs"
                        icon="more-horizontal"
                        className="notes-card-more-btn"
                        label={notesNoteActionsAria(item.title, locale)}
                        onClick={(ev) => ev.stopPropagation()}
                      />
                    </DropdownMenuTrigger>
                    <DropdownMenuPortal container={portalContainer ?? undefined}>
                      <DropdownMenuContent align="end" sideOffset={4}>
                        {renderNoteMenuItems(item, closeBtnMenu)}
                      </DropdownMenuContent>
                    </DropdownMenuPortal>
                  </DropdownMenu>
                ) : null}
                {relFolder !== '' ? (
                  <div className="notes-card-meta flex-row flex-wrap">
                    <button
                      type="button"
                      className="notes-card-folder"
                      title={item.folder}
                      onClick={() => onSelectFolder(item.folder)}
                    >
                      <HelmxIcon name="folder" size={11} />
                      <span className="mono truncate">{relFolder}</span>
                    </button>
                  </div>
                ) : null}
              </article>
            )
          })}
        </div>

        <PointDropdownMenu
          {...contextMenu.menuProps}
          container={portalContainer ?? undefined}
          aria-label={
            contextTargetNote !== null ? notesNoteActionsAria(contextTargetNote.title, locale) : undefined
          }
        >
          {contextTargetNote !== null
            ? renderNoteMenuItems(contextTargetNote, closeContextMenu)
            : null}
        </PointDropdownMenu>

        {remainingCount > 0 ? (
          <div ref={loadMoreRef} className="notes-stream-more">
            <Button
              variant="secondary"
              size="sm"
              onClick={() => setVisibleCount((prev) => prev + NOTES_STREAM_BATCH_SIZE)}
            >
              {notesLoadMoreLabel(remainingCount, locale)}
            </Button>
          </div>
        ) : null}
      </>
    )
  }

  return (
    <div ref={stageRef} className="notes-stream-stage flex-col flex-1">
      <div className="notes-stream-inner flex-col gap-3 w-full min-w-0">
        {showStreamHeader ? (
          <div className="notes-stream-header flex-between min-w-0">
            <div className="notes-stream-scope flex-row flex-1 min-w-0">
              {foldersTrigger !== undefined ? (
                <div className="notes-stream-folders-slot shrink-0">{foldersTrigger}</div>
              ) : null}

              {showScopeLabel ? (
                <nav className="notes-breadcrumb notes-stream-breadcrumb flex-row min-w-0" aria-label={t(NOTES_COPY.scopeBreadcrumbLabel)}>
                  {folderSegments.length === 0 ? (
                    <span className="notes-scope-title nowrap">{t(NOTES_COPY.allNotes)}</span>
                  ) : (
                    <>
                      <button type="button" className="notes-breadcrumb-btn" onClick={onSelectAllNotes}>
                        {t(NOTES_COPY.allNotes)}
                      </button>
                      {folderSegments.map((seg, idx) => {
                        const isLast = idx === folderSegments.length - 1
                        return (
                          <span key={seg.path} className="notes-breadcrumb-seg shrink-0 min-w-0">
                            <span className="notes-breadcrumb-sep" aria-hidden="true">/</span>
                            <button
                              type="button"
                              className={`notes-breadcrumb-btn${isLast ? ' is-current' : ''}`}
                              aria-current={isLast ? 'location' : undefined}
                              onClick={() => onSelectFolder(seg.path)}
                            >
                              {seg.label}
                            </button>
                          </span>
                        )
                      })}
                    </>
                  )}
                  <span className="notes-scope-count shrink-0 tabular-nums">{notes.length}</span>
                </nav>
              ) : null}
            </div>

            {showStreamSearch ? (
              <div className="notes-stream-filters">
                <div className="notes-stream-search">
                  <SearchBox
                    surface="subtle"
                    size="sm"
                    value={query}
                    onChange={onQueryChange}
                    placeholder={t(NOTES_COPY.searchPlaceholder)}
                    ariaLabel={t(NOTES_COPY.searchPlaceholder)}
                  />
                </div>
              </div>
            ) : null}
          </div>
        ) : null}

        {renderBody()}
      </div>
    </div>
  )
}
