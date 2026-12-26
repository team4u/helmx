/**
 * Shared `ModelPickerControl` widget (composer / standby / config forms / plugin clients).
 * Exports only `ModelPickerControl` and TypeScript types (Fast Refresh compliant).
 */
import { useEffect, useId, useMemo, useRef, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from 'react'
import { MODEL_TIER_PREFIX, formatModelDisplay } from '@helmx/protocol/browser'
import {
  Badge, Button, HelmxIcon, IconButton, Kbd, Popover, PopoverAnchor, PopoverContent, PopoverHeader,
  PopoverPortal, PopoverTrigger, SearchBox, SegmentedControl, Tooltip, shouldBypassContextMenu,
  useFieldControlProps, useIsomorphicLayoutEffect, useKeepAliveBoundary,
} from '@helmx/ui'
import { useHostModels } from '../conversation-hooks.js'
import { usePluginClientHost } from '../host-port.js'
import { usePanelShortcut } from './pane-shortcut.js'
import {
  EMPTY_TIERS, MODEL_PICKER_COPY, formatModelPickerCopy, formatModelRowDisplay,
  isAgentTurnModelEntry, isAgentTurnTierEntry, resolveEffectiveThinkingLevel,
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
  } = props

  const catalog = useHostModels()
  const host = usePluginClientHost()
  const copy = useMemo(() => MODEL_PICKER_COPY.merge(MODEL_PICKER_COPY.en, copyOverride), [copyOverride])
  const tiers = catalog?.modelTiers ?? EMPTY_TIERS
  const resolvedEffectiveModel =
    effectiveModel !== undefined && effectiveModel !== '' ? effectiveModel : initialMode?.enabled ? initialMode.defaultModel : undefined
  const state = useModelPickerState(props, catalog, host, copy)

  const { modelsById, filtered } = state

  const triggerModel = state.stagedNextTurnModel ?? resolvedEffectiveModel
  const triggerThinkingInput = state.stagedNextTurnThinking ?? (state.stagedNextTurnModel !== undefined ? '' : activeThinkingLevel)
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
  const listActiveThinkingLevel = isNextTurnOnly ? triggerThinkingInput : activeThinkingLevel

  const isFieldVariant = variant === 'field'
  const hasRuntimeOverride = !isFieldVariant && runtimeOverride && !state.hasStagedNextTurn
  const popoverId = useId()
  const listboxId = `${popoverId}-listbox`
  const optionIdFor = (idx: number): string => `${popoverId}-opt-${idx}`
  const activeDescendantId =
    state.activeIndex >= 0 && state.activeIndex < filtered.navItems.length ? optionIdFor(state.activeIndex) : undefined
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
  const { name: rawShortName, title: modelTitle } = formatModelDisplay(triggerModel, currentModel?.label)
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

  const triggerTitle = buttonTitle ?? (modelTitle && showLevel ? `${modelTitle} · ${effectiveLevel}` : modelTitle || placeholderLabel)
  const canOpenNextTurn = !isFieldVariant && !isPresetScope && renderTrigger === undefined &&
    nextTurnMode !== undefined && !state.isNextTurnDisabled && !disabled && !pending
  const triggerRef = useRef<HTMLButtonElement>(null)
  const boundary = useKeepAliveBoundary()
  const longPress = useRef<{ timer: ReturnType<typeof setTimeout>; x: number; y: number } | null>(null)
  const suppressClick = useRef(false)
  const cancelLongPress = (): void => {
    if (longPress.current !== null) clearTimeout(longPress.current.timer)
    longPress.current = null
  }
  useEffect(() => {
    if (!canOpenNextTurn || state.open) cancelLongPress()
  }, [canOpenNextTurn, state.open])
  useIsomorphicLayoutEffect(() => () => {
    cancelLongPress()
    if (boundary?.isHidden()) state.setOpen(false)
  }, [boundary, state.setOpen])

  usePanelShortcut(state.rootRef, 'toggle-next-turn-picker', () => {
    const trigger = triggerRef.current
    if (!canOpenNextTurn || !enableShortcut || trigger === null || boundary?.isHidden() ||
      trigger.closest('[hidden], [inert], [aria-hidden="true"]') !== null) return
    if (state.open && state.activeNextTurnTab) state.setOpen(false)
    else state.openNextTurnPicker()
    return true
  }, fallbackPanel)

  const handleNextTurnContextMenu = (event: ReactMouseEvent<HTMLButtonElement>): void => {
    if (shouldBypassContextMenu(event, { disabled: !canOpenNextTurn })) return
    event.preventDefault()
    event.stopPropagation()
    cancelLongPress()
    state.openNextTurnPicker()
  }
  const handleLongPressStart = (event: ReactPointerEvent<HTMLButtonElement>): void => {
    if (!canOpenNextTurn || event.pointerType !== 'touch' || !event.isPrimary) return
    cancelLongPress()
    const { clientX: x, clientY: y } = event
    const anchor = event.currentTarget
    const timer = setTimeout(() => {
      if (!anchor.isConnected) return
      suppressClick.current = true
      cancelLongPress()
      state.openNextTurnPicker()
    }, 500)
    longPress.current = { timer, x, y }
  }
  const handleLongPressMove = (event: ReactPointerEvent<HTMLButtonElement>): void => {
    const press = longPress.current
    if (press !== null && Math.hypot(event.clientX - press.x, event.clientY - press.y) > 10) cancelLongPress()
  }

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
  const hasFooter = activeModeHint !== '' || shouldShowReset || filtered.navItems.length > 0
  const showShiftHint = canOpenNextTurn && !state.activeNextTurnTab
  const showThinkingHint = !isFieldVariant && !isHeaderNextTurnMode && showThinkingLevels &&
    filtered.filteredModels.some((model) => model.thinkingLevels?.some((level) => level !== 'off'))

  const selectRow = (id: string, level: string | null = null) => (event: ReactMouseEvent<HTMLButtonElement>) => {
    state.applySelection(id, level, event.shiftKey && nextTurnMode !== undefined && !isPresetScope)
  }
  const renderOption = (row: typeof filtered.navItems[number], index: number) => {
    const { id } = row
    const isCurrent = id === listEffectiveModel
    const tier = 'tier' in row ? row.tier : undefined
    const model = 'tier' in row ? modelsById.get(row.tier.model) : row
    const idx = tier ? index : filtered.filteredTiers.length + index
    const agentTurn = tier ? isAgentTurnTierEntry(tier, modelsById) : isAgentTurnModelEntry(model)
    const target = formatModelDisplay(tier?.model ?? id, model?.label)
    const display = 'tier' in row ? { name: id, source: row.tier.description || row.tier.model } : formatModelRowDisplay(row)
    const title = tier ? formatModelPickerCopy(copy.tierRowTitle, { tier: id, model: target.title })
      : formatModelPickerCopy(copy.rowDefaultTitle, { model: target.title })
    const levels = tier?.thinkingLevels ?? model?.thinkingLevels
    const supportsThinking = levels?.some(level => level !== 'off')
    const requested = tier ? tier.thinkingLevel || (catalog?.modelThinkingLevels?.[tier.model] ?? '').trim() : listActiveThinkingLevel
    const selectedLevel = (tier || isCurrent) && supportsThinking !== false ? resolveEffectiveThinkingLevel(levels ?? [requested], requested) : ''
    return (
      <div
        key={id} id={optionIdFor(idx)} role="option" tabIndex={-1} aria-selected={isCurrent}
        ref={node => state.setItemRef(idx, node)} data-current={isCurrent || undefined}
        data-execution-mode={agentTurn ? 'agent_turn' : undefined}
        className={`popover-item composer-model-row${idx === state.activeIndex ? ' popover-item-active' : ''}`}
        onMouseEnter={event => state.hoverItem(idx, event)}
      >
        <button type="button" tabIndex={-1} className="composer-model-row-main" disabled={disabled}
          title={title} aria-current={isCurrent ? 'true' : undefined} onClick={selectRow(id)}>
          <span className="composer-model-row-name-line">
            {tier && <HelmxIcon name="layers" size={12} className="composer-model-tier-icon" />}
            <span className="mono composer-model-row-name">{display.name}</span>
            {tier && <span className="popover-item-meta">· {target.name}</span>}
            {isCurrent && <HelmxIcon name="check" size={12} className="composer-model-row-check" />}
          </span>
          <span className="popover-item-meta composer-model-row-source">{display.source}</span>
        </button>
        {tier && selectedLevel !== '' && <span className="badge badge-neutral">{selectedLevel}</span>}
        {!tier && showThinkingLevels && supportsThinking && (
          <span className="segmented-control composer-model-row-levels" role="group" aria-label={copy.thinkingHeader}>
            {levels?.map((level, levelIdx) => {
              const active = idx === state.activeIndex && levelIdx === state.activeLevelIndex
              return (
                <button
                  key={level} type="button" tabIndex={-1} disabled={disabled}
                  className={`segmented-control-btn composer-model-level-chip${active ? ' is-active' : ''}`}
                  data-kbd-active={active || undefined}
                  aria-pressed={isCurrent && level === selectedLevel ? 'true' : undefined}
                  title={formatModelPickerCopy(copy.levelChipTitle, { model: target.title, level })}
                  onClick={selectRow(id, level)}
                >
                  {level}
                </button>
              )
            })}
          </span>
        )}
      </div>
    )
  }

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
        // A long-press release can generate a mousedown that moves focus off the picker.
        if (suppressClick.current) event.preventDefault()
      }}
      onClickCapture={(event) => {
        if (!suppressClick.current) return
        suppressClick.current = false
        // Collision handling can put the portalled picker under the release click.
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
              title={canOpenNextTurn && enableShortcut ? [triggerTitle, copy.nextTurnShortcutHint].filter(Boolean).join('\n') : triggerTitle}
              data-next-turn-trigger={canOpenNextTurn ? 'true' : undefined}
              aria-keyshortcuts={canOpenNextTurn && enableShortcut ? 'Control+Shift+L' : undefined}
              onContextMenu={handleNextTurnContextMenu}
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
              // Radix defers focus restoration. A reopened picker already owns focus.
              if (state.contentRef.current?.isConnected) { event.preventDefault(); return }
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
              {filtered.filteredTiers.length > 0 ? (
                <>
                  <PopoverHeader><span>{copy.tiersHeader}</span></PopoverHeader>
                  {filtered.filteredTiers.map(renderOption)}
                </>
              ) : null}

              <PopoverHeader><span>{copy.listHeader}</span></PopoverHeader>
              {filtered.filteredModels.map(renderOption)}

              {catalog === undefined ? (
                <div className="popover-item composer-model-empty">{copy.catalogUnavailable}</div>
              ) : filtered.allUnavailable ? (
                <div className="popover-item composer-model-empty">
                  <span>{copy.emptyCatalog}</span>
                  {onOpenModelsCenter !== undefined ? (
                    <Button variant="secondary" size="xs" onClick={() => { state.setOpen(false); onOpenModelsCenter() }}>
                      {copy.openModelsCenter}
                    </Button>
                  ) : null}
                </div>
              ) : filtered.navItems.length === 0 ? (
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
                {filtered.navItems.length > 0 ? (
                  <Kbd size="sm" desktopOnly className="popover-kbd-hint">
                    {showThinkingHint ? copy.thinkingNavHint : copy.navHint}
                    {showShiftHint ? (
                      <Tooltip content={copy.shiftHintDetail} align="end">
                        <span className="composer-model-shift-hint">{' · '}{copy.shiftHint}</span>
                      </Tooltip>
                    ) : null}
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
