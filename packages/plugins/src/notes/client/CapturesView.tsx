/**
 * Chronological Quick Captures stream (`CapturesView`) with `Tabs(variant="pills")`
 * tag filter bar, hairline Quiet Surface capture cards, and right-side `DetailDrawer`.
 * Fast Refresh compliant: exports only React components and TS types.
 */
import type { MouseEvent, ReactNode } from 'react'
import {
  Badge,
  Button,
  DetailDrawer,
  EmptyState,
  MonoId,
  TabCount,
  Tabs,
  TabsList,
  TabsTrigger,
} from '@helmx/ui'
import { usePluginTranslator } from '@helmx/plugin-client'
import {
  formatNoteTimestamp,
  type NoteReadResult,
  type NoteSummary,
  type NoteTagCount,
} from './models.ts'
import type { HelmxLocale } from '@helmx/protocol/browser'
import type { PendingDeleteTarget } from './useNotesLibraryModel.ts'
import { NoteBodySurface } from './NoteBodySurface.tsx'
import { NOTES_COPY } from './copy.ts'

export interface CapturesViewProps {
  locale: HelmxLocale
  inlineDrawer?: boolean
  totalCaptureCount: number
  captures: readonly NoteSummary[]
  tags: readonly NoteTagCount[]
  tagFilter: string
  query: string
  selectedPath: string
  activeNote: NoteReadResult | undefined
  noteLoading: boolean
  noteError: string | undefined
  editing: boolean
  draftContent: string
  isDirty: boolean
  saving: boolean
  saveConflict: boolean
  saveError: string | undefined
  deleting: boolean
  onSelectTag: (tag: string) => void
  onResetFilters: () => void
  onSelectCapture: (notePath: string) => void
  onCloseDrawer: () => void
  onOpenAssistant: () => void
  onStartEdit: () => void
  onCancelEdit: () => void
  onDraftChange: (value: string) => void
  onSaveEdit: () => void
  onRetryRead: () => void
  onReloadFromDisk: () => void
  onRequestDelete: (target: PendingDeleteTarget) => void
  onLinkClick: (href: string, event: MouseEvent<HTMLAnchorElement>) => void
}

const ALL_TAGS_TAB_VALUE = '__all__'

