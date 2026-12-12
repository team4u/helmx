import { useEffect, useMemo, useRef, useState } from 'react'
import type * as React from 'react'
import {
  resolveLocalizedText,
  type AskAnswers,
  type AskAnswerValue,
  type AskFieldSpec,
  type AskKind,
} from '@helmx/protocol/browser'
import { Button, HelmxIcon, Input, isImeComposingEvent, Select, Stack, Textarea } from '@helmx/ui'
import { ModelPickerControl } from '@helmx/plugin-client'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useModelPickerControlAdapter } from './model-picker-adapter.js'
import { composeMultiChoiceValues, isMultiChoiceField } from './ask-dock-model.js'

export interface FocusChoiceOptionRequest {
  index: number
  seq: number
}

interface AskChoiceOptionButtonProps {
  index: number
  label: string
  description?: string
  recommended?: boolean
  custom?: boolean
  multiple: boolean
  selected: boolean
  tabIndex: number
  disabled: boolean
  buttonRef: (el: HTMLButtonElement | null) => void
  onFocus: () => void
  onClick: () => void
  onKeyDown: (e: React.KeyboardEvent<HTMLButtonElement>) => void
}

function AskChoiceOptionButton({
  index,
  label,
  description,
  recommended,
  custom,
  multiple,
  selected,
  tabIndex,
  disabled,
  buttonRef,
  onFocus,
  onClick,
  onKeyDown,
}: AskChoiceOptionButtonProps) {
  const { t } = useWebLocale()
  return (
    <button
      ref={buttonRef}
      type="button"
      role={multiple ? 'checkbox' : 'radio'}
      aria-checked={selected}
      tabIndex={tabIndex}
      className={`ask-dock-choice-btn${custom ? ' ask-dock-choice-btn--custom' : ''}${selected ? ' ask-dock-choice-btn--selected' : ''}`}
      disabled={disabled}
      onFocus={onFocus}
      onClick={onClick}
      onKeyDown={onKeyDown}
    >
      <span className="ask-dock-choice-key" aria-hidden="true">{index + 1}</span>
      <span className="ask-dock-choice-body">
        <span className="ask-dock-choice-header">
          <span className="ask-dock-choice-label">{label}</span>
          {recommended === true ? <span className="ask-dock-choice-badge">{t('composer.ask.recommended')}</span> : null}
        </span>
        {description ? <span className="ask-dock-choice-desc">{description}</span> : null}
      </span>
      {multiple || selected ? (
        <span
          className={`ask-dock-choice-check${multiple ? ' ask-dock-choice-check--multi' : ''}${selected ? ' ask-dock-choice-check--active' : ''}`}
          aria-hidden="true"
        >
          {selected ? <HelmxIcon name="check" size={13} /> : null}
        </span>
      ) : null}
    </button>
  )
}

interface AskChoiceGroupProps {
  field: AskFieldSpec
  fieldLabel: string
  value: AskAnswerValue | undefined
  disabled: boolean
  isStepper: boolean
  focusCustomSignal: number
  focusOptionReq?: FocusChoiceOptionRequest
  onChange: (next: AskAnswerValue, meta?: { fromPresetClick?: boolean }) => void
  onSingleOptionEnter: (optValue: string) => void
  onEnterNextOrSubmit: () => void
}

