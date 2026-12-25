import React from 'react'
import { Button, HelmxIcon, VirtualRows } from '@helmx/ui'
import type { ResolvedTarget } from '../lib/types.js'
import { omniboxGroupLabelKey } from './omnibox-labels.js'
import { OmniboxRow, type OmniboxRowProps } from './OmniboxRow.js'
import type { DedicatedOmniboxScope, OmniboxItem, OmniboxSection } from './types.js'

export interface OmniboxListProps extends Pick<
  OmniboxRowProps,
  | 'searchText' | 'navRowTitle' | 'background' | 't'
  | 'onExecute' | 'onCloseTab' | 'onPreviewItem' | 'onStartRename' | 'onCommitRename'
  | 'onCancelRename' | 'onToggleArchive' | 'onCopyText' | 'onDismissIndicator' | 'onHover' | 'onPaneAction' | 'allowSplit'
> {
  listboxId: string
  rows: ReadonlyArray<OmniboxItem>
  sections: ReadonlyArray<OmniboxSection>
  selectedIdx: number
  rename: OmniboxRowProps['rename'] | null
  onRenameChange: (draft: string) => void
  rowIndexById: ReadonlyMap<string, number>
  onSectionAction?: (actionId: 'mark-all-done-read') => void
  onOpenDirectory?: (target: ResolvedTarget) => void
  onJumpScope: (scope: DedicatedOmniboxScope) => void
  onEnableContextOnly?: () => void
  showLoadMore?: boolean
  onLoadMore?: () => void
}

