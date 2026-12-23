/**
 * Shared `ModelPickerControl` widget (composer / standby / config forms / plugin clients).
 * Exports only `ModelPickerControl` and TypeScript types (Fast Refresh compliant).
 */
import { useEffect, useId, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from 'react'
import { MODEL_TIER_PREFIX, type HostModelEntry, type ModelTierCatalogEntry } from '@helmx/protocol/browser'
import {
  Badge, Button, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, HelmxIcon, IconButton, Kbd,
  PointDropdownMenu, Popover, PopoverAnchor, PopoverContent, PopoverHeader, PopoverPortal, PopoverTrigger,
  SearchBox, SegmentedControl, resolveContextMenuPoint,
  useFieldControlProps, useIsomorphicLayoutEffect, useKeepAliveBoundary, type ContextMenuPoint,
} from '@helmx/ui'
import { useHostModels } from '../conversation-hooks.js'
import { usePluginClientHost } from '../host-port.js'
import {
  EMPTY_MODELS, EMPTY_TIERS, MODEL_PICKER_COPY, formatModelPickerCopy, formatModelRowDisplay, usePanelShortcut,
  formatModelShortName, isAgentTurnModelEntry, isAgentTurnTierEntry, resolveEffectiveThinkingLevel,
  useModelPickerState,
  type ModelPickerControlProps, type ModelPickerInitialMode, type ModelPickerNextTurnMode,
  type ModelPickerPresetScopeMode, type ModelPickerSize, type ModelPickerVariant,
} from './model-picker-model.js'

export type {
  ModelPickerControlProps, ModelPickerInitialMode, ModelPickerNextTurnMode,
  ModelPickerPresetScopeMode, ModelPickerSize, ModelPickerVariant,
}

export function ModelPickerControl(props: ModelPickerControlProps) {
  const {
    effectiveModel, effectiveTierRef, activeThinkingLevel, variant = 'composer', size = 'md',
    invalid, className, resetLabel, resetTitle, buttonTitle, buttonId, buttonAriaLabel, placeholderLabel,
    copy: copyOverride, popoverSide, showResetDefault = true, renderTrigger, nextTurnMode, presetScopeMode,
    runtimeOverride = false, initialMode, showThinkingLevels = true, disabled = false, pending = false,
    onResetDefault, onOpenModelsCenter, onReturnFocus, fallbackPanel, enableShortcut = true,
    allowTiers = true, excludeAgentTurnModels = false,
  } = props

  const catalog = useHostModels()
  const host = usePluginClientHost()
  const copy = useMemo(() => MODEL_PICKER_COPY.merge(MODEL_PICKER_COPY.en, copyOverride), [copyOverride])
  const models = catalog?.models ?? EMPTY_MODELS
  const tiers = catalog?.modelTiers ?? EMPTY_TIERS
  const resolvedEffectiveModel =
    effectiveModel !== undefined && effectiveModel !== '' ? effectiveModel : initialMode?.enabled ? initialMode.defaultModel : undefined
  const state = useModelPickerState(props, catalog, host, copy)

  const { modelsById, modelLevelsById } = useMemo(() => {
    const byId = new Map<string, HostModelEntry>()
    const levelsById = new Map<string, ReadonlyArray<string>>()
    for (const m of models) {
      byId.set(m.id, m)
      if (m.thinkingLevels !== undefined) levelsById.set(m.id, m.thinkingLevels)
    }
    return { modelsById: byId, modelLevelsById: levelsById }
  }, [models])

  const triggerModel = state.hasStagedNextTurn ? (state.stagedNextTurnModel ?? resolvedEffectiveModel) : resolvedEffectiveModel
  const triggerThinkingInput = state.hasStagedNextTurn
    ? (state.stagedNextTurnThinking ?? (state.stagedNextTurnModel !== undefined ? '' : activeThinkingLevel))
    : activeThinkingLevel
  const canRefresh = host.refreshModels !== undefined
  const isPresetScope = presetScopeMode !== undefined
  const isHeaderNextTurnMode = isPresetScope ? presetScopeMode.scope === 'nextTurn' : state.activeNextTurnTab
  const isNextTurnOnly = !isPresetScope && state.activeNextTurnTab
  const shouldShowReset = isNextTurnOnly ? state.hasStagedNextTurn : showResetDefault && onResetDefault !== undefined
  const activeModeHint = isPresetScope
    ? presetScopeMode.scope === 'nextTurn' ? copy.nextTurnModeHint : copy.sessionModeHint
    : state.activeNextTurnTab ? copy.nextTurnModeHint : ''
  const listEffectiveModel = isNextTurnOnly
    ? (state.stagedNextTurnModel ?? effectiveTierRef ?? resolvedEffectiveModel)
    : (effectiveTierRef ?? resolvedEffectiveModel)
  const listActiveThinkingLevel = isNextTurnOnly
    ? (state.stagedNextTurnThinking ?? (state.stagedNextTurnModel !== undefined ? '' : activeThinkingLevel))
    : activeThinkingLevel

  const isFieldVariant = variant === 'field'
  const hasRuntimeOverride = !isFieldVariant && runtimeOverride && !state.hasStagedNextTurn
  const popoverId = useId()
  const listboxId = `${popoverId}-listbox`
  const optionIdFor = (idx: number): string => `${popoverId}-opt-${idx}`
  const activeDescendantId =
    state.activeIndex >= 0 && state.activeIndex < state.filtered.navItems.length ? optionIdFor(state.activeIndex) : undefined
  const rootClassName = [
    'composer-picker-root',
    isFieldVariant ? 'helmx-model-picker-field' : undefined,
    isFieldVariant && size === 'sm' ? 'helmx-model-picker-sm' : undefined,
    !isFieldVariant && state.hasStagedNextTurn ? 'composer-model-has-next-turn' : undefined,
    className,
  ].filter(Boolean).join(' ')

  const currentModel = triggerModel ? modelsById.get(triggerModel) : undefined
  const currentTier = triggerModel?.startsWith(`${MODEL_TIER_PREFIX}/`) === true
    ? tiers.find((t) => `${MODEL_TIER_PREFIX}/${t.id}` === triggerModel)
    : undefined
  const isTriggerAgentTurn = isAgentTurnModelEntry(currentModel) || isAgentTurnTierEntry(currentTier, modelsById)
  const rawShortName = formatModelShortName(triggerModel)
  const shortName = rawShortName !== '' ? rawShortName : (placeholderLabel ?? copy.defaultLabel)
  const modelChars = Array.from(shortName)
  const suffixLength = Math.min(7, Math.floor(modelChars.length / 3))
  const currentLevels = currentModel?.thinkingLevels ?? currentTier?.thinkingLevels ?? ['off']
  const effectiveLevel = resolveEffectiveThinkingLevel(
    currentLevels,
    triggerThinkingInput !== '' ? triggerThinkingInput : (currentTier?.thinkingLevel ?? ''),
  )
  const showLevel =
    showThinkingLevels && currentLevels.some((l) => l !== 'off') && effectiveLevel !== '' && effectiveLevel !== 'off'

  const quickEnabled = !isFieldVariant && !isPresetScope && renderTrigger === undefined &&
    nextTurnMode !== undefined && !state.isNextTurnDisabled && !disabled && !pending
  const [quickPoint, setQuickPoint] = useState<ContextMenuPoint | null>(null)
  const quickOpen = quickEnabled && quickPoint !== null && !state.open
  const triggerRef = useRef<HTMLButtonElement>(null)
  const boundary = useKeepAliveBoundary()
  const longPress = useRef<{ timer: ReturnType<typeof setTimeout>; x: number; y: number } | null>(null)
  const suppressClick = useRef(false)
  const quickFocus = useRef<'composer' | 'picker' | 'outside' | undefined>(undefined)
  const cancelLongPress = (): void => {
    if (longPress.current !== null) clearTimeout(longPress.current.timer)
    longPress.current = null
  }
  useEffect(() => {
    if (!quickEnabled || state.open) {
      cancelLongPress()
      setQuickPoint(null)
    }
  }, [quickEnabled, state.open])
  useIsomorphicLayoutEffect(() => () => {
    cancelLongPress()
    if (boundary?.isHidden()) setQuickPoint(null)
  }, [boundary])

  const openQuickMenu = (trigger: HTMLButtonElement): void => {
    cancelLongPress()
    quickFocus.current = undefined
    state.setOpen(false)
    const { left, top } = trigger.getBoundingClientRect()
    setQuickPoint({ x: left, y: top })
  }
  usePanelShortcut(state.rootRef, 'toggle-next-turn-menu', () => {
    const trigger = triggerRef.current
    if (!quickEnabled || !enableShortcut || trigger === null || boundary?.isHidden() ||
      trigger.closest('[hidden], [inert], [aria-hidden="true"]') !== null) return
    if (quickOpen) setQuickPoint(null)
    else openQuickMenu(trigger)
    return true
  }, fallbackPanel)

  const handleQuickContextMenu = (event: ReactMouseEvent<HTMLButtonElement>): void => {
    const point = resolveContextMenuPoint(event, { disabled: !quickEnabled })
    if (point !== null) openQuickMenu(event.currentTarget)
  }
  const handleLongPressStart = (event: ReactPointerEvent<HTMLButtonElement>): void => {
    if (!quickEnabled || event.pointerType !== 'touch' || !event.isPrimary) return
    cancelLongPress()
    const { clientX: x, clientY: y } = event
    const anchor = event.currentTarget
    const timer = setTimeout(() => {
      if (!anchor.isConnected) return
      suppressClick.current = true
      openQuickMenu(anchor)
    }, 500)
    longPress.current = { timer, x, y }
  }
  const handleLongPressMove = (event: ReactPointerEvent<HTMLButtonElement>): void => {
    const press = longPress.current
    if (press !== null && Math.hypot(event.clientX - press.x, event.clientY - press.y) > 10) cancelLongPress()
  }
  const resolveTierThinking = (tier: ModelTierCatalogEntry): string => {
    const requested = tier.thinkingLevel || (catalog?.modelThinkingLevels?.[tier.model] ?? '').trim()
    const levels = tier.thinkingLevels ?? modelLevelsById.get(tier.model)
    return levels === undefined || levels.some((level) => level !== 'off')
      ? resolveEffectiveThinkingLevel(levels ?? [requested], requested) : ''
  }
  const quickTiers = quickOpen && allowTiers ? tiers.filter((tier) =>
    tier.available && tier.disabled !== true && (!excludeAgentTurnModels || !isAgentTurnTierEntry(tier, modelsById)),
  ) : EMPTY_TIERS

  const customTrigger = renderTrigger?.({ open: state.open, disabled, pending })
  const hasCustomTrigger = customTrigger !== null && customTrigger !== undefined && customTrigger !== false
  const fieldProps = useFieldControlProps({
    id: buttonId, required: undefined, invalid, 'aria-invalid': undefined, 'aria-describedby': undefined,
  })
  const resolvedInvalid = isFieldVariant ? fieldProps['aria-invalid'] === true || fieldProps['aria-invalid'] === 'true' : invalid === true
  const resolvedTriggerAriaLabel =
    buttonAriaLabel ??
    formatModelPickerCopy(copy.buttonAria, {
      model: shortName,
      level: showLevel ? formatModelPickerCopy(copy.levelSuffix, { level: effectiveLevel }) : '',
    })

  const stagedScope = nextTurnMode?.scope ?? 'nextTurn'
  const badgeText = isFieldVariant
    ? presetScopeMode !== undefined && rawShortName !== ''
      ? presetScopeMode.scope === 'nextTurn' ? copy.tempOverrideBadge : copy.sessionPresetBadge
      : undefined
    : state.hasStagedNextTurn
      ? stagedScope === 'session' ? copy.sessionPresetBadge : copy.tempOverrideBadge
      : hasRuntimeOverride ? copy.tempOverrideBadge : undefined
  const clearStagedLabel = stagedScope === 'session' ? copy.clearStagedSessionLabel : copy.clearNextTurnLabel
  const hasFooter = activeModeHint !== '' || shouldShowReset || state.filtered.navItems.length > 0

  const rowProps = (idx: number, isCurrent: boolean, isAgentTurn: boolean) => ({
    id: optionIdFor(idx),
    role: 'option' as const,
    tabIndex: -1,
    'aria-selected': isCurrent,
    ref: (node: HTMLDivElement | null) => state.setItemRef(idx, node),
    'data-current': isCurrent ? 'true' : undefined,
    'data-execution-mode': isAgentTurn ? 'agent_turn' : undefined,
    className: `popover-item composer-model-row${idx === state.activeIndex ? ' popover-item-active' : ''}`,
    onMouseEnter: (e: ReactMouseEvent<HTMLDivElement>) => { state.hoverItem(idx, e) },
  })

  return (
    <span
      className={rootClassName}
      ref={state.rootRef}
      data-next-turn={state.hasStagedNextTurn ? 'true' : undefined}
      data-runtime-override={hasRuntimeOverride ? 'true' : undefined}
      onPointerDownCapture={() => { suppressClick.current = false }}
      onKeyDownCapture={() => { suppressClick.current = false }}
      onPointerUpCapture={(event) => {
        if (suppressClick.current) event.preventDefault()
      }}
      onMouseDownCapture={(event) => {
        // A long-press release can generate a mousedown that moves focus off the menu.
        if (suppressClick.current) event.preventDefault()
      }}
      onClickCapture={(event) => {
        if (!suppressClick.current) return
        suppressClick.current = false
        // Collision handling can put the portalled menu under the release click.
        event.preventDefault()
        event.stopPropagation()
      }}
    >
      <Popover open={state.open} onOpenChange={state.handlePopoverOpenChange}>
        {renderTrigger !== undefined ? (
          hasCustomTrigger ? <PopoverTrigger asChild>{customTrigger}</PopoverTrigger> : (
            <PopoverAnchor asChild><span className="helmx-model-picker-anchor" aria-hidden="true" /></PopoverAnchor>
          )
        ) : (
          <PopoverTrigger asChild>
            <button
              ref={triggerRef}
              id={buttonId ?? (isFieldVariant ? fieldProps.id : undefined)}
              type="button"
              role={isFieldVariant ? 'combobox' : undefined}
              aria-haspopup={isFieldVariant ? 'dialog' : undefined}
              aria-controls={isFieldVariant ? popoverId : undefined}
              className={isFieldVariant ? 'helmx-model-picker-trigger composer-model-button' : 'btn btn-ghost btn-sm composer-model-button'}
              disabled={disabled || pending}
              aria-invalid={isFieldVariant && resolvedInvalid ? true : undefined}
              data-invalid={resolvedInvalid ? 'true' : undefined}
              data-execution-mode={isTriggerAgentTurn ? 'agent_turn' : undefined}
              aria-expanded={state.open}
              aria-describedby={isFieldVariant ? fieldProps['aria-describedby'] : undefined}
              aria-label={resolvedTriggerAriaLabel}
              title={quickEnabled && enableShortcut ? [buttonTitle, copy.nextTurnMenuHint].filter(Boolean).join('\n') : buttonTitle}
              data-next-turn-menu={quickEnabled ? 'true' : undefined}
              data-context-menu-open={quickOpen ? 'true' : undefined}
              aria-keyshortcuts={quickEnabled && enableShortcut ? 'Control+Shift+L' : undefined}
              onContextMenu={handleQuickContextMenu}
              onPointerDown={handleLongPressStart}
              onPointerMove={handleLongPressMove}
              onPointerUp={cancelLongPress}
              onPointerCancel={cancelLongPress}
              onPointerLeave={cancelLongPress}
            >
              {pending ? <HelmxIcon name="loader" size={12} className="spin-slow" /> : null}
              <span className="composer-model-summary">
                <span className={isFieldVariant && rawShortName === '' ? 'composer-model-label helmx-model-picker-placeholder' : 'composer-model-label'}>
                  {isFieldVariant || suffixLength === 0 ? shortName : (
                    <>
                      <span className="composer-model-prefix">{modelChars.slice(0, -suffixLength).join('')}</span>
                      <span>{modelChars.slice(-suffixLength).join('')}</span>
                    </>
                  )}
                </span>
                {showLevel ? <span className="composer-model-level">· {effectiveLevel}</span> : null}
              </span>
              {badgeText !== undefined ? <Badge tone="neutral" className="composer-model-temp-badge">{badgeText}</Badge> : null}
              <HelmxIcon name="chevron-down" size={12} className={isFieldVariant ? 'helmx-model-picker-chevron' : undefined} />
            </button>
          </PopoverTrigger>
        )}
        {!isFieldVariant && renderTrigger === undefined && state.hasStagedNextTurn && !state.isNextTurnDisabled ? (
          <IconButton
            icon={<HelmxIcon name="x" size={12} />} variant="ghost" size="xs" className="composer-model-next-turn-clear"
            disabled={disabled || pending} label={clearStagedLabel} title={clearStagedLabel}
            onClick={() => nextTurnMode?.onChange(null)}
          />
        ) : null}
        <PopoverPortal>
          <PopoverContent
            id={popoverId} ref={state.contentRef} tabIndex={-1}
            side={popoverSide ?? (isFieldVariant ? 'bottom' : 'top')} align="start" sideOffset={8} collisionPadding={12}
            data-mode={isHeaderNextTurnMode ? 'next-turn' : 'default'}
            className="composer-popover composer-model-popover"
            onOpenAutoFocus={(event) => {
              event.preventDefault()
              const isCoarseTouch = typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(hover: none) and (pointer: coarse)').matches
              ;(isCoarseTouch ? state.contentRef : state.searchInputRef).current?.focus({ preventScroll: true })
            }}
            onCloseAutoFocus={(event) => {
              if (quickPoint !== null) { event.preventDefault(); return }
              if (state.interactedOutsideRef.current) { state.interactedOutsideRef.current = false; return }
              if (onReturnFocus?.() === true) { event.preventDefault(); return }
              const active = typeof document !== 'undefined' ? document.activeElement : null
              if (active !== null && active !== document.body && active !== document.documentElement) event.preventDefault()
            }}
            onInteractOutside={() => { state.interactedOutsideRef.current = true }}
            onKeyDown={state.handlePopoverKeyDown}
            onEscapeKeyDown={(event) => {
              event.stopPropagation()
              if (event.isComposing || event.keyCode === 229) { event.preventDefault(); return }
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
                  variant="default" clearable={false} clearOnEscape={state.query !== ''}
                  className="search-box composer-model-search-input" icon={<HelmxIcon name="search" size={13} />}
                  inputRef={state.searchInputRef} ariaLabel={copy.searchAria} placeholder={copy.searchPlaceholder}
                  inputRole="combobox" ariaAutocomplete="list" ariaControls={listboxId}
                  ariaExpanded={state.open} ariaActiveDescendant={activeDescendantId}
                  value={state.query} onChange={state.setQuery}
                  onCleared={() => state.searchInputRef.current?.focus({ preventScroll: true })}
                />
              </div>
              {nextTurnMode !== undefined || isPresetScope || canRefresh ? (
                <div className="composer-model-header-actions">
                  {nextTurnMode !== undefined || isPresetScope ? (
                    <div className="composer-model-mode-bar">
                      <SegmentedControl
                        size="sm" aria-label={copy.modeBarAria} value={isHeaderNextTurnMode ? 'nextTurn' : 'default'}
                        onValueChange={(nextValue) => {
                          const next = nextValue === 'nextTurn'
                          if (isPresetScope) presetScopeMode.onScopeChange(next ? 'nextTurn' : 'session')
                          else state.setPickerScope(next ? 'nextTurn' : 'default')
                        }}
                        items={[
                          { value: 'default', label: copy.defaultModeLabel },
                          { value: 'nextTurn', label: copy.nextTurnModeLabel, disabled: isPresetScope ? disabled : state.isNextTurnDisabled },
                        ]}
                      />
                    </div>
                  ) : null}
                  {canRefresh ? (
                    <IconButton
                      icon={<HelmxIcon name="rotate-cw" size={13} className={state.refreshing ? 'spin-slow' : undefined} />}
                      variant="ghost" size="sm" className="composer-model-refresh-btn"
                      disabled={state.refreshing} label={copy.refreshCatalog} title={copy.refreshCatalog}
                      onClick={(e) => { e.stopPropagation(); void state.refreshCatalog() }}
                    />
                  ) : null}
                </div>
              ) : null}
            </div>

            <div
              id={listboxId} role="listbox" tabIndex={-1} aria-label={copy.listHeader} className="composer-model-scroll"
              onMouseLeave={() => { state.setActiveIndex(-1); state.setActiveLevelIndex(-1) }}
            >
              {state.filtered.filteredTiers.length > 0 ? (
                <>
                  <PopoverHeader><span>{copy.tiersHeader}</span></PopoverHeader>
                  {state.filtered.filteredTiers.map((tier, idx) => {
                    const tierRef = `${MODEL_TIER_PREFIX}/${tier.id}`
                    const isCurrent = tierRef === listEffectiveModel
                    const tierPresetBadge = resolveTierThinking(tier)
                    return (
                      <div key={tierRef} {...rowProps(idx, isCurrent, isAgentTurnTierEntry(tier, modelsById))}>
                        <button
                          type="button" tabIndex={-1} className="composer-model-row-main" disabled={disabled}
                          title={formatModelPickerCopy(copy.tierRowTitle, { tier: tierRef, model: tier.model })}
                          aria-current={isCurrent ? 'true' : undefined}
                          onClick={(e) => state.applySelection(tierRef, null, e.shiftKey && nextTurnMode !== undefined && !isPresetScope)}
                        >
                          <span className="composer-model-row-name-line">
                            <HelmxIcon name="layers" size={12} className="composer-model-tier-icon" />
                            <span className="mono composer-model-row-name">{tierRef}</span>
                            <span className="popover-item-meta">· {formatModelShortName(tier.model)}</span>
                            {isCurrent ? <HelmxIcon name="check" size={12} className="composer-model-row-check" /> : null}
                          </span>
                          <span className="popover-item-meta composer-model-row-source">{tier.description || tier.model}</span>
                        </button>
                        {tierPresetBadge !== '' ? <span className="badge badge-neutral">{tierPresetBadge}</span> : null}
                      </div>
                    )
                  })}
                </>
              ) : null}

              <PopoverHeader><span>{copy.listHeader}</span></PopoverHeader>
              {state.filtered.filteredModels.map((model, modelIdx) => {
                const idx = state.filtered.filteredTiers.length + modelIdx
                const isCurrent = model.id === listEffectiveModel
                const levels = model.thinkingLevels ?? ['off']
                const rowSupportsThinking = showThinkingLevels && levels.some((l) => l !== 'off')
                const activeRowLevel = isCurrent ? resolveEffectiveThinkingLevel(levels, listActiveThinkingLevel) : ''
                const display = formatModelRowDisplay(model)
                return (
                  <div key={model.id} {...rowProps(idx, isCurrent, isAgentTurnModelEntry(model))}>
                    <button
                      type="button" tabIndex={-1} className="composer-model-row-main" disabled={disabled}
                      title={formatModelPickerCopy(copy.rowDefaultTitle, { model: model.id })}
                      aria-current={isCurrent ? 'true' : undefined}
                      onClick={(e) => state.applySelection(model.id, null, e.shiftKey && nextTurnMode !== undefined && !isPresetScope)}
                    >
                      <span className="composer-model-row-name-line">
                        <span className="mono composer-model-row-name">{display.name}</span>
                        {isCurrent ? <HelmxIcon name="check" size={12} className="composer-model-row-check" /> : null}
                      </span>
                      <span className="popover-item-meta composer-model-row-source">{display.source}</span>
                    </button>
                    {rowSupportsThinking ? (
                      <span className="segmented-control composer-model-row-levels" role="group" aria-label={copy.thinkingHeader}>
                        {levels.map((level, levelIdx) => {
                          const isKbdActive = idx === state.activeIndex && levelIdx === state.activeLevelIndex
                          return (
                            <button
                              key={level} type="button" tabIndex={-1} disabled={disabled}
                              className={isKbdActive ? 'segmented-control-btn composer-model-level-chip is-active' : 'segmented-control-btn composer-model-level-chip'}
                              data-kbd-active={isKbdActive ? 'true' : undefined}
                              aria-pressed={isCurrent && level === activeRowLevel ? 'true' : undefined}
                              title={formatModelPickerCopy(copy.levelChipTitle, { model: model.id, level })}
                              onClick={(e) => state.applySelection(model.id, level, e.shiftKey && nextTurnMode !== undefined && !isPresetScope)}
                            >
                              {level}
                            </button>
                          )
                        })}
                      </span>
                    ) : null}
                  </div>
                )
              })}

              {catalog === undefined ? (
                <div className="popover-item composer-model-empty">{copy.catalogUnavailable}</div>
              ) : state.filtered.allUnavailable ? (
                <div className="popover-item composer-model-empty">
                  <span>{copy.emptyCatalog}</span>
                  {onOpenModelsCenter !== undefined ? (
                    <Button variant="secondary" size="xs" onClick={() => { state.setOpen(false); onOpenModelsCenter() }}>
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
                    type="button" className="composer-model-reset" disabled={disabled}
                    onClick={state.resetDefault} title={isNextTurnOnly ? copy.clearNextTurnLabel : resetTitle}
                  >
                    <HelmxIcon name="rotate-ccw" size={11} />
                    <span>{isNextTurnOnly ? copy.clearNextTurnLabel : resetLabel}</span>
                  </button>
                ) : null}
                {state.filtered.navItems.length > 0 ? <Kbd size="sm" desktopOnly className="popover-kbd-hint">{copy.navHint}</Kbd> : null}
              </div>
            ) : null}
          </PopoverContent>
        </PopoverPortal>
      </Popover>
      <PointDropdownMenu
        point={quickOpen ? quickPoint : null} onClose={() => setQuickPoint(null)} returnFocusRef={triggerRef}
        side="top" sideOffset={8} modal={false} aria-label={copy.nextTurnMenuTitle}
        onInteractOutside={() => { quickFocus.current = 'outside' }}
        onCloseAutoFocus={(event) => {
          if (quickFocus.current === 'composer' ? onReturnFocus?.() === true : quickFocus.current !== undefined) event.preventDefault()
        }}
      >
        <DropdownMenuLabel>{copy.nextTurnMenuTitle}</DropdownMenuLabel>
        {quickTiers.map((tier) => {
          const tierRef = `${MODEL_TIER_PREFIX}/${tier.id}`
          const thinking = resolveTierThinking(tier)
          return (
            <DropdownMenuItem
              key={tierRef} icon="layers" description={formatModelShortName(tier.model)} trailing={thinking || undefined}
              checked={nextTurnMode?.scope !== 'session' && state.stagedNextTurnModel === tierRef}
              onSelect={() => { quickFocus.current = 'composer'; state.applySelection(tierRef, null, true) }}
            >
              {tierRef}
            </DropdownMenuItem>
          )
        })}
        {quickTiers.length > 0 ? <DropdownMenuSeparator /> : null}
        <DropdownMenuItem icon="chevron-right" onSelect={() => {
          quickFocus.current = 'picker'
          state.openNextTurnPicker()
        }}>
          {copy.nextTurnMenuMore}
        </DropdownMenuItem>
      </PointDropdownMenu>
    </span>
  )
}
