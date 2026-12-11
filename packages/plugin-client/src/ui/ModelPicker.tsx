/**
 * Shared `ModelPickerControl` widget (composer / standby / config forms / plugin clients):
 * renders trigger, searchable popover with model tiers + concrete models + inline
 * thinking-level chips, scope switcher, and refresh action.
 *
 * Exports only `ModelPickerControl` and TypeScript types (Fast Refresh compliant).
 */
import { useId, useMemo, type ReactNode } from 'react'
import { MODEL_TIER_PREFIX, type HostModelEntry } from '@helmx/protocol/browser'
import {
  Badge,
  Button,
  HelmxIcon,
  IconButton,
  Kbd,
  Popover,
  PopoverAnchor,
  PopoverContent,
  PopoverHeader,
  PopoverPortal,
  PopoverTrigger,
  SearchBox,
  SegmentedControl,
  useFieldControlProps,
} from '@helmx/ui'
import { useHostModels } from '../conversation-hooks.js'
import { usePluginClientHost } from '../host-port.js'
import {
  DEFAULT_MODEL_PICKER_COPY,
  EMPTY_MODELS,
  EMPTY_TIERS,
  formatModelPickerCopy,
  formatModelRowDisplay,
  formatModelShortName,
  isAgentTurnModelEntry,
  isAgentTurnTierEntry,
  resolveEffectiveThinkingLevel,
  useModelPickerState,
  type ModelPickerControlCopy,
  type ModelPickerControlProps,
  type ModelPickerInitialMode,
  type ModelPickerNextTurnMode,
  type ModelPickerPresetScopeMode,
  type ModelPickerSize,
  type ModelPickerVariant,
} from './model-picker-model.js'

export type {
  ModelPickerControlProps,
  ModelPickerInitialMode,
  ModelPickerNextTurnMode,
  ModelPickerPresetScopeMode,
  ModelPickerSize,
  ModelPickerVariant,
}

