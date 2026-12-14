import React from 'react'
import { Button, HelmxIcon } from '@helmx/ui'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import type { ResolvedTarget } from '../lib/types.js'
import type { ConversationBackgroundIndex } from '../shell/conversation-status-model.js'
import { omniboxGroupLabelKey } from './omnibox-labels.js'
import { OmniboxRow } from './OmniboxRow.js'
import type { DedicatedOmniboxScope, OmniboxItem, OmniboxSection } from './types.js'

export interface OmniboxListProps {
  listboxId: string
  rows: ReadonlyArray<OmniboxItem>
  sections: ReadonlyArray<OmniboxSection>
  searchText: string
  selectedIdx: number
  renamingItemId?: string | null
  rowIndexById: ReadonlyMap<string, number>
  navRowTitle: string
  background: ConversationBackgroundIndex
  t: WebMessageTranslator
  onExecute: (item: OmniboxItem, options?: { forceSplit?: boolean; secondary?: boolean }) => void
  onCloseTab?: (tabKey: string) => void
  onPreviewItem?: (item: OmniboxItem) => void
  onStartRename?: (item: OmniboxItem) => void
  onCommitRename?: (item: OmniboxItem, nextTitle: string) => Promise<boolean> | boolean
  onCancelRename?: () => void
  onToggleArchive?: (item: OmniboxItem) => void
  onCopyText?: (text: string) => void
  onDismissIndicator?: (item: OmniboxItem) => void
  onSectionAction?: (actionId: 'mark-all-done-read') => void
  onOpenDirectory?: (target: ResolvedTarget) => void
  onHover: (rowId: string, clientX: number, clientY: number, fromMove: boolean) => void
  onJumpScope: (scope: DedicatedOmniboxScope) => void
  onEnableContextOnly?: () => void
  showLoadMore?: boolean
  onLoadMore?: () => void
}