function AskChoiceGroup({
  field,
  fieldLabel,
  value,
  disabled,
  isStepper,
  focusCustomSignal,
  focusOptionReq,
  onChange,
  onSingleOptionEnter,
  onEnterNextOrSubmit,
}: AskChoiceGroupProps) {
  const { locale, t } = useWebLocale()
  const options = field.options ?? []
  const multiple = isMultiChoiceField(field)
  const allowCustom = field.allowCustom === true
  const customPlaceholder = field.placeholder !== undefined ? resolveLocalizedText(field.placeholder, locale) : undefined
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([])
  const customInputRef = useRef<HTMLInputElement | null>(null)
  const presetValues = useMemo(() => new Set(options.map((opt) => opt.value)), [options])

  const singleStr = !multiple && typeof value === 'string' ? value : ''
  const multiList = multiple && Array.isArray(value) ? value : []
  const externalSingleCustom = !multiple && singleStr !== '' && !presetValues.has(singleStr)
  const externalMultiCustom = multiple ? multiList.find((item) => !presetValues.has(item)) : undefined

  const [customOpen, setCustomOpen] = useState(() => allowCustom && (multiple ? externalMultiCustom !== undefined : externalSingleCustom))
  const [customDraft, setCustomDraft] = useState(() => (multiple ? externalMultiCustom : externalSingleCustom ? singleStr : '') ?? '')
  const [focusRequestCount, setFocusRequestCount] = useState(0)
  const [focusedMultiIndex, setFocusedMultiIndex] = useState(0)

  const isCustomActive = allowCustom && (customOpen || (multiple ? externalMultiCustom !== undefined : externalSingleCustom))
  const selectedPresets = useMemo(() => (multiple ? multiList.filter((item) => presetValues.has(item)) : []), [multiple, multiList, presetValues])
  const selectedPresetSet = useMemo(() => new Set(selectedPresets), [selectedPresets])
  const totalChoices = options.length + (allowCustom ? 1 : 0)
  const clampedMultiIndex = Math.min(focusedMultiIndex, Math.max(0, totalChoices - 1))

  const activateCustom = (focusInput: boolean): void => {
    setCustomOpen(true)
    if (focusInput) setFocusRequestCount((n) => n + 1)
    if (multiple) {
      setFocusedMultiIndex(options.length)
      onChange(composeMultiChoiceValues(field, selectedPresets, customDraft), { fromPresetClick: false })
    } else {
      onChange(customDraft, { fromPresetClick: false })
    }
  }

  const prevFocusCustomSignalRef = useRef(focusCustomSignal)
  useEffect(() => {
    if (focusCustomSignal > prevFocusCustomSignalRef.current && allowCustom) activateCustom(true)
    prevFocusCustomSignalRef.current = focusCustomSignal
  }, [focusCustomSignal, allowCustom, multiple, options.length, field, selectedPresets, customDraft, onChange])

  useEffect(() => {
    if (focusRequestCount > 0 && isCustomActive) customInputRef.current?.focus()
  }, [focusRequestCount, isCustomActive])

  useEffect(() => {
    if (focusOptionReq === undefined) return
    const targetBtn = optionRefs.current[focusOptionReq.index]
    if (targetBtn) {
      if (multiple) setFocusedMultiIndex(focusOptionReq.index)
      targetBtn.focus()
    }
  }, [focusOptionReq, multiple])

  const selectedSingleIndex = multiple ? -1 : isCustomActive ? options.length : options.findIndex((opt) => opt.value === singleStr)
  const tabStopIndex = selectedSingleIndex >= 0 ? selectedSingleIndex : 0
  const customInputValue = multiple ? (externalMultiCustom ?? customDraft) : externalSingleCustom ? singleStr : customDraft

  const focusOptionAt = (idx: number): void => {
    if (multiple) {
      setFocusedMultiIndex(idx)
    } else if (allowCustom && idx === options.length) {
      setCustomOpen(true)
      onChange(customDraft, { fromPresetClick: false })
    } else {
      const nextOpt = options[idx]
      if (nextOpt !== undefined) {
        setCustomOpen(false)
        onChange(nextOpt.value, { fromPresetClick: false })
      }
    }
    optionRefs.current[idx]?.focus()
  }

  const handleChoiceKeyDown = (index: number, e: React.KeyboardEvent<HTMLButtonElement>): void => {
    if (disabled || totalChoices === 0 || e.altKey || e.ctrlKey || e.metaKey) return
    if (e.key === 'Enter' && !isImeComposingEvent(e)) {
      e.preventDefault()
      if (allowCustom && index === options.length) {
        if (!isCustomActive || (!multiple && customInputValue.trim() === '')) activateCustom(true)
        else onEnterNextOrSubmit()
        return
      }
      if (multiple) {
        onEnterNextOrSubmit()
        return
      }
      const opt = options[index]
      if (opt !== undefined) {
        setCustomOpen(false)
        onSingleOptionEnter(opt.value)
      }
      return
    }
    const nextIndex =
      e.key === 'ArrowDown' || (!isStepper && e.key === 'ArrowRight')
        ? (index + 1) % totalChoices
        : e.key === 'ArrowUp' || (!isStepper && e.key === 'ArrowLeft')
          ? (index - 1 + totalChoices) % totalChoices
          : e.key === 'Home'
            ? 0
            : e.key === 'End'
              ? totalChoices - 1
              : null
    if (nextIndex === null) return
    e.preventDefault()
    focusOptionAt(nextIndex)
  }

  const handlePresetClick = (optValue: string): void => {
    if (multiple) {
      const nextSet = new Set(selectedPresetSet)
      if (nextSet.has(optValue)) nextSet.delete(optValue)
      else nextSet.add(optValue)
      onChange(
        composeMultiChoiceValues(field, [...nextSet], isCustomActive ? (externalMultiCustom ?? customDraft) : undefined),
        { fromPresetClick: false },
      )
      return
    }
    setCustomOpen(false)
    onChange(optValue, { fromPresetClick: true })
  }

  const handleCustomButtonClick = (): void => {
    if (!allowCustom) return
    if (multiple && isCustomActive) {
      setFocusedMultiIndex(options.length)
      setCustomOpen(false)
      onChange(composeMultiChoiceValues(field, selectedPresets, undefined), { fromPresetClick: false })
      return
    }
    activateCustom(true)
  }

  const handleCustomInputKeyDown = (e: React.KeyboardEvent<HTMLInputElement>): void => {
    if (e.key === 'Escape' && !isImeComposingEvent(e)) {
      e.preventDefault()
      e.stopPropagation()
      optionRefs.current[options.length]?.focus()
      return
    }
    if (!e.altKey && !e.ctrlKey && !e.metaKey && !isImeComposingEvent(e) && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      e.preventDefault()
      e.stopPropagation()
      if (e.key === 'ArrowUp') {
        if (customInputValue.trim() === '' && options.length > 0) focusOptionAt(options.length - 1)
        else optionRefs.current[options.length]?.focus()
      } else if (options.length > 0) {
        focusOptionAt(0)
      } else {
        optionRefs.current[options.length]?.focus()
      }
      return
    }
    if (e.key === 'Enter') {
      e.preventDefault()
      if (isImeComposingEvent(e)) e.stopPropagation()
      else onEnterNextOrSubmit()
    }
  }

  const activeTabIndex = multiple ? clampedMultiIndex : tabStopIndex

  return (
    <div className="ask-dock-choice-wrap">
      {multiple ? <div className="ask-dock-choice-meta">{t('composer.ask.multiHint')}</div> : null}
      <div className="ask-dock-choice-group" role={multiple ? 'group' : 'radiogroup'} aria-label={fieldLabel}>
        {options.map((opt, index) => (
          <AskChoiceOptionButton
            key={opt.value}
            index={index}
            label={resolveLocalizedText(opt.label, locale)}
            description={opt.description !== undefined ? resolveLocalizedText(opt.description, locale) : undefined}
            recommended={opt.recommended}
            multiple={multiple}
            selected={multiple ? selectedPresetSet.has(opt.value) : !isCustomActive && singleStr === opt.value}
            tabIndex={index === activeTabIndex ? 0 : -1}
            disabled={disabled}
            buttonRef={(el) => { optionRefs.current[index] = el }}
            onFocus={() => { if (multiple) setFocusedMultiIndex(index) }}
            onClick={() => handlePresetClick(opt.value)}
            onKeyDown={(e) => handleChoiceKeyDown(index, e)}
          />
        ))}
        {allowCustom ? (
          <>
            <AskChoiceOptionButton
              key="__custom__"
              index={options.length}
              label={t('composer.ask.otherOption')}
              custom
              multiple={multiple}
              selected={isCustomActive}
              tabIndex={options.length === activeTabIndex ? 0 : -1}
              disabled={disabled}
              buttonRef={(el) => { optionRefs.current[options.length] = el }}
              onFocus={() => { if (multiple) setFocusedMultiIndex(options.length) }}
              onClick={handleCustomButtonClick}
              onKeyDown={(e) => handleChoiceKeyDown(options.length, e)}
            />
            {isCustomActive ? (
              <div className="ask-dock-choice-custom">
                <Input
                  ref={customInputRef}
                  type="text"
                  size="sm"
                  value={customInputValue}
                  disabled={disabled}
                  placeholder={customPlaceholder ?? t('composer.ask.otherPlaceholder')}
                  aria-label={t('composer.ask.otherOption')}
                  onChange={(e) => {
                    const nextText = e.target.value
                    setCustomDraft(nextText)
                    onChange(
                      multiple ? composeMultiChoiceValues(field, selectedPresets, nextText) : nextText,
                      { fromPresetClick: false },
                    )
                  }}
                  onKeyDown={handleCustomInputKeyDown}
                  autoComplete="off"
                />
              </div>
            ) : null}
          </>
        ) : null}
      </div>
    </div>
  )
}

