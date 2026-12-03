/**
 * Unified Note Card Stream (`NoteStreamView`):
 * - Hairline Quiet Surface paper canvas (`max-width: 760px`) with crisp `1px`
 *   bottom dividers instead of heavy grey full-border card boxes;
 * - Optional folder-scope breadcrumb when browsing a subfolder so users can jump
 *   up to any parent folder or All Notes in one click;
 * - Single-row scrollable tag filter bar (`Tabs(variant="pills", size="sm")` +
 *   `<TabsList scrollable>` + `<TabCount>`) scoped to the active folder;
 * - Cards ordered by `modifiedAt` descending, displaying `modifiedAt` on each card;
 *   single-click opens/reuses preview tab (`onSelectNote`), double-click opens and
 *   pins tab (`onOpenNotePinned`);
 * - Sibling-slot card a11y (`<article className="notes-card">` with `<button className="notes-card-main">`
 *   and sibling `<div className="notes-card-meta">` containing a clickable folder badge `<button>`
 *   and neutral `<Badge>` tags — zero nested `<button>`);
 * - Incremental rendering in batches of `NOTES_STREAM_BATCH_SIZE` (80) with a "Show more" button;
 * - Cross-folder search rescue button when a subfolder search yields 0 local matches but
 *   matches exist elsewhere in the Vault.
 * Fast Refresh compliant: exports only React components and TS types.
 */
import { useEffect, useState, type ReactNode } from 'react'
import {
  Badge,
  Button,
  EmptyState,
  HelmxIcon,
  Stack,
  TabCount,
  Tabs,
  TabsList,
  TabsTrigger,
} from '@helmx/ui'
import { usePluginTranslator } from '@helmx/plugin-client'
import type { HelmxLocale } from '@helmx/protocol/browser'
import {
  NOTES_STREAM_BATCH_SIZE,
  formatModifiedTimestamp,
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
  onSelectTag: (tag: string) => void
  onSelectFolder: (folder: string) => void
  onSelectAllNotes: () => void
  onSelectNote: (notePath: string) => void
  onOpenNotePinned: (notePath: string) => void
  onResetFilters: () => void
  onRescueSearchInAllNotes: () => void
  onOpenAssistant: () => void
}

const ALL_TAGS_TAB_VALUE = '__all__'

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
  onSelectTag,
  onSelectFolder,
  onSelectAllNotes,
  onSelectNote,
  onOpenNotePinned,
  onResetFilters,
  onRescueSearchInAllNotes,
  onOpenAssistant,
}: NoteStreamViewProps): ReactNode {
  const t = usePluginTranslator()
  const [visibleCount, setVisibleCount] = useState(NOTES_STREAM_BATCH_SIZE)

  useEffect(() => {
    setVisibleCount(NOTES_STREAM_BATCH_SIZE)
  }, [folder, tagFilter, query])

  const folderSegments = splitFolderSegments(folder)
  const hasFilters = tagFilter !== '' || query.trim() !== ''
  const showCrossFolderRescue =
    notes.length === 0 && folder !== '' && query.trim() !== '' && globalSearchMatchCount > 0

  const tagItems: readonly NoteTagCount[] =
    tagFilter !== '' && !tags.some((item) => item.tag === tagFilter)
      ? [{ tag: tagFilter, count: 0 }, ...tags]
      : tags

  const visibleNotes = notes.slice(0, visibleCount)
  const remainingCount = Math.max(0, notes.length - visibleNotes.length)

  return (
    <div className="notes-stream-stage">
      <div className="notes-stream-inner">
        {folderSegments.length > 0 ? (
          <nav
            className="notes-breadcrumb notes-stream-breadcrumb"
            aria-label={t(NOTES_COPY.scopeBreadcrumbLabel)}
          >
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
            <span className="notes-scope-count tabular-nums">{notes.length}</span>
          </nav>
        ) : null}

        {tagItems.length > 0 ? (
          <div className="notes-tag-bar">
            <Tabs
              value={tagFilter === '' ? ALL_TAGS_TAB_VALUE : tagFilter}
              onValueChange={(nextValue) =>
                onSelectTag(nextValue === ALL_TAGS_TAB_VALUE ? '' : nextValue)
              }
              variant="pills"
              size="sm"
            >
              <TabsList scrollable aria-label={t(NOTES_COPY.tagFilterLabel)}>
                <TabsTrigger value={ALL_TAGS_TAB_VALUE}>
                  <span>{t(NOTES_COPY.allTags)}</span>
                  <TabCount>{scopedNoteCount}</TabCount>
                </TabsTrigger>
                {tagItems.map((item) => (
                  <TabsTrigger key={item.tag} value={item.tag}>
                    <span>{item.tag}</span>
                    <TabCount>{item.count}</TabCount>
                  </TabsTrigger>
                ))}
              </TabsList>
            </Tabs>
          </div>
        ) : null}

        {totalNoteCount === 0 ? (
          <EmptyState
            prominent
            icon="notebook-pen"
            title={t(NOTES_COPY.emptyVaultTitle)}
            hint={t(NOTES_COPY.emptyVaultHint)}
            action={
              <Button variant="secondary" size="sm" icon="notebook-pen" onClick={onOpenAssistant}>
                {t(NOTES_COPY.openAssistant)}
              </Button>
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
                folder !== '' ? (
                  <Button variant="secondary" size="sm" onClick={onSelectAllNotes}>
                    {t(NOTES_COPY.allNotes)}
                  </Button>
                ) : undefined
              }
            />
          )
        ) : (
          <>
            <div className="notes-card-stream" role="list">
              {visibleNotes.map((item) => {
                const modifiedTs = formatModifiedTimestamp(item.modifiedAt, locale)
                const hasMeta = item.folder !== '' || item.tags.length > 0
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
                        {modifiedTs !== '' ? (
                          <span className="notes-card-time tabular-nums">{modifiedTs}</span>
                        ) : null}
                      </div>
                      {item.excerpt !== '' ? (
                        <p className="notes-card-excerpt">{item.excerpt}</p>
                      ) : null}
                    </button>
                    {hasMeta ? (
                      <div className="notes-card-meta">
                        {item.folder !== '' ? (
                          <button
                            type="button"
                            className="notes-card-folder"
                            title={item.folder}
                            onClick={() => onSelectFolder(item.folder)}
                          >
                            <HelmxIcon name="folder" size={11} />
                            <span className="mono">{item.folder}</span>
                          </button>
                        ) : null}
                        {item.tags.slice(0, 6).map((tag) => (
                          <Badge key={tag} tone="neutral">
                            {tag}
                          </Badge>
                        ))}
                        {item.tags.length > 6 ? (
                          <Badge tone="neutral" className="tabular-nums">
                            {`+${item.tags.length - 6}`}
                          </Badge>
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
