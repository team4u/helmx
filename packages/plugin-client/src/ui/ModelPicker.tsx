import { useId } from 'react'
import { Popover, PopoverContent, PopoverPortal } from '@helmx/ui'
import { useHostModels } from '../conversation-hooks.js'
import { usePluginClientHost } from '../host-port.js'
import { DEFAULT_MODEL_PICKER_COPY, type ModelPickerControlCopy } from './model-picker-model.js'
import { ModelPickerFooter } from './model-picker/ModelPickerFooter.js'
import { ModelPickerHeader } from './model-picker/ModelPickerHeader.js'
import { ModelPickerCatalogList } from './model-picker/ModelPickerRows.js'
import { ModelPickerTrigger } from './model-picker/ModelPickerTrigger.js'
import type {
  ModelPickerControlProps,
  ModelPickerInitialMode,
  ModelPickerNextTurnMode,
  ModelPickerPresetScopeMode,
  ModelPickerSize,
  ModelPickerVariant,
} from './model-picker/types.js'
import { EMPTY_MODELS, EMPTY_TIERS, useModelPickerState } from './model-picker/use-model-picker-state.js'

export type {
  ModelPickerControlProps,
  ModelPickerInitialMode,
  ModelPickerNextTurnMode,
  ModelPickerPresetScopeMode,
  ModelPickerSize,
  ModelPickerVariant,
}

// ---------------------------------------------------------------------------
// ModelPickerControl (shared by the host composer / standby / config forms and
// plugin clients): model and thinking-level picking in a Radix Popover over
// the host model catalog slice (useHostModels stable-handle read, isolated
// from host port value churn). The control reads no churning context: display
// copy arrives via the `copy` prop (English SDK defaults) and refresh notices
// via the `onNotice` callback.
// ---------------------------------------------------------------------------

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
  disabled = false,
  pending = false,
  onNotice,
  onApply,
  onResetDefault,
  onCatalogRefreshed,
  onOpenModelsCenter,
  onReturnFocus,
}: ModelPickerControlProps) {
  // Catalog slice via the stable host port: undefined = capability not
  // injected or first load in flight (explicit unknown state, never a
  // fabricated empty catalog); models: [] = loaded and genuinely empty.
  const catalog = useHostModels()
  const host = usePluginClientHost()
  const copy: ModelPickerControlCopy = { ...DEFAULT_MODEL_PICKER_COPY, ...copyOverride }
  const models = catalog?.models ?? EMPTY_MODELS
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
    allowTiers,
    disabled,
    pending,
    onNotice,
    onApply,
    onResetDefault,
    onCatalogRefreshed,
  })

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
  // 列表高亮：生效模型解析自档位时高亮档位行；按钮标签仍显示具体模型（triggerModel）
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

  return (
    <span
      className={rootClassName}
      ref={state.rootRef}
      data-next-turn={state.hasStagedNextTurn ? 'true' : undefined}
      data-runtime-override={hasRuntimeOverride ? 'true' : undefined}
    >
      <Popover open={state.open} onOpenChange={state.handlePopoverOpenChange}>
        <ModelPickerTrigger
          open={state.open}
          popoverId={popoverId}
          isFieldVariant={isFieldVariant}
          invalid={invalid}
          buttonId={buttonId}
          buttonAriaLabel={buttonAriaLabel}
          buttonTitle={buttonTitle}
          placeholderLabel={placeholderLabel}
          disabled={disabled}
          pending={pending}
          showThinkingLevels={showThinkingLevels}
          triggerModel={triggerModel}
          triggerThinkingInput={triggerThinkingInput}
          models={models}
          tiers={catalog?.modelTiers ?? EMPTY_TIERS}
          hasStagedNextTurn={state.hasStagedNextTurn}
          hasRuntimeOverride={hasRuntimeOverride}
          isNextTurnDisabled={state.isNextTurnDisabled}
          nextTurnMode={nextTurnMode}
          presetScopeMode={presetScopeMode}
          copy={copy}
          renderTrigger={renderTrigger}
        />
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
              // Radix FocusScope defers close auto-focus via setTimeout(0); if another
              // control or overlay already claimed focus, never steal focus back and dismiss it.
              const active = typeof document !== 'undefined' ? document.activeElement : null
              if (active !== null && active !== document.body && active !== document.documentElement) {
                event.preventDefault()
              }
            }}
            onInteractOutside={() => {
              state.interactedOutsideRef.current = true
            }}
            onEscapeKeyDown={(event) => {
              // Stop Esc from bubbling to the global double-Esc abort handler
              event.stopPropagation()
            }}
          >
            <ModelPickerHeader
              query={state.query}
              onQueryChange={state.setQuery}
              onSearchKeyDown={state.handleSearchKeyDown}
              searchInputRef={state.searchInputRef}
              copy={copy}
              hasNextTurnMode={hasScopeSwitcher}
              isNextTurnMode={isHeaderNextTurnMode}
              nextTurnDisabled={headerNextTurnDisabled}
              onSelectNextTurnMode={(next) => {
                if (isPresetScope) {
                  presetScopeMode.onScopeChange(next ? 'nextTurn' : 'session')
                  return
                }
                state.setPickerScope(next ? 'nextTurn' : 'default')
              }}
              canRefresh={canRefresh}
              refreshing={state.refreshing}
              onRefresh={() => {
                void state.refreshCatalog()
              }}
            />
            <ModelPickerCatalogList
              filtered={state.filtered}
              models={models}
              modelThinkingLevels={catalog?.modelThinkingLevels}
              catalogUnknown={catalogUnknown}
              activeIndex={state.activeIndex}
              listEffectiveModel={listEffectiveModel}
              listActiveThinkingLevel={listActiveThinkingLevel}
              showThinkingLevels={showThinkingLevels}
              disabled={disabled}
              copy={copy}
              setItemRef={state.setItemRef}
              onActiveIndexChange={state.setActiveIndex}
              onSelect={state.applySelection}
              onOpenModelsCenter={onOpenModelsCenter}
              onClosePopover={() => state.setOpen(false)}
            />
            <ModelPickerFooter
              activeModeHint={activeModeHint}
              shouldShowReset={shouldShowReset}
              disabled={disabled}
              resetLabel={effectiveResetLabel}
              resetTitle={effectiveResetTitle}
              hasNavItems={state.filtered.navItems.length > 0}
              navHint={copy.navHint}
              onResetDefault={state.resetDefault}
            />
          </PopoverContent>
        </PopoverPortal>
      </Popover>
    </span>
  )
}
