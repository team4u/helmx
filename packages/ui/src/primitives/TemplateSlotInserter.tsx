/**
 * Built-in `{{...}}` template slot inserter for `<MarkdownEditor enableTemplateSlotInserter />`:
 * 1. Compact toolbar `<Popover>` variable builder (9 slot presets, variable name, default/enum
 *    options, live `formatTemplateSlotToken(...)` preview, Enter/Click insert);
 * 2. Lightweight non-focus-stealing `{{` quick-pick menu (`PopoverHeader` + `PopoverItem` +
 *    `useListKeyboardNav`) that works identically in both WYSIWYG and Source modes.
 *
 * Fast Refresh compliant: exports only React components and TS types.
 */
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from 'react'
import type { LocalizedText, TemplateSlotFormat } from '@helmx/protocol/browser'
import { resolveLocalizedText, useUiLocale } from '../ui-locale-context.js'
import { Button } from './Button.js'
import { Input } from './Input.js'
import {
  Popover,
  PopoverAnchor,
  PopoverContent,
  PopoverHeader,
  PopoverItem,
  PopoverPortal,
  PopoverTrigger,
} from './Popover.js'
import { Select, type SelectOption } from './Select.js'
import type { UseListKeyboardNavKeyEvent } from './use-list-keyboard-nav.js'
import {
  MARKDOWN_EDITOR_COPY,
  buildCustomSlotToken,
  buildPresetQuickToken,
  filterTemplateSlotPresets,
  findTemplateSlotPreset,
  type TemplateSlotPresetId,
} from './markdown-editor/config.js'

export interface TemplateSlotBuilderPopoverProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  disabled?: boolean
  showTriggerButton: boolean
  allowedFormats?: ReadonlyArray<TemplateSlotFormat>
  portalContainer?: HTMLElement | null
  onInsertToken: (token: string) => void
  onCancelFocusEditor?: () => void
}

export interface TemplateSlotQuickPickProps {
  open: boolean
  activeIndex: number
  allowedFormats?: ReadonlyArray<TemplateSlotFormat>
  onActiveIndexChange: (index: number) => void
  getItemRef: (index: number) => (node: HTMLElement | null) => void
  onPickPresetToken: (token: string) => void
  onOpenCustomBuilder: () => void
}

export type { UseListKeyboardNavKeyEvent }

