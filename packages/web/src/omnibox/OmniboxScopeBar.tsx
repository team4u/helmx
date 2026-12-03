import React from 'react'
import { HelmxIcon, TabCount, Tabs, TabsList, TabsTrigger } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { omniboxScopeLabelKey } from './omnibox-labels.js'
import { OMNIBOX_SCOPES, type OmniboxScope, type OmniboxScopeCounts } from './types.js'

export interface OmniboxScopeBarProps {
  effectiveScope: OmniboxScope
  scopeCounts: OmniboxScopeCounts
  onSelectScope: (scope: OmniboxScope) => void
  contextOnly?: boolean
  canFilterToSurface?: boolean
  surfaceLabel?: string
  surfaceIcon?: string
  onEnableContextOnly?: () => void
}

export function OmniboxScopeBar({
  effectiveScope,
  scopeCounts,
  onSelectScope,
  contextOnly = false,
  canFilterToSurface = false,
  surfaceLabel,
  surfaceIcon,
  onEnableContextOnly,
}: OmniboxScopeBarProps): React.JSX.Element {
  const { t } = useWebLocale()
  const showContextToggle =
    !contextOnly &&
    canFilterToSurface &&
    surfaceLabel !== undefined &&
    surfaceLabel !== '' &&
    onEnableContextOnly !== undefined

  return (
    <div className="omnibox-scope-bar">
      <Tabs
        variant="pills"
        size="sm"
        value={effectiveScope}
        onValueChange={(value) => {
          if (OMNIBOX_SCOPES.includes(value as OmniboxScope)) {
            onSelectScope(value as OmniboxScope)
          }
        }}
      >
        <TabsList scrollable aria-label={t('modals.omnibox.scope.aria')}>
          {OMNIBOX_SCOPES.map((scope) => (
            <TabsTrigger key={scope} value={scope} data-omnibox-scope={scope}>
              <span>{t(omniboxScopeLabelKey(scope))}</span>
              <TabCount>{scopeCounts[scope]}</TabCount>
            </TabsTrigger>
          ))}
        </TabsList>
      </Tabs>
      {showContextToggle && (
        <button
          type="button"
          className="helmx-toolbar-pill omnibox-context-toggle-btn"
          data-omnibox-context-toggle="true"
          aria-label={t('modals.omnibox.filterToSurfaceAria', { label: surfaceLabel })}
          title={t('modals.omnibox.filterToSurfaceAria', { label: surfaceLabel })}
          onClick={onEnableContextOnly}
        >
          {surfaceIcon !== undefined && <HelmxIcon name={surfaceIcon} size={12} />}
          <span className="omnibox-context-toggle-text">
            {t('modals.omnibox.filterToSurface', { label: surfaceLabel })}
          </span>
        </button>
      )}
    </div>
  )
}