export function OmniboxList({
  listboxId, rows, sections, searchText, selectedIdx, rename, onRenameChange, rowIndexById,
  navRowTitle, background, t, onExecute, onCloseTab, onPreviewItem, onStartRename, onCommitRename,
  onCancelRename, onToggleArchive, onCopyText, onDismissIndicator, onSectionAction, onOpenDirectory,
  onHover, onPaneAction, allowSplit, onJumpScope, onEnableContextOnly, showLoadMore = false, onLoadMore,
}: OmniboxListProps): React.JSX.Element | null {
  if (rows.length === 0 && !showLoadMore) return null
  const virtual = rows.length > 60 && rows[0]?.scope === 'activity'
  const renameIdx = rename ? rowIndexById.get(rename.id) ?? -1 : -1
  const renderItem = (item: OmniboxItem) => {
    const idx = rowIndexById.get(item.id) ?? -1
    return (
      <OmniboxRow
        key={item.id} item={item} idx={idx} isSelected={idx === selectedIdx} optionCount={virtual ? rows.length : undefined}
        rename={rename?.id === item.id ? rename : undefined} onRenameChange={onRenameChange} optionId={`${listboxId}-opt-${idx}`}
        searchText={searchText} navRowTitle={navRowTitle} background={background} t={t}
        onExecute={onExecute} onCloseTab={onCloseTab} onPreviewItem={onPreviewItem}
        onStartRename={onStartRename} onCommitRename={onCommitRename} onCancelRename={onCancelRename}
        onToggleArchive={onToggleArchive} onCopyText={onCopyText} onDismissIndicator={onDismissIndicator} onHover={onHover} onPaneAction={onPaneAction} allowSplit={allowSplit}
      />
    )
  }
  const loadMoreId = 'omnibox:load-more'
  const loadMoreIdx = rowIndexById.get(loadMoreId) ?? -1
  const loadMoreSel = loadMoreIdx >= 0 && loadMoreIdx === selectedIdx

  return (
    <div id={listboxId} role="listbox" aria-label={t('modals.palette.resultsAria')} className="palette-listbox">
      {sections.map((section, sectionIdx) => {
        const start = section.items.length ? rowIndexById.get(section.items[0]!.id) ?? 0 : 0
        const prevZone = sectionIdx > 0 ? sections[sectionIdx - 1]?.zone : undefined
        const showAsyncDivider = section.zone === 'async' && prevZone !== undefined && prevZone !== 'async'
        const sectionReactKey = section.sectionId ?? section.key
        const viewAllId = `omnibox:view-all:${sectionReactKey}`
        const viewAllIdx = rowIndexById.get(viewAllId) ?? -1
        const viewAllSel = viewAllIdx >= 0 && viewAllIdx === selectedIdx
        const hasHeaderActions = Boolean(section.filterToSurfaceAction || section.sectionAction || section.directoryAction)

        return (
          <React.Fragment key={sectionReactKey}>
            {showAsyncDivider && <div className="omnibox-zone-divider" role="presentation" />}
            <div className="palette-group-header omnibox-section-head" role="presentation" data-omnibox-section={section.key} data-omnibox-section-id={section.sectionId}>
              <span className="omnibox-section-heading">
                {section.icon !== undefined && <HelmxIcon name={section.icon} size={12} className="omnibox-section-icon" />}
                <span>{section.title ?? t(omniboxGroupLabelKey(section.key))}</span>
                {section.count !== undefined && <span className="omnibox-section-count tabular-nums">{section.count}</span>}
              </span>
              {hasHeaderActions && (
                <span className="omnibox-section-actions">
                  {section.filterToSurfaceAction && onEnableContextOnly && (
                    <Button type="button" variant="inline" size="xs" className="omnibox-filter-surface-btn" data-omnibox-section-filter="true" onClick={onEnableContextOnly}>
                      {section.filterToSurfaceAction.label}
                    </Button>
                  )}
                  {section.sectionAction && onSectionAction && (
                    <Button type="button" variant="inline" size="xs" className="omnibox-view-all-btn" data-omnibox-section-action={section.sectionAction.id} onClick={() => onSectionAction(section.sectionAction!.id)}>
                      {section.sectionAction.label}
                    </Button>
                  )}
                  {section.directoryAction && onOpenDirectory && (
                    <Button type="button" variant="inline" size="xs" className="omnibox-view-all-btn" data-omnibox-directory-btn="true" onClick={() => onOpenDirectory(section.directoryAction!.target)}>
                      {section.directoryAction.label}
                    </Button>
                  )}
                </span>
              )}
            </div>
            {virtual ? (
              <VirtualRows className="omnibox-activity-rows" count={section.items.length} threshold={0} gap={2}
                getKey={(i) => section.items[i]!.id}
                estimateSize={(i) => section.items[i]!.subtitle ? 46 : 32}
                pinnedIndices={[selectedIdx - start, renameIdx - start]}
                renderRow={(i) => renderItem(section.items[i]!)} />
            ) : section.items.map(renderItem)}
            {section.viewAllScope !== undefined && (
              <div className="omnibox-action-row-wrap">
                <Button
                  variant="inline" size="xs" id={viewAllIdx >= 0 ? `${listboxId}-opt-${viewAllIdx}` : undefined}
                  role="option" aria-selected={viewAllSel} tabIndex={-1}
                  data-idx={viewAllIdx >= 0 ? viewAllIdx : undefined} data-omnibox-id={viewAllId}
                  className={`omnibox-view-all-btn omnibox-action-row${viewAllSel ? ' is-selected' : ''}`}
                  onMouseEnter={(e) => onHover(viewAllId, e.clientX, e.clientY, false)}
                  onMouseMove={(e) => onHover(viewAllId, e.clientX, e.clientY, true)}
                  onClick={() => onJumpScope(section.viewAllScope!)}
                >
                  {t('modals.omnibox.viewAll', { count: section.totalCount })}
                </Button>
              </div>
            )}
          </React.Fragment>
        )
      })}
      {showLoadMore && onLoadMore && (
        <div className="omnibox-load-more">
          <Button
            variant="inline" size="xs" id={loadMoreIdx >= 0 ? `${listboxId}-opt-${loadMoreIdx}` : undefined}
            role="option" aria-selected={loadMoreSel} tabIndex={-1}
            data-idx={loadMoreIdx >= 0 ? loadMoreIdx : undefined} data-omnibox-id={loadMoreId} data-omnibox-load-more="true"
            className={`omnibox-load-more-btn omnibox-action-row${loadMoreSel ? ' is-selected' : ''}`}
            onMouseEnter={(e) => onHover(loadMoreId, e.clientX, e.clientY, false)}
            onMouseMove={(e) => onHover(loadMoreId, e.clientX, e.clientY, true)}
            onClick={onLoadMore}
          >
            {t('modals.omnibox.loadMore')}
          </Button>
        </div>
      )}
    </div>
  )
}