export function CapturesView({
  locale,
  inlineDrawer,
  totalCaptureCount,
  captures,
  tags,
  tagFilter,
  query,
  selectedPath,
  activeNote,
  noteLoading,
  noteError,
  editing,
  draftContent,
  isDirty,
  saving,
  saveConflict,
  saveError,
  deleting,
  onSelectTag,
  onResetFilters,
  onSelectCapture,
  onCloseDrawer,
  onOpenAssistant,
  onStartEdit,
  onCancelEdit,
  onDraftChange,
  onSaveEdit,
  onRetryRead,
  onReloadFromDisk,
  onRequestDelete,
  onLinkClick,
}: CapturesViewProps): ReactNode {
  const t = usePluginTranslator()
  const hasFilters = tagFilter !== '' || query.trim() !== ''
  const selectedSummary = captures.find((item) => item.path === selectedPath)
  const drawerTitle = activeNote?.title ?? selectedSummary?.title ?? selectedPath
  const drawerTags = activeNote?.tags ?? selectedSummary?.tags ?? []
  const drawerTime =
    activeNote !== undefined
      ? formatNoteTimestamp(activeNote.capturedAt, activeNote.modifiedAt, locale)
      : selectedSummary !== undefined
        ? formatNoteTimestamp(selectedSummary.capturedAt, selectedSummary.modifiedAt, locale)
        : ''

  const drawerFooter =
    activeNote !== undefined ? (
      <>
        <Button
          variant="danger"
          size="sm"
          icon="trash-2"
          disabled={saving || deleting}
          pending={deleting}
          onClick={() => onRequestDelete({ path: activeNote.path, title: activeNote.title })}
        >
          {t(NOTES_COPY.delete)}
        </Button>
        <div className="flex-1" />
        {editing ? (
          <>
            <Button variant="ghost" size="sm" disabled={saving} onClick={onCancelEdit}>
              {t(NOTES_COPY.cancel)}
            </Button>
            <Button
              variant="primary"
              size="sm"
              icon="save"
              disabled={!isDirty || saving}
              pending={saving}
              onClick={onSaveEdit}
            >
              {t(NOTES_COPY.save)}
            </Button>
          </>
        ) : (
          <Button variant="secondary" size="sm" icon="edit" onClick={onStartEdit}>
            {t(NOTES_COPY.edit)}
          </Button>
        )}
      </>
    ) : undefined

  return (
    <div className="notes-captures-stage">
      <div className="notes-captures-inner">
        {tags.length > 0 ? (
          <div className="notes-tag-bar">
            <Tabs
              value={tagFilter === '' ? ALL_TAGS_TAB_VALUE : tagFilter}
              onValueChange={(nextValue) => onSelectTag(nextValue === ALL_TAGS_TAB_VALUE ? '' : nextValue)}
              variant="pills"
              size="sm"
            >
              <TabsList aria-label={t(NOTES_COPY.tagFilterLabel)}>
                <TabsTrigger value={ALL_TAGS_TAB_VALUE}>
                  <span>{t(NOTES_COPY.allTags)}</span>
                  <TabCount>{totalCaptureCount}</TabCount>
                </TabsTrigger>
                {tags.map((item) => (
                  <TabsTrigger key={item.tag} value={item.tag}>
                    <span>{item.tag}</span>
                    <TabCount>{item.count}</TabCount>
                  </TabsTrigger>
                ))}
              </TabsList>
            </Tabs>
          </div>
        ) : null}

        {totalCaptureCount === 0 ? (
          <EmptyState
            prominent
            icon="notebook-pen"
            title={t(NOTES_COPY.emptyCapturesTitle)}
            hint={t(NOTES_COPY.emptyCapturesHint)}
            action={
              <Button variant="secondary" size="sm" icon="notebook-pen" onClick={onOpenAssistant}>
                {t(NOTES_COPY.openAssistant)}
              </Button>
            }
          />
        ) : captures.length === 0 ? (
          <EmptyState
            compact
            icon="search"
            title={t(NOTES_COPY.emptyFilterTitle)}
            hint={t(NOTES_COPY.emptyFilterHint)}
            action={
              hasFilters ? (
                <Button variant="secondary" size="sm" onClick={onResetFilters}>
                  {t(NOTES_COPY.resetFilters)}
                </Button>
              ) : undefined
            }
          />
        ) : (
          <div className="notes-capture-stream" role="list">
            {captures.map((item) => {
              const selected = item.path === selectedPath
              const ts = formatNoteTimestamp(item.capturedAt, item.modifiedAt, locale)
              return (
                <div key={item.path} role="listitem">
                  <button
                    type="button"
                    aria-pressed={selected}
                    className={`notes-capture-item${selected ? ' is-selected' : ''}`}
                    onClick={() => onSelectCapture(item.path)}
                  >
                    <div className="notes-capture-head">
                      <span className="notes-capture-title">{item.title}</span>
                      {ts !== '' ? <span className="notes-capture-time tabular-nums">{ts}</span> : null}
                    </div>
                    {item.excerpt !== '' ? (
                      <p className="notes-capture-excerpt">{item.excerpt}</p>
                    ) : null}
                    {item.tags.length > 0 ? (
                      <div className="notes-capture-tags">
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
                  </button>
                </div>
              )
            })}
          </div>
        )}
      </div>

      <DetailDrawer
        open={selectedPath !== ''}
        onClose={onCloseDrawer}
        inline={inlineDrawer}
        title={drawerTitle}
        meta={selectedPath !== '' ? <MonoId value={selectedPath} /> : undefined}
        belowTitle={
          drawerTime !== '' || drawerTags.length > 0 ? (
            <div className="notes-drawer-meta-row">
              {drawerTime !== '' ? <span className="notes-drawer-time tabular-nums">{drawerTime}</span> : null}
              {drawerTags.map((tag) => (
                <Badge key={tag} tone="neutral">
                  {tag}
                </Badge>
              ))}
            </div>
          ) : undefined
        }
        footer={drawerFooter}
      >
        <NoteBodySurface
          note={activeNote}
          loading={noteLoading}
          error={noteError}
          editing={editing}
          draftContent={draftContent}
          isDirty={isDirty}
          saving={saving}
          saveConflict={saveConflict}
          saveError={saveError}
          onDraftChange={onDraftChange}
          onSave={onSaveEdit}
          onRetryRead={onRetryRead}
          onReloadFromDisk={onReloadFromDisk}
          onLinkClick={onLinkClick}
        />
      </DetailDrawer>
    </div>
  )
}