export function OmniboxList({
  listboxId,
  rows,
  sections,
  searchText,
  selectedIdx,
  renamingItemId = null,
  rowIndexById,
  navRowTitle,
  background,
  t,
  onExecute,
  onCloseTab,
  onPreviewItem,
  onStartRename,
  onCommitRename,
  onCancelRename,
  onToggleArchive,
  onCopyText,
  onDismissIndicator,
  onSectionAction,
  onOpenDirectory,
  onHover,
  onJumpScope,
  onEnableContextOnly,
  showLoadMore = false,
  onLoadMore,
}: OmniboxListProps): React.JSX.Element | null {
  if (rows.length === 0 && !showLoadMore) return null

  const loadMoreRowId = 'omnibox:load-more'
  const loadMoreIdx = rowIndexById.get(loadMoreRowId) ?? -1
  const isLoadMoreSelected = loadMoreIdx >= 0 && loadMoreIdx === selectedIdx

  return (
    <div id={listboxId} role="listbox" aria-label={t('modals.palette.resultsAria')} className="palette-listbox">
      {sections.map((section, sectionIdx) => {
        const prevZone = sectionIdx > 0 ? sections[sectionIdx - 1]?.zone : undefined
        const showAsyncDivider = section.zone === 'async' && prevZone !== undefined && prevZone !== 'async'
        const sectionHeading = section.title ?? t(omniboxGroupLabelKey(section.key))
        const sectionReactKey = section.sectionId ?? section.key
        const viewAllRowId = `omnibox:view-all:${sectionReactKey}`
        const viewAllIdx = rowIndexById.get(viewAllRowId) ?? -1
        const isViewAllSelected = viewAllIdx >= 0 && viewAllIdx === selectedIdx

        return (
          <React.Fragment key={sectionReactKey}>
            {showAsyncDivider && <div className="omnibox-zone-divider" role="presentation" />}
            <div
              className="palette-group-header omnibox-section-head"
              role="presentation"
              data-omnibox-section={section.key}
              data-omnibox-section-id={section.sectionId}
            >
              <span className="omnibox-section-heading">
                {section.icon !== undefined && (
                  <HelmxIcon name={section.icon} size={12} className="omnibox-section-icon" />
                )}
                <span>{sectionHeading}</span>
                {section.count !== undefined && (
                  <span className="omnibox-section-count tabular-nums">{section.count}</span>
                )}
              </span>
              {(section.filterToSurfaceAction !== undefined ||
                section.sectionAction !== undefined ||
                section.directoryAction !== undefined) && (
                <span className="omnibox-section-actions">
                  {section.filterToSurfaceAction !== undefined && onEnableContextOnly !== undefined && (
                    <Button
                      type="button"
                      variant="inline"
                      size="xs"
                      className="omnibox-filter-surface-btn"
                      data-omnibox-section-filter="true"
                      onClick={onEnableContextOnly}
                    >
                      {section.filterToSurfaceAction.label}
                    </Button>
                  )}
                  {section.sectionAction !== undefined && onSectionAction !== undefined && (
                    <Button
                      type="button"
                      variant="inline"
                      size="xs"
                      className="omnibox-view-all-btn"
                      data-omnibox-section-action={section.sectionAction.id}
                      onClick={() => onSectionAction(section.sectionAction!.id)}
                    >
                      {section.sectionAction.label}
                    </Button>
                  )}
                  {section.directoryAction !== undefined && onOpenDirectory !== undefined && (
                    <Button
                      type="button"
                      variant="inline"
                      size="xs"
                      className="omnibox-view-all-btn"
                      data-omnibox-directory-btn="true"
                      onClick={() => onOpenDirectory(section.directoryAction!.target)}
                    >
                      {section.directoryAction.label}
                    </Button>
                  )}
                </span>
              )}
            </div>
            {section.items.map((item) => {
              const idx = rowIndexById.get(item.id) ?? -1
              const isSelected = idx === selectedIdx
              return (
                <OmniboxRow
                  key={item.id}
                  item={item}
                  idx={idx}
                  isSelected={isSelected}
                  isRenaming={renamingItemId === item.id}
                  optionId={`${listboxId}-opt-${idx}`}
                  searchText={searchText}
                  navRowTitle={navRowTitle}
                  background={background}
                  t={t}
                  onExecute={onExecute}
                  onCloseTab={onCloseTab}
                  onPreviewItem={onPreviewItem}
                  onStartRename={onStartRename}
                  onCommitRename={onCommitRename}
                  onCancelRename={onCancelRename}
                  onToggleArchive={onToggleArchive}
                  onCopyText={onCopyText}
                  onDismissIndicator={onDismissIndicator}
                  onHover={onHover}
                />
              )
            })}
            {section.viewAllScope !== undefined && (
              <div className="omnibox-action-row-wrap">
                <Button
                  variant="inline"
                  size="xs"
                  id={viewAllIdx >= 0 ? `${listboxId}-opt-${viewAllIdx}` : undefined}
                  role="option"
                  aria-selected={isViewAllSelected}
                  tabIndex={-1}
                  data-idx={viewAllIdx >= 0 ? viewAllIdx : undefined}
                  data-omnibox-id={viewAllRowId}
                  className={`omnibox-view-all-btn omnibox-action-row${isViewAllSelected ? ' is-selected' : ''}`}
                  onMouseEnter={(e) => onHover(viewAllRowId, e.clientX, e.clientY, false)}
                  onMouseMove={(e) => onHover(viewAllRowId, e.clientX, e.clientY, true)}
                  onClick={() => onJumpScope(section.viewAllScope!)}
                >
                  {t('modals.omnibox.viewAll', { count: section.totalCount })}
                </Button>
              </div>
            )}
          </React.Fragment>
        )
      })}
      {showLoadMore && onLoadMore !== undefined && (
        <div className="omnibox-load-more">
          <Button
            variant="inline"
            size="xs"
            id={loadMoreIdx >= 0 ? `${listboxId}-opt-${loadMoreIdx}` : undefined}
            role="option"
            aria-selected={isLoadMoreSelected}
            tabIndex={-1}
            data-idx={loadMoreIdx >= 0 ? loadMoreIdx : undefined}
            data-omnibox-id={loadMoreRowId}
            data-omnibox-load-more="true"
            className={`omnibox-load-more-btn omnibox-action-row${isLoadMoreSelected ? ' is-selected' : ''}`}
            onMouseEnter={(e) => onHover(loadMoreRowId, e.clientX, e.clientY, false)}
            onMouseMove={(e) => onHover(loadMoreRowId, e.clientX, e.clientY, true)}
            onClick={onLoadMore}
          >
            {t('modals.omnibox.loadMore')}
          </Button>
        </div>
      )}
    </div>
  )
}