export function ModelPickerControl({
  effectiveModel,
  effectiveTierRef,
  activeThinkingLevel,
  variant = 'composer',
  size = 'md',
  invalid,
  className,
  fallbackPanel = 'primary',
  resetLabel,
  resetTitle,
  buttonTitle,
  buttonId,
  buttonAriaLabel,
  placeholderLabel,
  copy: copyOverride,
  popoverSide,
  open: openProp,
  onOpenChange,
  showResetDefault = true,
  renderTrigger,
  enableShortcut = true,
  nextTurnMode,
  presetScopeMode,
  runtimeOverride = false,
  initialMode,
  showThinkingLevels = true,
  allowTiers = true,
  excludeAgentTurnModels = false,
  disabled = false,
  pending = false,
  onNotice,
  onApply,
  onResetDefault,
  onCatalogRefreshed,
  onOpenModelsCenter,
  onReturnFocus,
}: ModelPickerControlProps) {
  // undefined = capability not injected or first load in flight (explicit unknown state)
  const catalog = useHostModels()
  const host = usePluginClientHost()
  const copy: ModelPickerControlCopy = { ...DEFAULT_MODEL_PICKER_COPY, ...copyOverride }
  const models = catalog?.models ?? EMPTY_MODELS
  const tiers = catalog?.modelTiers ?? EMPTY_TIERS
  const catalogUnknown = catalog === undefined
  const resolvedEffectiveModel =
    effectiveModel !== undefined && effectiveModel !== ''
      ? effectiveModel
      : initialMode?.enabled
        ? initialMode.defaultModel
        : undefined

  const state = useModelPickerState({
    catalog,
    host,
    copy,
    fallbackPanel,
    openProp,
    onOpenChange,
    enableShortcut,
    nextTurnMode,
    initialMode,
    showThinkingLevels,
    allowTiers,
    excludeAgentTurnModels,
    disabled,
    pending,
    onNotice,
    onApply,
    onResetDefault,
    onCatalogRefreshed,
  })

  const modelsById = useMemo(() => {
    const map = new Map<string, HostModelEntry>()
    for (const model of models) map.set(model.id, model)
    return map
  }, [models])

  const modelLevelsById = useMemo(() => {
    const map = new Map<string, ReadonlyArray<string>>()
    for (const model of models) {
      if (model.thinkingLevels !== undefined) map.set(model.id, model.thinkingLevels)
    }
    return map
  }, [models])

  const triggerModel = state.hasStagedNextTurn
    ? (state.stagedNextTurnModel ?? resolvedEffectiveModel)
    : resolvedEffectiveModel
  const triggerThinkingInput = state.hasStagedNextTurn
    ? (state.stagedNextTurnThinking ?? (state.stagedNextTurnModel !== undefined ? '' : activeThinkingLevel))
    : activeThinkingLevel
  const canRefresh = host.refreshModels !== undefined
  const isPresetScope = presetScopeMode !== undefined
  const hasScopeSwitcher = nextTurnMode !== undefined || isPresetScope
  const isHeaderNextTurnMode = isPresetScope
    ? presetScopeMode.scope === 'nextTurn'
    : state.activeNextTurnTab
  const headerNextTurnDisabled = isPresetScope ? disabled : state.isNextTurnDisabled
  const shouldShowReset = isPresetScope
    ? showResetDefault && onResetDefault !== undefined
    : state.activeNextTurnTab
      ? state.hasStagedNextTurn
      : showResetDefault && onResetDefault !== undefined
  const activeModeHint = isPresetScope
    ? presetScopeMode.scope === 'nextTurn'
      ? (copy.nextTurnModeHint ?? DEFAULT_MODEL_PICKER_COPY.nextTurnModeHint ?? '')
      : (copy.sessionModeHint ?? DEFAULT_MODEL_PICKER_COPY.sessionModeHint ?? '')
    : state.activeNextTurnTab
      ? (copy.nextTurnModeHint ?? DEFAULT_MODEL_PICKER_COPY.nextTurnModeHint ?? '')
      : ''
  const effectiveResetLabel =
    !isPresetScope && state.activeNextTurnTab
      ? (copy.clearNextTurnLabel ?? DEFAULT_MODEL_PICKER_COPY.clearNextTurnLabel)
      : resetLabel
  const effectiveResetTitle =
    !isPresetScope && state.activeNextTurnTab
      ? (copy.clearNextTurnLabel ?? DEFAULT_MODEL_PICKER_COPY.clearNextTurnLabel)
      : resetTitle
  // List highlight: highlight the tier row when resolved from a tier; button label still shows concrete triggerModel
  const listEffectiveModel =
    !isPresetScope && state.activeNextTurnTab
      ? (state.stagedNextTurnModel ?? effectiveTierRef ?? resolvedEffectiveModel)
      : (effectiveTierRef ?? resolvedEffectiveModel)
  const listActiveThinkingLevel =
    !isPresetScope && state.activeNextTurnTab
      ? (state.stagedNextTurnThinking ?? (state.stagedNextTurnModel !== undefined ? '' : activeThinkingLevel))
      : activeThinkingLevel

  const isFieldVariant = variant === 'field'
  const hasStagedNextTurnInComposer = !isFieldVariant && state.hasStagedNextTurn
  const hasRuntimeOverride = !isFieldVariant && runtimeOverride && !state.hasStagedNextTurn
  const popoverId = useId()
  const listboxId = `${popoverId}-listbox`
  const optionIdFor = (idx: number): string => `${popoverId}-opt-${idx}`
  const activeDescendantId =
    state.activeIndex >= 0 && state.activeIndex < state.filtered.navItems.length
      ? optionIdFor(state.activeIndex)
      : undefined
  const resolvedPopoverSide = popoverSide ?? (isFieldVariant ? 'bottom' : 'top')
  const rootClassName = [
    'composer-picker-root',
    isFieldVariant ? 'helmx-model-picker-field' : undefined,
    isFieldVariant && size === 'sm' ? 'helmx-model-picker-sm' : undefined,
    hasStagedNextTurnInComposer ? 'composer-model-has-next-turn' : undefined,
    className,
  ]
    .filter(Boolean)
    .join(' ')

  // Trigger display resolution
  const currentModel = triggerModel ? modelsById.get(triggerModel) : undefined
  const currentTier =
    triggerModel !== undefined && triggerModel.startsWith(`${MODEL_TIER_PREFIX}/`)
      ? tiers.find((t) => `${MODEL_TIER_PREFIX}/${t.id}` === triggerModel)
      : undefined
  const isTriggerAgentTurn =
    isAgentTurnModelEntry(currentModel) || isAgentTurnTierEntry(currentTier, modelsById)
  const agentTurnBadge = copy.agentTurnBadge ?? DEFAULT_MODEL_PICKER_COPY.agentTurnBadge ?? 'ACP'
  const agentTurnHeader = copy.agentTurnHeader ?? DEFAULT_MODEL_PICKER_COPY.agentTurnHeader ?? 'External agents'
  const rawShortName = formatModelShortName(triggerModel)
  const shortName = rawShortName !== '' ? rawShortName : (placeholderLabel ?? copy.defaultLabel)
  const currentLevels = currentModel?.thinkingLevels ?? currentTier?.thinkingLevels ?? ['off']
  const supportsThinking = showThinkingLevels && currentLevels.some((level) => level !== 'off')
  const displayLevelInput = triggerThinkingInput !== '' ? triggerThinkingInput : (currentTier?.thinkingLevel ?? '')
  const effectiveLevel = resolveEffectiveThinkingLevel(currentLevels, displayLevelInput)
  const showLevel = supportsThinking && effectiveLevel !== '' && effectiveLevel !== 'off'

  const customTrigger = renderTrigger !== undefined ? renderTrigger({ open: state.open, disabled, pending }) : undefined
  const hasCustomTrigger = customTrigger !== null && customTrigger !== undefined && customTrigger !== false

  const fieldProps = useFieldControlProps({
    id: buttonId,
    required: undefined,
    invalid,
    'aria-invalid': undefined,
    'aria-describedby': undefined,
  })
  const resolvedButtonId = buttonId ?? (isFieldVariant ? fieldProps.id : undefined)
  const resolvedInvalid = isFieldVariant
    ? fieldProps['aria-invalid'] === true || fieldProps['aria-invalid'] === 'true'
    : invalid === true
  const resolvedAriaDescribedBy = isFieldVariant ? fieldProps['aria-describedby'] : undefined
  const triggerClassName = isFieldVariant
    ? 'helmx-model-picker-trigger composer-model-button'
    : 'btn btn-ghost btn-sm composer-model-button'
  const labelClassName =
    isFieldVariant && rawShortName === ''
      ? 'composer-model-label helmx-model-picker-placeholder'
      : 'composer-model-label'
  const resolvedTriggerAriaLabel =
    buttonAriaLabel ??
    formatModelPickerCopy(copy.buttonAria, {
      model: shortName,
      level: showLevel ? formatModelPickerCopy(copy.levelSuffix, { level: effectiveLevel }) : '',
    })

  const stagedScope = nextTurnMode?.scope ?? 'nextTurn'
  const badgeText = isFieldVariant
    ? presetScopeMode !== undefined && rawShortName !== ''
      ? presetScopeMode.scope === 'nextTurn'
        ? (copy.tempOverrideBadge ?? DEFAULT_MODEL_PICKER_COPY.tempOverrideBadge)
        : (copy.sessionPresetBadge ?? DEFAULT_MODEL_PICKER_COPY.sessionPresetBadge)
      : undefined
    : state.hasStagedNextTurn
      ? stagedScope === 'session'
        ? (copy.sessionPresetBadge ?? DEFAULT_MODEL_PICKER_COPY.sessionPresetBadge)
        : (copy.tempOverrideBadge ?? DEFAULT_MODEL_PICKER_COPY.tempOverrideBadge)
      : hasRuntimeOverride
        ? (copy.tempOverrideBadge ?? DEFAULT_MODEL_PICKER_COPY.tempOverrideBadge)
        : undefined
  const clearStagedLabel =
    stagedScope === 'session'
      ? (copy.clearStagedSessionLabel ??
        DEFAULT_MODEL_PICKER_COPY.clearStagedSessionLabel ??
        'Clear staged session model switch')
      : (copy.clearNextTurnLabel ?? DEFAULT_MODEL_PICKER_COPY.clearNextTurnLabel ?? 'Clear one-turn override')

  const hasFooter = activeModeHint !== '' || shouldShowReset || state.filtered.navItems.length > 0

  return (
    <span
      className={rootClassName}
      ref={state.rootRef}
      data-next-turn={state.hasStagedNextTurn ? 'true' : undefined}
      data-runtime-override={hasRuntimeOverride ? 'true' : undefined}
    >
      <Popover open={state.open} onOpenChange={state.handlePopoverOpenChange}>
        {renderTrigger !== undefined ? (
          hasCustomTrigger ? (
            <PopoverTrigger asChild>{customTrigger}</PopoverTrigger>
          ) : (
            <PopoverAnchor asChild>
              <span className="helmx-model-picker-anchor" aria-hidden="true" />
            </PopoverAnchor>
          )
        ) : (
          <PopoverTrigger asChild>
            <button
              id={resolvedButtonId}
              type="button"
              role={isFieldVariant ? 'combobox' : undefined}
              aria-haspopup={isFieldVariant ? 'dialog' : undefined}
              aria-controls={isFieldVariant ? popoverId : undefined}
              className={triggerClassName}
              disabled={disabled || pending}
              aria-invalid={isFieldVariant && resolvedInvalid ? true : undefined}
              data-invalid={resolvedInvalid ? 'true' : undefined}
              data-execution-mode={isTriggerAgentTurn ? 'agent_turn' : undefined}
              aria-expanded={state.open}
              aria-describedby={resolvedAriaDescribedBy}
              aria-label={resolvedTriggerAriaLabel}
              title={buttonTitle}
            >
              {pending ? (
                <HelmxIcon name="loader" size={12} className="spin-slow" />
              ) : isTriggerAgentTurn ? (
                <HelmxIcon name="cpu" size={12} className="composer-model-agent-icon" />
              ) : null}
              <span className={labelClassName}>{shortName}</span>
              {showLevel ? <span className="composer-model-level">· {effectiveLevel}</span> : null}
              {badgeText !== undefined ? (
                <Badge tone="neutral" className="composer-model-temp-badge">
                  {badgeText}
                </Badge>
              ) : null}
              <HelmxIcon
                name="chevron-down"
                size={12}
                className={isFieldVariant ? 'helmx-model-picker-chevron' : undefined}
              />
            </button>
          </PopoverTrigger>
        )}
        {!isFieldVariant && renderTrigger === undefined && state.hasStagedNextTurn && !state.isNextTurnDisabled ? (
          <IconButton
            icon={<HelmxIcon name="x" size={12} />}
            variant="ghost"
            size="xs"
            className="composer-model-next-turn-clear"
            disabled={disabled || pending}
            label={clearStagedLabel}
            title={clearStagedLabel}
            onClick={() => nextTurnMode?.onChange(null)}
          />
        ) : null}
        <PopoverPortal>
          <PopoverContent
            id={popoverId}
            ref={state.contentRef}
            tabIndex={-1}
            side={resolvedPopoverSide}
            align="start"
            sideOffset={8}
            collisionPadding={12}
            data-mode={isHeaderNextTurnMode ? 'next-turn' : 'default'}
            className="composer-popover composer-model-popover"
            onOpenAutoFocus={(event) => {
              event.preventDefault()
              const isCoarseTouch =
                typeof window !== 'undefined' &&
                typeof window.matchMedia === 'function' &&
                window.matchMedia('(hover: none) and (pointer: coarse)').matches
              if (isCoarseTouch) {
                state.contentRef.current?.focus({ preventScroll: true })
              } else {
                state.searchInputRef.current?.focus({ preventScroll: true })
              }
            }}
            onCloseAutoFocus={(event) => {
              if (state.interactedOutsideRef.current) {
                state.interactedOutsideRef.current = false
                return
              }
              if (onReturnFocus?.() === true) {
                event.preventDefault()
                return
              }
              const active = typeof document !== 'undefined' ? document.activeElement : null
              if (active !== null && active !== document.body && active !== document.documentElement) {
                event.preventDefault()
              }
            }}
            onInteractOutside={() => {
              state.interactedOutsideRef.current = true
            }}
            onKeyDown={state.handlePopoverKeyDown}
            onEscapeKeyDown={(event) => {
              // Stop Esc from bubbling to the global double-Esc abort handler
              event.stopPropagation()
              if (event.isComposing || event.keyCode === 229) {
                event.preventDefault()
                return
              }
              if (state.query !== '') {
                event.preventDefault()
                state.setQuery('')
                state.searchInputRef.current?.focus({ preventScroll: true })
              }
            }}
          >
            <div className="composer-model-header">
              <div className="composer-model-search-bar">
                <SearchBox
                  variant="default"
                  clearable={false}
                  clearOnEscape={state.query !== ''}
                  className="search-box composer-model-search-input"
                  icon={<HelmxIcon name="search" size={13} />}
                  inputRef={state.searchInputRef}
                  ariaLabel={copy.searchAria}
                  placeholder={copy.searchPlaceholder}
                  inputRole="combobox"
                  ariaAutocomplete="list"
                  ariaControls={listboxId}
                  ariaExpanded={state.open}
                  ariaActiveDescendant={activeDescendantId}
                  value={state.query}
                  onChange={state.setQuery}
                  onCleared={() => state.searchInputRef.current?.focus({ preventScroll: true })}
                />
              </div>
              {hasScopeSwitcher || canRefresh ? (
                <div className="composer-model-header-actions">
                  {hasScopeSwitcher ? (
                    <div className="composer-model-mode-bar">
                      <SegmentedControl
                        size="sm"
                        aria-label={copy.modeBarAria ?? DEFAULT_MODEL_PICKER_COPY.modeBarAria}
                        value={isHeaderNextTurnMode ? 'nextTurn' : 'default'}
                        onValueChange={(nextValue) => {
                          const next = nextValue === 'nextTurn'
                          if (isPresetScope) {
                            presetScopeMode.onScopeChange(next ? 'nextTurn' : 'session')
                            return
                          }
                          state.setPickerScope(next ? 'nextTurn' : 'default')
                        }}
                        items={[
                          {
                            value: 'default',
                            label: copy.defaultModeLabel ?? DEFAULT_MODEL_PICKER_COPY.defaultModeLabel ?? 'Session',
                          },
                          {
                            value: 'nextTurn',
                            label: copy.nextTurnModeLabel ?? DEFAULT_MODEL_PICKER_COPY.nextTurnModeLabel ?? 'Temp',
                            disabled: headerNextTurnDisabled,
                          },
                        ]}
                      />
                    </div>
                  ) : null}
                  {canRefresh ? (
                    <IconButton
                      icon={<HelmxIcon name="rotate-cw" size={13} className={state.refreshing ? 'spin-slow' : undefined} />}
                      variant="ghost"
                      size="sm"
                      className="composer-model-refresh-btn"
                      disabled={state.refreshing}
                      label={copy.refreshCatalog}
                      title={copy.refreshCatalog}
                      onClick={(e) => {
                        e.stopPropagation()
                        void state.refreshCatalog()
                      }}
                    />
                  ) : null}
                </div>
              ) : null}
            </div>

            <div
              id={listboxId}
              role="listbox"
              tabIndex={-1}
              aria-label={copy.listHeader}
              className="composer-model-scroll"
              onMouseLeave={() => {
                state.setActiveIndex(-1)
                state.setActiveLevelIndex(-1)
              }}
            >
              {state.filtered.filteredTiers.length > 0 ? (
                <>
                  <PopoverHeader>
                    <span>{copy.tiersHeader}</span>
                  </PopoverHeader>
                  {state.filtered.filteredTiers.map((tier, idx) => {
                    const tierRef = `${MODEL_TIER_PREFIX}/${tier.id}`
                    const isCurrent = tierRef === listEffectiveModel
                    const rawTierLevel =
                      tier.thinkingLevel !== undefined && tier.thinkingLevel !== ''
                        ? tier.thinkingLevel
                        : (catalog?.modelThinkingLevels?.[tier.model] ?? '').trim()
                    const effectiveTierLevels = tier.thinkingLevels ?? modelLevelsById.get(tier.model)
                    const tierSupportsThinking =
                      effectiveTierLevels === undefined || effectiveTierLevels.some((level) => level !== 'off')
                    const tierPresetBadge =
                      rawTierLevel !== '' && tierSupportsThinking
                        ? resolveEffectiveThinkingLevel(effectiveTierLevels ?? [rawTierLevel], rawTierLevel)
                        : ''
                    const tierIsAgentTurn = isAgentTurnTierEntry(tier, modelsById)
                    const tierSourceBase = tier.description || tier.model
                    const tierSourceText = tierIsAgentTurn ? `${tierSourceBase} · ${agentTurnBadge}` : tierSourceBase
                    return (
                      <div
                        key={tierRef}
                        id={optionIdFor(idx)}
                        role="option"
                        tabIndex={-1}
                        aria-selected={isCurrent}
                        ref={(node) => state.setItemRef(idx, node)}
                        data-current={isCurrent ? 'true' : undefined}
                        data-execution-mode={tierIsAgentTurn ? 'agent_turn' : undefined}
                        className={`popover-item composer-model-row${idx === state.activeIndex ? ' popover-item-active' : ''}`}
                        onMouseEnter={() => {
                          state.setActiveIndex(idx)
                          state.setActiveLevelIndex(-1)
                        }}
                      >
                        <button
                          type="button"
                          tabIndex={-1}
                          className="composer-model-row-main"
                          title={formatModelPickerCopy(copy.tierRowTitle, { tier: tierRef, model: tier.model })}
                          disabled={disabled}
                          aria-current={isCurrent ? 'true' : undefined}
                          onClick={() => state.applySelection(tierRef, null)}
                        >
                          <span className="composer-model-row-name-line">
                            <HelmxIcon name="layers" size={12} className="composer-model-tier-icon" />
                            <span className="mono composer-model-row-name">{tierRef}</span>
                            <span className="popover-item-meta">· {formatModelShortName(tier.model)}</span>
                            {isCurrent ? <HelmxIcon name="check" size={12} className="composer-model-row-check" /> : null}
                          </span>
                          <span className="popover-item-meta composer-model-row-source">{tierSourceText}</span>
                        </button>
                        {tierPresetBadge !== '' ? <span className="badge badge-neutral">{tierPresetBadge}</span> : null}
                      </div>
                    )
                  })}
                </>
              ) : null}

              {(() => {
                const renderModelRow = (model: HostModelEntry, idx: number): ReactNode => {
                  const isCurrent = model.id === listEffectiveModel
                  const levels = model.thinkingLevels ?? ['off']
                  const rowSupportsThinking = showThinkingLevels && levels.some((level) => level !== 'off')
                  const activeRowLevel = isCurrent ? resolveEffectiveThinkingLevel(levels, listActiveThinkingLevel) : ''
                  const display = formatModelRowDisplay(model)
                  const isAgentTurn = isAgentTurnModelEntry(model)
                  return (
                    <div
                      key={model.id}
                      id={optionIdFor(idx)}
                      role="option"
                      tabIndex={-1}
                      aria-selected={isCurrent}
                      ref={(node) => state.setItemRef(idx, node)}
                      data-current={isCurrent ? 'true' : undefined}
                      data-execution-mode={isAgentTurn ? 'agent_turn' : undefined}
                      className={`popover-item composer-model-row${idx === state.activeIndex ? ' popover-item-active' : ''}`}
                      onMouseEnter={() => {
                        state.setActiveIndex(idx)
                        state.setActiveLevelIndex(-1)
                      }}
                    >
                      <button
                        type="button"
                        tabIndex={-1}
                        className="composer-model-row-main"
                        title={formatModelPickerCopy(copy.rowDefaultTitle, { model: model.id })}
                        disabled={disabled}
                        aria-current={isCurrent ? 'true' : undefined}
                        onClick={() => state.applySelection(model.id, null)}
                      >
                        <span className="composer-model-row-name-line">
                          <span className="mono composer-model-row-name">{display.name}</span>
                          {isAgentTurn ? (
                            <Badge tone="neutral" className="composer-model-agent-badge">
                              {agentTurnBadge}
                            </Badge>
                          ) : null}
                          {isCurrent ? <HelmxIcon name="check" size={12} className="composer-model-row-check" /> : null}
                        </span>
                        <span className="popover-item-meta composer-model-row-source">{display.source}</span>
                      </button>
                      {rowSupportsThinking ? (
                        <span className="segmented-control composer-model-row-levels" role="group" aria-label={copy.thinkingHeader}>
                          {levels.map((level, levelIdx) => {
                            const isKbdActiveLevel = idx === state.activeIndex && levelIdx === state.activeLevelIndex
                            return (
                              <button
                                key={level}
                                type="button"
                                tabIndex={-1}
                                className={
                                  isKbdActiveLevel
                                    ? 'segmented-control-btn composer-model-level-chip is-active'
                                    : 'segmented-control-btn composer-model-level-chip'
                                }
                                data-kbd-active={isKbdActiveLevel ? 'true' : undefined}
                                disabled={disabled}
                                aria-pressed={isCurrent && level === activeRowLevel ? 'true' : undefined}
                                title={formatModelPickerCopy(copy.levelChipTitle, { model: model.id, level })}
                                onClick={() => state.applySelection(model.id, level)}
                              >
                                {level}
                              </button>
                            )
                          })}
                        </span>
                      ) : null}
                    </div>
                  )
                }

                const showLlmSection =
                  state.filtered.filteredLlmModels.length > 0 || state.filtered.filteredAgentTurnModels.length === 0
                const agentBaseIdx = state.filtered.filteredTiers.length + state.filtered.filteredLlmModels.length
                return (
                  <>
                    {showLlmSection ? (
                      <>
                        <PopoverHeader>
                          <span>{copy.listHeader}</span>
                        </PopoverHeader>
                        {state.filtered.filteredLlmModels.map((model, modelIdx) =>
                          renderModelRow(model, state.filtered.filteredTiers.length + modelIdx),
                        )}
                      </>
                    ) : null}
                    {state.filtered.filteredAgentTurnModels.length > 0 ? (
                      <>
                        <PopoverHeader>
                          <span>{agentTurnHeader}</span>
                        </PopoverHeader>
                        {state.filtered.filteredAgentTurnModels.map((model, agentIdx) =>
                          renderModelRow(model, agentBaseIdx + agentIdx),
                        )}
                      </>
                    ) : null}
                  </>
                )
              })()}

              {catalogUnknown ? (
                <div className="popover-item composer-model-empty">{copy.catalogUnavailable}</div>
              ) : state.filtered.allUnavailable ? (
                <div className="popover-item composer-model-empty">
                  <span>{copy.emptyCatalog}</span>
                  {onOpenModelsCenter !== undefined ? (
                    <Button
                      variant="secondary"
                      size="xs"
                      onClick={() => {
                        state.setOpen(false)
                        onOpenModelsCenter()
                      }}
                    >
                      {copy.openModelsCenter}
                    </Button>
                  ) : null}
                </div>
              ) : state.filtered.navItems.length === 0 ? (
                <div className="popover-item composer-model-empty">{copy.noMatches}</div>
              ) : null}
            </div>

            {hasFooter ? (
              <div className="composer-model-footer">
                {activeModeHint !== '' ? <span className="composer-model-mode-hint">{activeModeHint}</span> : null}
                {shouldShowReset ? (
                  <button
                    type="button"
                    className="composer-model-reset"
                    disabled={disabled}
                    onClick={state.resetDefault}
                    title={effectiveResetTitle}
                  >
                    <HelmxIcon name="rotate-ccw" size={11} />
                    <span>{effectiveResetLabel}</span>
                  </button>
                ) : null}
                {state.filtered.navItems.length > 0 ? (
                  <Kbd size="sm" desktopOnly className="popover-kbd-hint">
                    {copy.navHint}
                  </Kbd>
                ) : null}
              </div>
            ) : null}
          </PopoverContent>
        </PopoverPortal>
      </Popover>
    </span>
  )
}
