import React from 'react'
import { resolveLocalizedText, type CommandSpec, type HelmxLocale } from '@helmx/protocol/browser'
import {
  Badge,
  Button,
  DialogClose,
  HelmxIcon,
  IconButton,
  Kbd,
  LoadingState,
  SearchBox,
  Stack,
  StatusLight,
  TabCount,
  Tabs,
  TabsList,
  TabsTrigger,
  formatShortcutDisplay,
  type StatusLightTone,
} from '@helmx/ui'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import type { QualifiedCommand } from '../lib/commands-model.js'
import { formatModShortcut } from '../shell/shortcuts-model.js'
import { PluginUiView } from '../ui/PluginUiView.js'
import { omniboxScopeLabelKey } from './omnibox-labels.js'
import { OMNIBOX_SCOPES, type OmniboxScope, type OmniboxScopeCounts } from './types.js'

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
  splitMode?: boolean
  effectiveScope?: OmniboxScope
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
  splitMode = false,
  effectiveScope = 'all',
}: OmniboxHeaderProps): React.JSX.Element {
  const { t } = useWebLocale()
  const placeholder = splitMode
    ? t('modals.palette.splitModePlaceholder')
    : contextOnly && !contextSuspended && surfaceLabel !== ''
      ? t('modals.omnibox.contextSearchPlaceholder', { label: surfaceLabel })
      : effectiveScope === 'activity'
        ? t('shell.activity.searchPlaceholder')
        : t('modals.palette.searchPlaceholder')

  return (
    <div className="palette-header">
      <div className="palette-search-wrap">
        {splitMode && (
          <Badge tone="accent" className="omnibox-split-mode-badge" data-testid="omnibox-split-mode-badge">
            {t('modals.palette.splitModeBadge')}
          </Badge>
        )}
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
              <Kbd size="sm" desktopOnly>{formatShortcutDisplay('Alt+C')}</Kbd>
            </span>
            <button
              type="button"
              className="helmx-toolbar-pill-clear"
              aria-label={t('modals.omnibox.contextPillClear', { label: surfaceLabel })}
              title={`${t('modals.omnibox.contextPillClear', { label: surfaceLabel })} (${formatShortcutDisplay('Alt+C')})`}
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
        <Button variant="ghost" size="xs" className="palette-close-btn" aria-label={t('common.close')}>
          <Badge tone="neutral" className="palette-close-desktop">
            {t('modals.palette.escToClose')}
          </Badge>
          <span className="palette-close-mobile">
            <HelmxIcon name="x" size={13} />
            <span className="palette-close-mobile-label">{t('common.close')}</span>
          </span>
        </Button>
      </DialogClose>
    </div>
  )
}

export interface OmniboxScopeBarProps {
  effectiveScope: OmniboxScope
  scopeCounts: OmniboxScopeCounts
  visibleScopes?: ReadonlyArray<OmniboxScope>
  activityHighestTone?: StatusLightTone | null
  onSelectScope: (scope: OmniboxScope) => void
  contextOnly?: boolean
  canFilterToSurface?: boolean
  surfaceLabel?: string
  surfaceIcon?: string
  onEnableContextOnly?: () => void
  itemPreviewOpen?: boolean
  canPreview?: boolean
  onToggleItemPreview?: () => void
}

export function OmniboxScopeBar({
  effectiveScope,
  scopeCounts,
  visibleScopes = OMNIBOX_SCOPES,
  activityHighestTone = null,
  onSelectScope,
  contextOnly = false,
  canFilterToSurface = false,
  surfaceLabel,
  surfaceIcon,
  onEnableContextOnly,
  itemPreviewOpen = false,
  canPreview = false,
  onToggleItemPreview,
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
          {visibleScopes.map((scope) => (
            <TabsTrigger key={scope} value={scope} data-omnibox-scope={scope}>
              <span>{t(omniboxScopeLabelKey(scope))}</span>
              {scope === 'activity' && scopeCounts.activity > 0 && activityHighestTone !== null && (
                <StatusLight
                  tone={activityHighestTone}
                  size="sm"
                  decorative
                  className="omnibox-scope-status-dot"
                />
              )}
              <TabCount>{scopeCounts[scope]}</TabCount>
            </TabsTrigger>
          ))}
        </TabsList>
      </Tabs>
      {(showContextToggle || (canPreview && onToggleItemPreview !== undefined)) && (
        <div className="omnibox-scope-bar-actions">
          {showContextToggle && (
            <button
              type="button"
              className="helmx-toolbar-pill omnibox-context-toggle-btn"
              data-omnibox-context-toggle="true"
              aria-label={t('modals.omnibox.filterToSurfaceAria', { label: surfaceLabel })}
              title={`${t('modals.omnibox.filterToSurfaceAria', { label: surfaceLabel })} (${formatShortcutDisplay('Alt+C')})`}
              onClick={onEnableContextOnly}
            >
              {surfaceIcon !== undefined && <HelmxIcon name={surfaceIcon} size={12} />}
              <span className="omnibox-context-toggle-text">
                {t('modals.omnibox.filterToSurface', { label: surfaceLabel })}
              </span>
              <Kbd size="sm" desktopOnly>{formatShortcutDisplay('Alt+C')}</Kbd>
            </button>
          )}
          {canPreview && onToggleItemPreview !== undefined && (
            <IconButton
              icon="eye"
              size="xs"
              variant="ghost"
              className={`omnibox-preview-toggle-btn${itemPreviewOpen ? ' is-active' : ''}`}
              data-omnibox-preview-toggle="true"
              aria-pressed={itemPreviewOpen}
              label={t('modals.omnibox.previewToggle')}
              title={`${t('modals.omnibox.previewToggle')} (${formatShortcutDisplay('Alt+P')})`}
              onClick={onToggleItemPreview}
            />
          )}
        </div>
      )}
    </div>
  )
}

