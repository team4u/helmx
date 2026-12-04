/**
 * Unified Note Card Stream (`NoteStreamView`):
 * - Hairline Quiet Surface paper canvas (`max-width: 760px`) with crisp `1px`
 *   bottom dividers instead of heavy grey full-border card boxes;
 * - Single-row `28px` stream header merging optional split-pane Folders trigger,
 *   folder-scope breadcrumb + count on the left, and active `#tag` chip + compact
 *   searchable `# Tags` `<Popover>` filter on the right;
 * - Cards ordered by `modifiedAt` descending, displaying compact calendar dates
 *   (`title` holds full timestamp), hiding redundant current-folder badges, and
 *   rendering up to 3 borderless clickable `#tag` buttons;
 * - Sibling-slot card a11y (`<article className="notes-card">` with `<button className="notes-card-main">`
 *   and sibling `<div className="notes-card-meta">` — zero nested `<button>`);
 * - Incremental rendering in batches of `NOTES_STREAM_BATCH_SIZE` (80) with a "Show more" button;
 * - Cross-folder search rescue button when a subfolder search yields 0 local matches but
 *   matches exist elsewhere in the Vault.
 * Fast Refresh compliant: exports only React components and TS types.
 */
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import {
  Button,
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
  globalSearchMatchCount: number
  creating?: boolean
  portalContainer?: HTMLElement | null
  foldersTrigger?: ReactNode
  onSelectTag: (tag: string) => void
  onSelectFolder: (folder: string) => void
  onSelectAllNotes: () => void
  onSelectNote: (notePath: string) => void
  onOpenNotePinned: (notePath: string) => void
  onResetFilters: () => void
  onRescueSearchInAllNotes: () => void
  onCreateNote: () => void
  onOpenAssistant: () => void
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
  globalSearchMatchCount,
  creating = false,
  portalContainer,
  foldersTrigger,
  onSelectTag,
  onSelectFolder,
  onSelectAllNotes,
  onSelectNote,
  onOpenNotePinned,
  onResetFilters,
  onRescueSearchInAllNotes,
  onCreateNote,
  onOpenAssistant,
}: NoteStreamViewProps): ReactNode {
  const t = usePluginTranslator()
  const [visibleCount, setVisibleCount] = useState(NOTES_STREAM_BATCH_SIZE)
  const [tagPopoverOpen, setTagPopoverOpen] = useState(false)
  const [tagSearch, setTagSearch] = useState('')

  useEffect(() => {
    setVisibleCount(NOTES_STREAM_BATCH_SIZE)
  }, [folder, tagFilter, query])

  const handleTagPopoverOpenChange = (open: boolean): void => {
    setTagPopoverOpen(open)
    if (!open) {
      setTagSearch('')
    }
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
  const filteredTagItems = useMemo(() => {
    if (normalizedTagSearch === '') return tagItems
    return tagItems.filter((item) => item.tag.toLowerCase().includes(normalizedTagSearch))
  }, [tagItems, normalizedTagSearch])

  const showScopeLabel = totalNoteCount > 0 || folderSegments.length > 0 || tagFilter !== ''
  const showStreamHeader = showScopeLabel || foldersTrigger !== undefined || tagItems.length > 0

  const visibleNotes = notes.slice(0, visibleCount)
  const remainingCount = Math.max(0, notes.length - visibleNotes.length)

  return (
    <div className="notes-stream-stage">
      <div className="notes-stream-inner">
        {showStreamHeader ? (
          <div className="notes-stream-header">
            <div className="notes-stream-scope">
              {foldersTrigger !== undefined ? (
                <div className="notes-stream-folders-slot">{foldersTrigger}</div>
              ) : null}

              {showScopeLabel ? (
                <nav
                  className="notes-breadcrumb notes-stream-breadcrumb"
                  aria-label={t(NOTES_COPY.scopeBreadcrumbLabel)}
                >
                  {folderSegments.length === 0 ? (
                    <span className="notes-scope-title">{t(NOTES_COPY.allNotes)}</span>
                  ) : (
                    <>
                      <button
                        type="button"
                        className="notes-breadcrumb-btn"
                        onClick={onSelectAllNotes}
                      >
                        {t(NOTES_COPY.allNotes)}
                      </button>
                      {folderSegments.map((seg, idx) => {
                        const isLast = idx === folderSegments.length - 1
                        return (
                          <span key={seg.path} className="notes-breadcrumb-seg">
                            <span className="notes-breadcrumb-sep" aria-hidden="true">
                              /
                            </span>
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
                  <span className="notes-scope-count tabular-nums">{notes.length}</span>
                </nav>
              ) : null}
            </div>

            {tagFilter !== '' || tagItems.length > 0 ? (
              <div className="notes-stream-filters">
                {tagFilter !== '' ? (
                  <span className="notes-active-tag-chip">
                    <span className="notes-active-tag-label">{`#${tagFilter}`}</span>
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
                      <PopoverContent
                        portalled={false}
                        align="end"
                        sideOffset={6}
                        className="notes-tag-popover"
                      >
                        <PopoverHeader
                          title={t(NOTES_COPY.tagFilterButton)}
                          subtitle={<span className="tabular-nums">{scopedNoteCount}</span>}
                          divider
                        />
                        {tagItems.length > 6 ? (
                          <div className="notes-tag-popover-search">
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
                        <div className="notes-tag-popover-list">
                          {normalizedTagSearch === '' ? (
                            <PopoverItem
                              active={tagFilter === ''}
                              selected={tagFilter === ''}
                              trailing={
                                <span className="notes-tag-popover-count tabular-nums">
                                  {scopedNoteCount}
                                </span>
                              }
                              onClick={() => {
                                onSelectTag('')
                                handleTagPopoverOpenChange(false)
                              }}
                            >
                              {t(NOTES_COPY.allTags)}
                            </PopoverItem>
                          ) : null}
                          {filteredTagItems.length === 0 ? (
                            <div className="notes-tag-popover-empty">
                              {t(NOTES_COPY.noMatchingTags)}
                            </div>
                          ) : (
                            filteredTagItems.map((item) => {
                              const selected = tagFilter === item.tag
                              return (
                                <PopoverItem
                                  key={item.tag}
                                  active={selected}
                                  selected={selected}
                                  trailing={
                                    <span className="notes-tag-popover-count tabular-nums">
                                      {item.count}
                                    </span>
                                  }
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
              </div>
            ) : null}
          </div>
        ) : null}

        {totalNoteCount === 0 ? (
          <EmptyState
            prominent
            icon="notebook-pen"
            title={t(NOTES_COPY.emptyVaultTitle)}
            hint={t(NOTES_COPY.emptyVaultHint)}
            action={
              <Stack direction="horizontal" gap="xs" wrap justify="center">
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
                <Button variant="secondary" size="sm" icon="notebook-pen" onClick={onOpenAssistant}>
                  {t(NOTES_COPY.openAssistant)}
                </Button>
              </Stack>
            }
          />
        ) : showCrossFolderRescue ? (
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
        ) : notes.length === 0 ? (
          hasFilters ? (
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
                  {folder !== '' ? (
                    <Button variant="secondary" size="sm" onClick={onSelectAllNotes}>
                      {t(NOTES_COPY.allNotes)}
                    </Button>
                  ) : null}
                </Stack>
              }
            />
          )
        ) : (
          <>
            <div className="notes-card-stream" role="list">
              {visibleNotes.map((item) => {
                const shortTs = formatNoteShortTimestamp(item.modifiedAt)
                const fullTs = formatModifiedTimestamp(item.modifiedAt, locale)
                const relFolder = formatRelativeFolderLabel(item.folder, folder)
                const visibleTags = item.tags.slice(0, MAX_VISIBLE_CARD_TAGS)
                const extraTagCount = Math.max(0, item.tags.length - MAX_VISIBLE_CARD_TAGS)
                const hasMeta = relFolder !== '' || visibleTags.length > 0
                return (
                  <article key={item.path} className="notes-card" role="listitem">
                    <button
                      type="button"
                      className="notes-card-main"
                      onClick={() => onSelectNote(item.path)}
                      onDoubleClick={() => onOpenNotePinned(item.path)}
                    >
                      <div className="notes-card-head">
                        <span className="notes-card-title">{item.title}</span>
                        {shortTs !== '' ? (
                          <span className="notes-card-time tabular-nums" title={fullTs || undefined}>
                            {shortTs}
                          </span>
                        ) : null}
                      </div>
                      {item.excerpt !== '' ? (
                        <p className="notes-card-excerpt">{item.excerpt}</p>
                      ) : null}
                    </button>
                    {hasMeta ? (
                      <div className="notes-card-meta">
                        {relFolder !== '' ? (
                          <button
                            type="button"
                            className="notes-card-folder"
                            title={item.folder}
                            onClick={() => onSelectFolder(item.folder)}
                          >
                            <HelmxIcon name="folder" size={11} />
                            <span className="mono">{relFolder}</span>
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
                          <span className="notes-card-tag-more tabular-nums">
                            {`+${extraTagCount}`}
                          </span>
                        ) : null}
                      </div>
                    ) : null}
                  </article>
                )
              })}
            </div>

            {remainingCount > 0 ? (
              <div className="notes-stream-more">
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
        )}
      </div>
    </div>
  )
}