function AskModelField({
  conversationId,
  field,
  fieldId,
  fieldLabel,
  stringValue,
  thinkingLevelValue,
  disabled,
  onPatchAnswers,
}: {
  conversationId: number
  field: AskFieldSpec
  fieldId: string
  fieldLabel: string
  stringValue: string
  thinkingLevelValue?: string
  disabled: boolean
  onPatchAnswers: (patch: AskAnswers, meta?: { fromPresetClick?: boolean }) => void
}) {
  const { t } = useWebLocale()
  const pickerAdapter = useModelPickerControlAdapter(conversationId)
  const placeholder = t('composer.ask.modelKeepCurrent')
  const thinkingField = typeof field.thinkingLevelField === 'string' && field.thinkingLevelField !== '' ? field.thinkingLevelField : undefined
  const activeThinking = thinkingField !== undefined ? (thinkingLevelValue ?? '') : ''
  const displayTitle = stringValue ? (activeThinking ? `${stringValue} · ${activeThinking}` : stringValue) : placeholder
  const patchModel = (id: string, level = '') =>
    onPatchAnswers(thinkingField !== undefined ? { [field.name]: id, [thinkingField]: level } : { [field.name]: id })

  return (
    <ModelPickerControl
      variant="field"
      size="md"
      buttonId={fieldId}
      buttonAriaLabel={`${fieldLabel}: ${displayTitle}`}
      buttonTitle={displayTitle}
      placeholderLabel={placeholder}
      effectiveModel={stringValue || undefined}
      activeThinkingLevel={activeThinking}
      resetLabel={placeholder}
      resetTitle={t('composer.ask.modelResetTitle')}
      popoverSide="top"
      enableShortcut={false}
      showThinkingLevels={thinkingField !== undefined}
      disabled={disabled}
      copy={pickerAdapter.copy}
      onNotice={pickerAdapter.onNotice}
      onOpenModelsCenter={pickerAdapter.onOpenModelsCenter}
      onApply={(id, level) => patchModel(id, level ?? '')}
      onResetDefault={() => patchModel('')}
    />
  )
}

