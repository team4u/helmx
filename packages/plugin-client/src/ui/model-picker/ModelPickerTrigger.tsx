import type { ReactNode } from 'react'
import { MODEL_TIER_PREFIX, type HostModelEntry, type ModelTierCatalogEntry } from '@helmx/protocol/browser'
import {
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
import type { ModelPickerNextTurnMode } from './types.js'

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
  isNextTurnDisabled: boolean
  nextTurnMode?: ModelPickerNextTurnMode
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
  isNextTurnDisabled,
  nextTurnMode,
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
  const rawShortName =
    currentTier?.displayLabel !== undefined && currentTier.displayLabel !== ''
      ? currentTier.displayLabel
      : formatModelShortName(triggerModel)
  const shortName = rawShortName !== '' ? rawShortName : (placeholderLabel ?? copy.defaultLabel)
  const currentLevels = currentModel?.thinkingLevels ?? currentTier?.thinkingLevels ?? ['off']
  const supportsThinking = showThinkingLevels && currentLevels.some((level) => level !== 'off')
  // Effective level display: the caller's level, or a selected tier's own preset when
  // that level is empty, converged the way the kernel clamps.
  const displayLevelInput = triggerThinkingInput !== '' ? triggerThinkingInput : (currentTier?.thinkingLevel ?? '')
  const effectiveLevel = resolveEffectiveThinkingLevel(currentLevels, displayLevelInput)
  const suppressTriggerLevel = !hasStagedNextTurn && currentTier?.preserveRef === true
  const showLevel =
    !suppressTriggerLevel && supportsThinking && effectiveLevel !== '' && effectiveLevel !== 'off'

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

  const triggerBody = (
    <>
      {pending ? <HelmxIcon name="loader" size={12} className="spin-slow" /> : null}
      {!pending && currentTier?.displayGroup === 'orchestrator' ? (
        <HelmxIcon name="git-pull-request" size={11.5} className="composer-model-tier-trigger-icon" />
      ) : null}
      <span className={labelClassName}>{shortName}</span>
      {showLevel ? <span className="composer-model-level">· {effectiveLevel}</span> : null}
      {hasStagedNextTurn ? (
        <span className="badge badge-accent composer-model-next-turn-badge">
          {copy.nextTurnBadge ?? DEFAULT_MODEL_PICKER_COPY.nextTurnBadge}
        </span>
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
      {renderTrigger === undefined && hasStagedNextTurn && !isNextTurnDisabled ? (
        <IconButton
          icon={<HelmxIcon name="x" size={12} />}
          variant="ghost"
          size="xs"
          className="composer-model-next-turn-clear"
          disabled={disabled || pending}
          label={copy.clearNextTurnLabel ?? DEFAULT_MODEL_PICKER_COPY.clearNextTurnLabel ?? 'Clear one-turn override'}
          title={copy.clearNextTurnLabel ?? DEFAULT_MODEL_PICKER_COPY.clearNextTurnLabel ?? 'Clear one-turn override'}
          onClick={() => nextTurnMode?.onChange(null)}
        />
      ) : null}
    </>
  )
}
