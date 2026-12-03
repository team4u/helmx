import type { ReactNode } from 'react'
import { MODEL_TIER_PREFIX, type HostModelEntry, type ModelTierCatalogEntry } from '@helmx/protocol/browser'
import {
  Badge,
  HelmxIcon,
  IconButton,
  PopoverAnchor,
  PopoverTrigger,
  useFieldControlProps,
} from '@helmx/ui'
import {
  DEFAULT_MODEL_PICKER_COPY,
  formatModelPickerCopy,
  formatModelShortName,
  resolveEffectiveThinkingLevel,
  type ModelPickerControlCopy,
} from '../model-picker-model.js'
import type { ModelPickerNextTurnMode, ModelPickerPresetScopeMode } from './types.js'

export interface ModelPickerTriggerProps {
  open: boolean
  popoverId: string
  isFieldVariant: boolean
  invalid?: boolean
  buttonId?: string
  buttonAriaLabel?: string
  buttonTitle?: string
  placeholderLabel?: string
  disabled: boolean
  pending: boolean
  showThinkingLevels: boolean
  triggerModel: string | undefined
  triggerThinkingInput: string
  models: ReadonlyArray<HostModelEntry>
  tiers: ReadonlyArray<ModelTierCatalogEntry>
  hasStagedNextTurn: boolean
  hasRuntimeOverride: boolean
  isNextTurnDisabled: boolean
  nextTurnMode?: ModelPickerNextTurnMode
  presetScopeMode?: ModelPickerPresetScopeMode
  copy: ModelPickerControlCopy
  renderTrigger?: (state: { open: boolean; disabled: boolean; pending: boolean }) => ReactNode
}

export function ModelPickerTrigger({
  open,
  popoverId,
  isFieldVariant,
  invalid,
  buttonId,
  buttonAriaLabel,
  buttonTitle,
  placeholderLabel,
  disabled,
  pending,
  showThinkingLevels,
  triggerModel,
  triggerThinkingInput,
  models,
  tiers,
  hasStagedNextTurn,
  hasRuntimeOverride,
  isNextTurnDisabled,
  nextTurnMode,
  presetScopeMode,
  copy,
  renderTrigger,
}: ModelPickerTriggerProps): ReactNode {
  const currentModel =
    triggerModel !== undefined && triggerModel !== ''
      ? models.find((model) => model.id === triggerModel)
      : undefined
  const currentTier =
    triggerModel !== undefined && triggerModel.startsWith(`${MODEL_TIER_PREFIX}/`)
      ? tiers.find((tier) => `${MODEL_TIER_PREFIX}/${tier.id}` === triggerModel)
      : undefined
  const rawShortName = formatModelShortName(triggerModel)
  const shortName = rawShortName !== '' ? rawShortName : (placeholderLabel ?? copy.defaultLabel)
  const currentLevels = currentModel?.thinkingLevels ?? currentTier?.thinkingLevels ?? ['off']
  const supportsThinking = showThinkingLevels && currentLevels.some((level) => level !== 'off')
  // Effective level display: the caller's level, or a selected tier's own preset when
  // that level is empty, converged the way the kernel clamps.
  const displayLevelInput = triggerThinkingInput !== '' ? triggerThinkingInput : (currentTier?.thinkingLevel ?? '')
  const effectiveLevel = resolveEffectiveThinkingLevel(currentLevels, displayLevelInput)
  const showLevel = supportsThinking && effectiveLevel !== '' && effectiveLevel !== 'off'

  const customTrigger = renderTrigger !== undefined ? renderTrigger({ open, disabled, pending }) : undefined
  const hasCustomTrigger =
    customTrigger !== null && customTrigger !== undefined && customTrigger !== false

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
  const isPlaceholder = rawShortName === ''
  const triggerClassName = isFieldVariant
    ? 'helmx-model-picker-trigger composer-model-button'
    : 'btn btn-ghost btn-sm composer-model-button'
  const labelClassName =
    isFieldVariant && isPlaceholder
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
    : hasStagedNextTurn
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
      : (copy.clearNextTurnLabel ??
        DEFAULT_MODEL_PICKER_COPY.clearNextTurnLabel ??
        'Clear one-turn override')

  const triggerBody = (
    <>
      {pending ? <HelmxIcon name="loader" size={12} className="spin-slow" /> : null}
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
    </>
  )

  return (
    <>
      {renderTrigger !== undefined ? (
        hasCustomTrigger ? (
          <PopoverTrigger asChild>{customTrigger}</PopoverTrigger>
        ) : (
          <PopoverAnchor asChild>
            <span className="helmx-model-picker-anchor" aria-hidden="true" />
          </PopoverAnchor>
        )
      ) : isFieldVariant ? (
        <PopoverTrigger asChild>
          <button
            id={resolvedButtonId}
            type="button"
            role="combobox"
            aria-haspopup="dialog"
            aria-controls={popoverId}
            className={triggerClassName}
            disabled={disabled || pending}
            aria-invalid={resolvedInvalid ? true : undefined}
            data-invalid={resolvedInvalid ? 'true' : undefined}
            aria-expanded={open}
            aria-describedby={resolvedAriaDescribedBy}
            aria-label={resolvedTriggerAriaLabel}
            title={buttonTitle}
          >
            {triggerBody}
          </button>
        </PopoverTrigger>
      ) : (
        <PopoverTrigger asChild>
          <button
            id={resolvedButtonId}
            type="button"
            className={triggerClassName}
            disabled={disabled || pending}
            data-invalid={resolvedInvalid ? 'true' : undefined}
            aria-expanded={open}
            aria-describedby={resolvedAriaDescribedBy}
            aria-label={resolvedTriggerAriaLabel}
            title={buttonTitle}
          >
            {triggerBody}
          </button>
        </PopoverTrigger>
      )}
      {!isFieldVariant && renderTrigger === undefined && hasStagedNextTurn && !isNextTurnDisabled ? (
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
    </>
  )
}