function AskConfirmButtons({
  askKind,
  field,
  stringValue,
  disabled,
  onStringChange,
}: {
  askKind: AskKind
  field: AskFieldSpec
  stringValue: string
  disabled: boolean
  onStringChange: (value: string) => void
}) {
  const { locale, t } = useWebLocale()
  const yesRef = useRef<HTMLButtonElement | null>(null)
  const noRef = useRef<HTMLButtonElement | null>(null)
  const yesText = field.confirmLabel !== undefined ? resolveLocalizedText(field.confirmLabel, locale) : t(askKind === 'question' ? 'composer.ask.confirmYes' : 'composer.ask.approve')
  const noText = field.rejectLabel !== undefined ? resolveLocalizedText(field.rejectLabel, locale) : t(askKind === 'question' ? 'composer.ask.confirmNo' : 'composer.ask.reject')

  const swapFocus = (e: React.KeyboardEvent<HTMLButtonElement>, targetRef: React.RefObject<HTMLButtonElement | null>) => {
    if (!e.altKey && !e.ctrlKey && !e.metaKey && ['ArrowLeft', 'ArrowUp', 'ArrowRight', 'ArrowDown'].includes(e.key)) {
      e.preventDefault()
      targetRef.current?.focus()
    }
  }

  return (
    <Stack direction="horizontal" inline gap="xs" className="ask-dock-confirm-actions">
      <Button ref={yesRef} variant={stringValue === 'true' ? 'primary' : 'secondary'} size="sm" icon={<HelmxIcon name="check" size={12} />} disabled={disabled} onClick={() => onStringChange('true')} onKeyDown={(e) => swapFocus(e, noRef)}>
        {yesText}
      </Button>
      <Button ref={noRef} variant={stringValue === 'false' ? 'danger' : 'secondary'} size="sm" icon={<HelmxIcon name="x" size={12} />} disabled={disabled} onClick={() => onStringChange('false')} onKeyDown={(e) => swapFocus(e, yesRef)}>
        {noText}
      </Button>
    </Stack>
  )
}

