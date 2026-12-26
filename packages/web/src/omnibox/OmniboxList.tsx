import React from 'react'
import { Button, HelmxIcon, VirtualRows } from '@helmx/ui'
import type { ResolvedTarget } from '../lib/types.js'
import { omniboxGroupLabelKey } from './omnibox-labels.js'
import { OmniboxRow, type OmniboxRowProps } from './OmniboxRow.js'
import type { DedicatedOmniboxScope, OmniboxItem, OmniboxSection } from './types.js'

export interface OmniboxListProps extends Omit<OmniboxRowProps,
  'item' | 'idx' | 'isSelected' | 'optionCount' | 'optionId' | 'rename'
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
  listboxId, rows, sections, selectedIdx, rename, rowIndexById, onSectionAction, onOpenDirectory,
  onJumpScope, onEnableContextOnly, showLoadMore = false, onLoadMore, ...rowProps
}: OmniboxListProps): React.JSX.Element | null {
  if (rows.length === 0 && !showLoadMore) return null
  const { onHover, t } = rowProps
  const virtual = rows.length > 60 && rows[0]?.scope === 'activity'
  const renameIdx = rename ? rowIndexById.get(rename.id) ?? -1 : -1
  const renderItem = (item: OmniboxItem) => {
    const idx = rowIndexById.get(item.id) ?? -1
    return (
      <OmniboxRow
        key={item.id} item={item} idx={idx} isSelected={idx === selectedIdx} optionCount={virtual ? rows.length : undefined}
        {...rowProps} rename={rename?.id === item.id ? rename : undefined} optionId={`${listboxId}-opt-${idx}`}
      />
    )
  }
  const actionRow = (id: string, label: string, run: () => void) => {
    const idx = rowIndexById.get(id)
    const selected = idx !== undefined && idx === selectedIdx
    const more = id === 'omnibox:load-more'
    return (
      <div className={more ? 'omnibox-load-more' : 'omnibox-action-row-wrap'}>
        <Button
          variant="inline" size="xs" id={idx === undefined ? undefined : `${listboxId}-opt-${idx}`}
          role="option" aria-selected={selected} tabIndex={-1}
          data-idx={idx} data-omnibox-id={id} data-omnibox-load-more={more ? 'true' : undefined}
          className={`${more ? 'omnibox-load-more-btn' : 'omnibox-view-all-btn'} omnibox-action-row${selected ? ' is-selected' : ''}`}
          onMouseEnter={(e) => onHover(id, e.clientX, e.clientY, false)}
          onMouseMove={(e) => onHover(id, e.clientX, e.clientY, true)}
          onClick={run}
        >
          {label}
        </Button>
      </div>
    )
  }

  return (
    <div id={listboxId} role="listbox" aria-label={t('modals.palette.resultsAria')} className="palette-listbox">
      {sections.map((section, sectionIdx) => {
        const start = section.items.length ? rowIndexById.get(section.items[0]!.id) ?? 0 : 0
        const prevZone = sectionIdx > 0 ? sections[sectionIdx - 1]?.zone : undefined
        const showAsyncDivider = section.zone === 'async' && prevZone !== undefined && prevZone !== 'async'
        const sectionReactKey = section.sectionId ?? section.key
        const viewAllId = `omnibox:view-all:${sectionReactKey}`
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
            {section.viewAllScope !== undefined && actionRow(viewAllId,
              t('modals.omnibox.viewAll', { count: section.totalCount }), () => onJumpScope(section.viewAllScope!))}
          </React.Fragment>
        )
      })}
      {showLoadMore && onLoadMore && actionRow('omnibox:load-more', t('modals.omnibox.loadMore'), onLoadMore)}
    </div>
  )
}
