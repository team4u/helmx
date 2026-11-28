import type { KeyboardEvent, ReactNode, RefObject } from 'react'
import { HelmxIcon, IconButton, SearchBox, SegmentedControl } from '@helmx/ui'
import { DEFAULT_MODEL_PICKER_COPY, type ModelPickerControlCopy } from '../model-picker-model.js'

export interface ModelPickerHeaderProps {
  query: string
  onQueryChange: (value: string) => void
  onSearchKeyDown: (event: KeyboardEvent<HTMLInputElement>) => void
  searchInputRef: RefObject<HTMLInputElement | null>
  copy: ModelPickerControlCopy
  hasNextTurnMode: boolean
  isNextTurnMode: boolean
  nextTurnDisabled: boolean
  onSelectNextTurnMode: (next: boolean) => void
  canRefresh: boolean
  refreshing: boolean
  onRefresh: () => void
}

export function ModelPickerHeader({
  query,
  onQueryChange,
  onSearchKeyDown,
  searchInputRef,
  copy,
  hasNextTurnMode,
  isNextTurnMode,
  nextTurnDisabled,
  onSelectNextTurnMode,
  canRefresh,
  refreshing,
  onRefresh,
}: ModelPickerHeaderProps): ReactNode {
  return (
    <div className="composer-model-header">
      <div className="composer-model-search-bar">
        <SearchBox
          variant="default"
          clearable={false}
          clearOnEscape={false}
          className="search-box composer-model-search-input"
          icon={<HelmxIcon name="search" size={13} />}
          inputRef={searchInputRef}
          ariaLabel={copy.searchAria}
          placeholder={copy.searchPlaceholder}
          value={query}
          onChange={onQueryChange}
          onKeyDown={onSearchKeyDown}
        />
      </div>
      {hasNextTurnMode || canRefresh ? (
        <div className="composer-model-header-actions">
          {hasNextTurnMode ? (
            <div className="composer-model-mode-bar">
              <SegmentedControl
                size="sm"
                aria-label={copy.modeBarAria ?? DEFAULT_MODEL_PICKER_COPY.modeBarAria}
                value={isNextTurnMode ? 'nextTurn' : 'default'}
                onValueChange={(nextValue) => {
                  onSelectNextTurnMode(nextValue === 'nextTurn')
                }}
                items={[
                  {
                    value: 'default',
                    label: copy.defaultModeLabel ?? DEFAULT_MODEL_PICKER_COPY.defaultModeLabel ?? 'Default',
                  },
                  {
                    value: 'nextTurn',
                    label: copy.nextTurnModeLabel ?? DEFAULT_MODEL_PICKER_COPY.nextTurnModeLabel ?? 'Next turn only',
                    disabled: nextTurnDisabled,
                  },
                ]}
              />
            </div>
          ) : null}
          {canRefresh ? (
            <IconButton
              icon={<HelmxIcon name="rotate-cw" size={13} className={refreshing ? 'spin-slow' : undefined} />}
              variant="ghost"
              size="sm"
              className="composer-model-refresh-btn"
              disabled={refreshing}
              label={copy.refreshCatalog}
              title={copy.refreshCatalog}
              onClick={(e) => {
                e.stopPropagation()
                onRefresh()
              }}
            />
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
