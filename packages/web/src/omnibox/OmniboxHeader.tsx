import React from 'react'
import { Badge, Button, DialogClose, HelmxIcon, LoadingState, SearchBox } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'

export interface OmniboxHeaderProps {
  query: string
  onQueryChange: (next: string) => void
  searching: boolean
  listboxId: string
  ariaExpanded: boolean
  activeDescendantId: string | undefined
  attachInputRef: (el: HTMLInputElement | null) => void
  onCleared: () => void
  contextOnly: boolean
  contextSuspended: boolean
  surfaceLabel: string
  surfaceIcon?: string
  onClearContextOnly: () => void
}

export function OmniboxHeader({
  query,
  onQueryChange,
  searching,
  listboxId,
  ariaExpanded,
  activeDescendantId,
  attachInputRef,
  onCleared,
  contextOnly,
  contextSuspended,
  surfaceLabel,
  surfaceIcon,
  onClearContextOnly,
}: OmniboxHeaderProps): React.JSX.Element {
  const { t } = useWebLocale()
  const placeholder =
    contextOnly && !contextSuspended && surfaceLabel !== ''
      ? t('modals.omnibox.contextSearchPlaceholder', { label: surfaceLabel })
      : t('modals.palette.searchPlaceholder')

  return (
    <div className="palette-header">
      <div className="palette-search-wrap">
        {contextOnly && surfaceLabel !== '' && (
          <span
            className={`helmx-toolbar-pill helmx-toolbar-pill--accent omnibox-context-pill${contextSuspended ? ' is-suspended' : ''}`}
            data-omnibox-context-pill="active"
            data-suspended={contextSuspended ? 'true' : undefined}
          >
            <span className="helmx-toolbar-pill-main omnibox-context-pill-label" title={surfaceLabel}>
              {surfaceIcon !== undefined && <HelmxIcon name={surfaceIcon} size={12} />}
              <span className="omnibox-context-pill-text">
                {t('modals.omnibox.contextPill', { label: surfaceLabel })}
              </span>
            </span>
            <button
              type="button"
              className="helmx-toolbar-pill-clear"
              aria-label={t('modals.omnibox.contextPillClear', { label: surfaceLabel })}
              title={t('modals.omnibox.contextPillClear', { label: surfaceLabel })}
              onClick={onClearContextOnly}
            >
              <HelmxIcon name="x" size={11} />
            </button>
          </span>
        )}
        <SearchBox
          surface="frameless"
          className="palette-search-box"
          icon={<HelmxIcon name="search" size={15} />}
          clearable
          clearLabel={t('modals.palette.clearSearch')}
          onCleared={onCleared}
          inputRef={attachInputRef}
          inputRole="combobox"
          ariaAutocomplete="list"
          ariaControls={listboxId}
          ariaExpanded={ariaExpanded}
          {...(activeDescendantId !== undefined ? { ariaActiveDescendant: activeDescendantId } : {})}
          ariaLabel={t('modals.palette.searchAria')}
          placeholder={placeholder}
          value={query}
          onChange={onQueryChange}
        />
      </div>
      {searching && (
        <LoadingState label={t('modals.palette.searching')} iconSize={12} className="palette-searching" />
      )}
      <DialogClose asChild>
        <Button
          variant="ghost"
          size="xs"
          className="palette-close-btn"
          aria-label={t('common.close')}
        >
          <Badge tone="neutral" className="palette-close-desktop">{t('modals.palette.escToClose')}</Badge>
          <span className="palette-close-mobile">
            <HelmxIcon name="x" size={13} />
            <span className="palette-close-mobile-label">{t('common.close')}</span>
          </span>
        </Button>
      </DialogClose>
    </div>
  )
}