export interface OmniboxFooterProps {
  secondaryActionLabel?: string
  dismissIndicatorLabel?: string
  canCloseTab?: boolean
  canPreview?: boolean
  canRename?: boolean
  canArrowSwitchScope?: boolean
  canRecallQuery?: boolean
  onOpenShortcuts: () => void
}

export function OmniboxFooter({
  secondaryActionLabel,
  dismissIndicatorLabel,
  canCloseTab = false,
  canPreview = false,
  canRename = false,
  canArrowSwitchScope = false,
  canRecallQuery = false,
  onOpenShortcuts,
}: OmniboxFooterProps): React.JSX.Element {
  const { t } = useWebLocale()
  const hints: Array<{ key: string; kbd: string; label: string }> = [
    { key: 'select', kbd: '↑↓', label: t('modals.palette.footerSelect') },
    { key: 'open', kbd: 'Enter', label: t('modals.palette.footerOpen') },
    { key: 'split', kbd: formatModShortcut('Enter'), label: t('modals.palette.footerSplit') },
    ...(dismissIndicatorLabel !== undefined
      ? [{ key: 'dismiss', kbd: formatShortcutDisplay('Alt+M'), label: dismissIndicatorLabel }]
      : []),
    ...(canPreview
      ? [{ key: 'preview', kbd: formatShortcutDisplay('Alt+P'), label: t('modals.omnibox.footerPreview') }]
      : []),
    ...(canRename
      ? [{ key: 'rename', kbd: formatShortcutDisplay('Alt+R'), label: t('modals.omnibox.footerRename') }]
      : []),
    ...(canCloseTab
      ? [{ key: 'close-tab', kbd: formatShortcutDisplay('Alt+W'), label: t('modals.omnibox.footerCloseTab') }]
      : []),
    ...(secondaryActionLabel !== undefined
      ? [{ key: 'secondary', kbd: formatShortcutDisplay('Alt+Enter'), label: secondaryActionLabel }]
      : []),
    ...(canRecallQuery
      ? [{ key: 'recall', kbd: formatShortcutDisplay('Alt+↑'), label: t('modals.omnibox.footerRecallQuery') }]
      : []),
    {
      key: 'scope',
      kbd: canArrowSwitchScope ? '←→' : 'Tab',
      label: t('modals.omnibox.footerSwitchScope'),
    },
    { key: 'close', kbd: 'Esc', label: t('modals.palette.footerClose') },
  ]

  return (
    <div className="palette-footer">
      <div className="palette-footer-hints" aria-hidden="true">
        {hints.map((hint) => (
          <span key={hint.key} className="palette-footer-hint">
            <Kbd size="sm">{hint.kbd}</Kbd>
            <span>{hint.label}</span>
          </span>
        ))}
      </div>
      <Button
        variant="ghost"
        size="xs"
        className="palette-footer-shortcuts-btn"
        onClick={onOpenShortcuts}
      >
        <span>{t('modals.palette.footerShortcuts')}</span>
        <Kbd size="sm">{formatModShortcut('/')}</Kbd>
      </Button>
    </div>
  )
}

export interface OmniboxPreviewProps {
  pluginId: string
  spec: CommandSpec
  matchingCommand: QualifiedCommand | undefined
  conversationId: number | undefined
  locale: HelmxLocale
  t: WebMessageTranslator
  previewRef?: React.RefObject<HTMLDivElement | null>
  onRun: () => void
  onCollapse: () => void
}

export function OmniboxPreview({
  pluginId,
  spec,
  matchingCommand,
  conversationId,
  locale,
  t,
  previewRef,
  onRun,
  onCollapse,
}: OmniboxPreviewProps): React.JSX.Element {
  return (
    <div ref={previewRef} tabIndex={-1} className="palette-preview">
      <div className="palette-preview-header">
        <span className="palette-preview-title">
          {resolveLocalizedText(spec.title, locale)} · {pluginId}
        </span>
        <Stack direction="horizontal" gap="xs" align="center" className="palette-preview-actions">
          {spec.actionId !== undefined && matchingCommand !== undefined && (
            <Button variant="primary" size="sm" onClick={onRun}>
              {t('modals.palette.runAction')}
            </Button>
          )}
          <Button size="sm" onClick={onCollapse} aria-label={t('modals.palette.closePreview')}>
            {t('common.collapse')}
          </Button>
        </Stack>
      </div>
      <PluginUiView
        pluginId={pluginId}
        spec={spec}
        conversationId={conversationId}
        slotProps={conversationId !== undefined ? { conversationId } : undefined}
        label={t('modals.palette.previewLabel', { id: spec.id })}
      />
    </div>
  )
}