export interface AskFieldInputProps {
  conversationId: number
  askKind: AskKind
  isStepper: boolean
  field: AskFieldSpec
  fieldId: string
  fieldLabel: string
  value: AskAnswerValue | undefined
  thinkingLevelValue?: string
  focusCustomSignal: number
  focusOptionReq?: FocusChoiceOptionRequest
  onPatchAnswers: (patch: AskAnswers, meta?: { fromPresetClick?: boolean }) => void
  onSingleOptionEnter: (optValue: string) => void
  onEnterNextOrSubmit: () => void
  onExitTextToCard: () => void
  disabled: boolean
}

export function AskFieldInput({
  conversationId,
  askKind,
  isStepper,
  field,
  fieldId,
  fieldLabel,
  value,
  thinkingLevelValue,
  focusCustomSignal,
  focusOptionReq,
  onPatchAnswers,
  onSingleOptionEnter,
  onEnterNextOrSubmit,
  onExitTextToCard,
  disabled,
}: AskFieldInputProps) {
  const { locale, t } = useWebLocale()
  const stringValue = typeof value === 'string' ? value : ''
  const onStringChange = (v: string): void => onPatchAnswers({ [field.name]: v })

  if (field.type === 'select') {
    const options = [
      { value: '', label: t('composer.ask.selectPlaceholder') },
      ...(field.options ?? []).map((opt) => ({ value: opt.value, label: resolveLocalizedText(opt.label, locale) })),
    ]
    return <Select value={stringValue} disabled={disabled} options={options} onChange={(e) => onStringChange(e.target.value)} />
  }
  if (field.type === 'choice') {
    return (
      <AskChoiceGroup
        field={field}
        fieldLabel={fieldLabel}
        value={value}
        disabled={disabled}
        isStepper={isStepper}
        focusCustomSignal={focusCustomSignal}
        focusOptionReq={focusOptionReq}
        onChange={(nextVal, meta) => onPatchAnswers({ [field.name]: nextVal }, meta)}
        onSingleOptionEnter={onSingleOptionEnter}
        onEnterNextOrSubmit={onEnterNextOrSubmit}
      />
    )
  }
  if (field.type === 'model') {
    return (
      <AskModelField
        conversationId={conversationId}
        field={field}
        fieldId={fieldId}
        fieldLabel={fieldLabel}
        stringValue={stringValue}
        thinkingLevelValue={thinkingLevelValue}
        disabled={disabled}
        onPatchAnswers={onPatchAnswers}
      />
    )
  }
  if (field.type === 'confirm') {
    return <AskConfirmButtons askKind={askKind} field={field} stringValue={stringValue} disabled={disabled} onStringChange={onStringChange} />
  }

  const placeholderText = field.placeholder !== undefined ? resolveLocalizedText(field.placeholder, locale) : fieldLabel
  const handleTextKeyDown = (multiline: boolean) => (e: React.KeyboardEvent): void => {
    if (e.key === 'Escape' && !isImeComposingEvent(e)) {
      e.preventDefault()
      e.stopPropagation()
      onExitTextToCard()
      return
    }
    if (multiline) {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && !isImeComposingEvent(e)) {
        e.preventDefault()
        onEnterNextOrSubmit()
      }
      return
    }
    if (e.key === 'Enter') {
      e.preventDefault()
      if (isImeComposingEvent(e)) e.stopPropagation()
      else onEnterNextOrSubmit()
    }
  }

  if (field.multiline === true) {
    return <Textarea value={stringValue} disabled={disabled} placeholder={placeholderText} rows={3} onChange={(e) => onStringChange(e.target.value)} onKeyDown={handleTextKeyDown(true)} />
  }
  return <Input type="text" value={stringValue} disabled={disabled} placeholder={placeholderText} onChange={(e) => onStringChange(e.target.value)} onKeyDown={handleTextKeyDown(false)} autoComplete="off" />
}