export function TemplateSlotBuilderPopover({
  open,
  onOpenChange,
  disabled = false,
  showTriggerButton,
  allowedFormats,
  portalContainer,
  onInsertToken,
  onCancelFocusEditor,
}: TemplateSlotBuilderPopoverProps): ReactNode {
  const locale = useUiLocale()
  const t = useCallback(
    (entry: LocalizedText) => resolveLocalizedText(entry, locale),
    [locale],
  )

  const presetFieldId = useId()
  const nameInputId = useId()
  const defaultInputId = useId()
  const optionsInputId = useId()
  const nameInputRef = useRef<HTMLInputElement | null>(null)

  const [presetId, setPresetId] = useState<TemplateSlotPresetId>('required')
  const [name, setName] = useState<string>('')
  const [defaultValue, setDefaultValue] = useState<string>('')
  const [enumOptionsText, setEnumOptionsText] = useState<string>('a|b')

  const visiblePresets = useMemo(
    () => filterTemplateSlotPresets(allowedFormats),
    [allowedFormats],
  )
  const effectivePresetId: TemplateSlotPresetId = visiblePresets.some((item) => item.id === presetId)
    ? presetId
    : (visiblePresets[0]?.id ?? 'required')
  const activePreset = useMemo(() => findTemplateSlotPreset(effectivePresetId), [effectivePresetId])

  const presetOptions = useMemo<ReadonlyArray<SelectOption>>(
    () =>
      visiblePresets.map((item) => ({
        value: item.id,
        label: resolveLocalizedText(item.label, locale),
      })),
    [visiblePresets, locale],
  )

  const previewToken = useMemo(
    () =>
      buildCustomSlotToken({
        presetId: effectivePresetId,
        name,
        defaultValue,
        enumOptionsText,
      }),
    [effectivePresetId, name, defaultValue, enumOptionsText],
  )

  const fallbackPreview = useMemo(() => {
    const sampleName = name.trim() !== '' ? name.trim() : activePreset.sampleName
    return (
      buildCustomSlotToken({
        presetId: effectivePresetId,
        name: sampleName,
        defaultValue: defaultValue !== '' ? defaultValue : (activePreset.sampleDefault ?? ''),
        enumOptionsText: enumOptionsText.trim() !== '' ? enumOptionsText : 'a|b',
      }) ?? activePreset.syntaxHint
    )
  }, [activePreset, effectivePresetId, name, defaultValue, enumOptionsText])

  useEffect(() => {
    if (!open) return
    const timer = setTimeout(() => {
      nameInputRef.current?.focus()
      nameInputRef.current?.select()
    }, 0)
    return () => clearTimeout(timer)
  }, [open])

  const handleApply = useCallback((): void => {
    if (previewToken === null) return
    onInsertToken(previewToken)
    setName('')
    onOpenChange(false)
  }, [previewToken, onInsertToken, onOpenChange])

  const handleCancel = useCallback((): void => {
    onOpenChange(false)
    onCancelFocusEditor?.()
  }, [onOpenChange, onCancelFocusEditor])

  const handleInputKeyDown = useCallback(
    (event: KeyboardEvent<HTMLInputElement>): void => {
      if (event.nativeEvent.isComposing || event.keyCode === 229) return
      if (event.key === 'Enter') {
        event.preventDefault()
        event.stopPropagation()
        if (previewToken !== null) {
          handleApply()
        }
      } else if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        handleCancel()
      }
    },
    [previewToken, handleApply, handleCancel],
  )

  const preventMouseDownFocusLoss = useCallback((event: MouseEvent<HTMLButtonElement>): void => {
    event.preventDefault()
  }, [])

  if (!showTriggerButton && !open) {
    return null
  }

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      {showTriggerButton ? (
        <PopoverTrigger asChild>
          <Button
            variant="ghost"
            size="xs"
            icon="sliders"
            disabled={disabled}
            className="helmx-md-slot-trigger"
            onMouseDown={preventMouseDownFocusLoss}
          >
            {t(MARKDOWN_EDITOR_COPY.insertVariable)}
          </Button>
        </PopoverTrigger>
      ) : (
        <PopoverAnchor asChild>
          <span className="helmx-md-slot-anchor" aria-hidden="true" />
        </PopoverAnchor>
      )}
      <PopoverPortal container={portalContainer}>
        <PopoverContent
          portalled={false}
          align={showTriggerButton ? 'end' : 'start'}
          collisionPadding={8}
          sideOffset={6}
          className="helmx-md-slot-popover"
          onOpenAutoFocus={(event) => {
            event.preventDefault()
            nameInputRef.current?.focus()
          }}
        >
          <PopoverHeader
            title={t(MARKDOWN_EDITOR_COPY.insertVariable)}
            subtitle={t(MARKDOWN_EDITOR_COPY.insertVariableSubtitle)}
            divider
          />
          <div className="helmx-md-slot-builder">
            <div className="helmx-md-slot-field">
              <label className="helmx-md-slot-label" htmlFor={presetFieldId}>
                {t(MARKDOWN_EDITOR_COPY.presetLabel)}
              </label>
              <Select
                id={presetFieldId}
                size="sm"
                value={effectivePresetId}
                options={presetOptions}
                aria-label={t(MARKDOWN_EDITOR_COPY.presetLabel)}
                onChange={(e) => setPresetId(e.target.value as TemplateSlotPresetId)}
              />
            </div>

            <div className="helmx-md-slot-field">
              <label className="helmx-md-slot-label" htmlFor={nameInputId}>
                {t(MARKDOWN_EDITOR_COPY.variableNameLabel)}
              </label>
              <Input
                ref={nameInputRef}
                id={nameInputId}
                size="sm"
                mono
                value={name}
                placeholder={t(MARKDOWN_EDITOR_COPY.variableNamePlaceholder)}
                aria-label={t(MARKDOWN_EDITOR_COPY.variableNameLabel)}
                onChange={(e) => setName(e.target.value)}
                onKeyDown={handleInputKeyDown}
              />
            </div>

            {activePreset.kind === 'default' ? (
              <div className="helmx-md-slot-field">
                <label className="helmx-md-slot-label" htmlFor={defaultInputId}>
                  {t(MARKDOWN_EDITOR_COPY.defaultValueLabel)}
                </label>
                <Input
                  id={defaultInputId}
                  size="sm"
                  mono
                  value={defaultValue}
                  placeholder={t(MARKDOWN_EDITOR_COPY.defaultValuePlaceholder)}
                  aria-label={t(MARKDOWN_EDITOR_COPY.defaultValueLabel)}
                  onChange={(e) => setDefaultValue(e.target.value)}
                  onKeyDown={handleInputKeyDown}
                />
              </div>
            ) : null}

            {activePreset.kind === 'enum' ? (
              <div className="helmx-md-slot-field">
                <label className="helmx-md-slot-label" htmlFor={optionsInputId}>
                  {t(MARKDOWN_EDITOR_COPY.enumOptionsLabel)}
                </label>
                <Input
                  id={optionsInputId}
                  size="sm"
                  mono
                  value={enumOptionsText}
                  placeholder={t(MARKDOWN_EDITOR_COPY.enumOptionsPlaceholder)}
                  aria-label={t(MARKDOWN_EDITOR_COPY.enumOptionsLabel)}
                  onChange={(e) => setEnumOptionsText(e.target.value)}
                  onKeyDown={handleInputKeyDown}
                />
              </div>
            ) : null}

            <div className="helmx-md-slot-field">
              <span className="helmx-md-slot-label">{t(MARKDOWN_EDITOR_COPY.previewLabel)}</span>
              <div className="helmx-md-slot-preview mono">
                {previewToken ?? fallbackPreview}
              </div>
              {name.trim() !== '' && previewToken === null ? (
                <span className="helmx-md-slot-hint">{t(MARKDOWN_EDITOR_COPY.invalidSlotHint)}</span>
              ) : null}
            </div>

            <div className="helmx-md-slot-actions">
              <Button variant="ghost" size="xs" onClick={handleCancel}>
                {t(MARKDOWN_EDITOR_COPY.cancelButton)}
              </Button>
              <Button
                variant="primary"
                size="xs"
                disabled={previewToken === null}
                onClick={handleApply}
              >
                {t(MARKDOWN_EDITOR_COPY.insertButton)}
              </Button>
            </div>
          </div>
        </PopoverContent>
      </PopoverPortal>
    </Popover>
  )
}

