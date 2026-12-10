/**
 * Unified Note Card Stream (`NoteStreamView`):
 * Hairline Quiet Surface paper canvas with folder-scope breadcrumb, searchable `# Tags`
 * Popover filter, incremental card batches, and cross-folder search rescue.
 * Fast Refresh compliant: exports only React components and TS types.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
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
  Popover,
  PopoverContent,
  PopoverHeader,
  PopoverItem,
  PopoverPortal,
  PopoverTrigger,
  SearchBox,
  Stack,
  useArrowItemNavigation,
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
  type NoteTagCount,
} from './models.ts'
import {
  NOTES_COPY,
  notesLoadMoreLabel,
  notesNoteActionsAria,
  notesSearchAllMatchesLabel,
} from './copy.ts'

export interface NoteStreamViewProps {
  locale: HelmxLocale
  folder: string
  totalNoteCount: number
  scopedNoteCount: number
  notes: readonly NoteSummary[]
  tags: readonly NoteTagCount[]
  tagFilter: string
  query: string
  searchSnippetsByPath?: Readonly<Record<string, string>>
  globalSearchMatchCount: number
  creating?: boolean
  active?: boolean
  portalContainer?: HTMLElement | null
  foldersTrigger?: ReactNode
  onQueryChange?: (query: string) => void
  onSelectTag: (tag: string) => void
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

const MAX_VISIBLE_CARD_TAGS = 3

export function NoteStreamView({
  locale,
  folder,
  totalNoteCount,
  scopedNoteCount,
  notes,
  tags,
  tagFilter,
  query,
  searchSnippetsByPath,
  globalSearchMatchCount,
  creating = false,
  active = true,
  portalContainer,
  foldersTrigger,
  onQueryChange,
  onSelectTag,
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
  const [tagPopoverOpen, setTagPopoverOpen] = useState(false)
  const [tagSearch, setTagSearch] = useState('')
  const stageRef = useRef<HTMLDivElement | null>(null)
  const loadMoreRef = useRef<HTMLDivElement | null>(null)
  const streamNav = useArrowItemNavigation<HTMLDivElement>({
    itemSelector: '.notes-card-main',
    rowSelector: '.notes-card',
    rowActionSelector: '.notes-card-more-btn',
    orientation: 'vertical',
    roving: true,
  })

  useEffect(() => {
    setVisibleCount(NOTES_STREAM_BATCH_SIZE)
  }, [folder, tagFilter, query])

  const handleTagPopoverOpenChange = (open: boolean): void => {
    setTagPopoverOpen(open)
    if (!open) setTagSearch('')
  }

  const folderSegments = splitFolderSegments(folder)
  const hasFilters = tagFilter !== '' || query.trim() !== ''
  const showCrossFolderRescue =
    notes.length === 0 && folder !== '' && query.trim() !== '' && globalSearchMatchCount > 0

  const tagItems: readonly NoteTagCount[] =
    tagFilter !== '' && !tags.some((item) => item.tag === tagFilter)
      ? [{ tag: tagFilter, count: 0 }, ...tags]
      : tags

  const normalizedTagSearch = tagSearch.trim().toLowerCase()
  const filteredTagItems = useMemo(
    () =>
      normalizedTagSearch === ''
        ? tagItems
        : tagItems.filter((item) => item.tag.toLowerCase().includes(normalizedTagSearch)),
    [tagItems, normalizedTagSearch],
  )

  const showScopeLabel = totalNoteCount > 0 || folderSegments.length > 0 || tagFilter !== ''
  const showStreamSearch = onQueryChange !== undefined && (totalNoteCount > 0 || query.trim() !== '')
  const showStreamHeader = showScopeLabel || showStreamSearch || foldersTrigger !== undefined || tagItems.length > 0
  const visibleNotes = notes.slice(0, visibleCount)
  const remainingCount = Math.max(0, notes.length - visibleNotes.length)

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

    const hasNoteMenu =
      onRequestRenameNote !== undefined ||
      onRequestMoveNote !== undefined ||
      onRequestDeleteNote !== undefined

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
            const visibleTags = item.tags.slice(0, MAX_VISIBLE_CARD_TAGS)
            const extraTagCount = Math.max(0, item.tags.length - MAX_VISIBLE_CARD_TAGS)
            const matchSnippet = query.trim() !== '' ? searchSnippetsByPath?.[item.path] : undefined
            const previewText =
              matchSnippet !== undefined && matchSnippet !== ''
                ? matchSnippet
                : item.preview !== undefined && item.preview !== ''
                  ? item.preview
                  : item.excerpt
            return (
              <article key={item.path} className="notes-card flex-col" role="listitem">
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
                  {previewText !== '' ? <p className="notes-card-excerpt">{previewText}</p> : null}
                </button>
                {hasNoteMenu ? (
                  <DropdownMenu>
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
                        {onRequestRenameNote !== undefined ? (
                          <DropdownMenuItem
                            icon="edit-3"
                            onSelect={() => onRequestRenameNote(item.path, item.title)}
                          >
                            {t(NOTES_COPY.renameNote)}
                          </DropdownMenuItem>
                        ) : null}
                        {onRequestMoveNote !== undefined ? (
                          <DropdownMenuItem
                            icon="folder"
                            onSelect={() => onRequestMoveNote(item.path, item.title)}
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
                              onSelect={() => onRequestDeleteNote(item.path, item.title)}
                            >
                              {t(NOTES_COPY.delete)}
                            </DropdownMenuItem>
                          </>
                        ) : null}
                      </DropdownMenuContent>
                    </DropdownMenuPortal>
                  </DropdownMenu>
                ) : null}
                {relFolder !== '' || visibleTags.length > 0 ? (
                  <div className="notes-card-meta flex-row flex-wrap">
                    {relFolder !== '' ? (
                      <button
                        type="button"
                        className="notes-card-folder"
                        title={item.folder}
                        onClick={() => onSelectFolder(item.folder)}
                      >
                        <HelmxIcon name="folder" size={11} />
                        <span className="mono truncate">{relFolder}</span>
                      </button>
                    ) : null}
                    {visibleTags.map((tag) => (
                      <button
                        key={tag}
                        type="button"
                        className={`notes-card-tag${tagFilter === tag ? ' is-active' : ''}`}
                        onClick={() => onSelectTag(tag)}
                      >
                        {`#${tag}`}
                      </button>
                    ))}
                    {extraTagCount > 0 ? (
                      <span className="notes-card-tag-more text-muted tabular-nums">{`+${extraTagCount}`}</span>
                    ) : null}
                  </div>
                ) : null}
              </article>
            )
          })}
        </div>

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

            {showStreamSearch || tagFilter !== '' || tagItems.length > 0 ? (
              <div className="notes-stream-filters">
                {tagFilter !== '' ? (
                  <span className="notes-active-tag-chip">
                    <span className="notes-active-tag-label truncate">{`#${tagFilter}`}</span>
                    <IconButton
                      icon="x"
                      size="xs"
                      variant="ghost"
                      label={t(NOTES_COPY.clearTagFilter)}
                      onClick={() => onSelectTag('')}
                    />
                  </span>
                ) : null}

                {tagItems.length > 0 ? (
                  <Popover open={tagPopoverOpen} onOpenChange={handleTagPopoverOpenChange}>
                    <PopoverTrigger asChild>
                      <Button
                        variant="ghost"
                        size="sm"
                        icon="list-filter"
                        className={`notes-tag-popover-trigger${tagFilter !== '' ? ' is-filtered' : ''}`}
                        aria-label={t(NOTES_COPY.tagFilterLabel)}
                      >
                        {t(NOTES_COPY.tagFilterButton)}
                      </Button>
                    </PopoverTrigger>
                    <PopoverPortal container={portalContainer ?? undefined}>
                      <PopoverContent portalled={false} align="end" sideOffset={6} className="notes-tag-popover flex-col">
                        <PopoverHeader
                          title={t(NOTES_COPY.tagFilterButton)}
                          subtitle={<span className="tabular-nums">{scopedNoteCount}</span>}
                          divider
                        />
                        {tagItems.length > 6 ? (
                          <div className="notes-tag-popover-search shrink-0">
                            <SearchBox
                              surface="subtle"
                              size="sm"
                              value={tagSearch}
                              onChange={setTagSearch}
                              placeholder={t(NOTES_COPY.tagSearchPlaceholder)}
                              ariaLabel={t(NOTES_COPY.tagSearchPlaceholder)}
                            />
                          </div>
                        ) : null}
                        <div className="notes-tag-popover-list flex-col">
                          {normalizedTagSearch === '' ? (
                            <PopoverItem
                              active={tagFilter === ''}
                              selected={tagFilter === ''}
                              trailing={<span className="notes-tag-popover-count text-muted tabular-nums">{scopedNoteCount}</span>}
                              onClick={() => {
                                onSelectTag('')
                                handleTagPopoverOpenChange(false)
                              }}
                            >
                              {t(NOTES_COPY.allTags)}
                            </PopoverItem>
                          ) : null}
                          {filteredTagItems.length === 0 ? (
                            <div className="notes-tag-popover-empty text-muted">{t(NOTES_COPY.noMatchingTags)}</div>
                          ) : (
                            filteredTagItems.map((item) => {
                              const selected = tagFilter === item.tag
                              return (
                                <PopoverItem
                                  key={item.tag}
                                  active={selected}
                                  selected={selected}
                                  trailing={<span className="notes-tag-popover-count text-muted tabular-nums">{item.count}</span>}
                                  onClick={() => {
                                    onSelectTag(item.tag)
                                    handleTagPopoverOpenChange(false)
                                  }}
                                >
                                  {`#${item.tag}`}
                                </PopoverItem>
                              )
                            })
                          )}
                        </div>
                      </PopoverContent>
                    </PopoverPortal>
                  </Popover>
                ) : null}

                {showStreamSearch ? (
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
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}

        {renderBody()}
      </div>
    </div>
  )
}