export function TemplateSlotQuickPick({
  open,
  activeIndex,
  allowedFormats,
  onActiveIndexChange,
  getItemRef,
  onPickPresetToken,
  onOpenCustomBuilder,
}: TemplateSlotQuickPickProps): ReactNode {
  const locale = useUiLocale()
  const t = useCallback(
    (entry: LocalizedText) => resolveLocalizedText(entry, locale),
    [locale],
  )
  const visiblePresets = useMemo(
    () => filterTemplateSlotPresets(allowedFormats),
    [allowedFormats],
  )

  const preventFocusSteal = useCallback((event: MouseEvent<HTMLElement>): void => {
    event.preventDefault()
  }, [])

  if (!open) return null

  const customIdx = visiblePresets.length

  return (
    <div
      className="helmx-md-quickpick"
      role="listbox"
      tabIndex={-1}
      aria-label={t(MARKDOWN_EDITOR_COPY.quickPickTitle)}
      onMouseDown={preventFocusSteal}
    >
      <PopoverHeader title={t(MARKDOWN_EDITOR_COPY.quickPickTitle)} divider />
      <div className="helmx-md-quickpick-list">
        {visiblePresets.map((preset, index) => {
          const token = buildPresetQuickToken(preset)
          const isActive = activeIndex === index
          return (
            <PopoverItem
              key={preset.id}
              ref={getItemRef(index)}
              role="option"
              aria-selected={isActive}
              active={isActive}
              trailing={<span className="helmx-md-quickpick-token mono">{token}</span>}
              onMouseEnter={() => onActiveIndexChange(index)}
              onClick={() => onPickPresetToken(token)}
            >
              {t(preset.label)}
            </PopoverItem>
          )
        })}
        <PopoverItem
          ref={getItemRef(customIdx)}
          role="option"
          aria-selected={activeIndex === customIdx}
          active={activeIndex === customIdx}
          icon="sliders"
          meta={t(MARKDOWN_EDITOR_COPY.quickPickCustomMeta)}
          onMouseEnter={() => onActiveIndexChange(customIdx)}
          onClick={onOpenCustomBuilder}
        >
          {t(MARKDOWN_EDITOR_COPY.quickPickCustom)}
        </PopoverItem>
      </div>
    </div>
  )
}
