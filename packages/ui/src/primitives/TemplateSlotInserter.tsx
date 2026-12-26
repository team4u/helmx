/**
 * Built-in `{{...}}` template slot builder popover & `{{` quick-pick menu (Fast Refresh compliant).
 */
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react'
import type { TemplateSlotFormat } from '@helmx/protocol/browser'
import { useUiTranslator } from '../ui-locale-context.js'
import { Button } from './Button.js'
import { Input } from './Input.js'
import { Popover, PopoverAnchor, PopoverContent, PopoverHeader, PopoverItem, PopoverPortal, PopoverTrigger } from './Popover.js'
import type { usePopoverOptions } from './roving-nav.js'
import { Select, type SelectOption } from './Select.js'
import {
  MARKDOWN_EDITOR_COPY, buildCustomSlotToken, buildPresetQuickToken,
  filterTemplateSlotPresets, findTemplateSlotPreset, type TemplateSlotPresetDescriptor, type TemplateSlotPresetId,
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

function SlotField({ htmlFor, label, children }: { htmlFor?: string; label: string; children: ReactNode }): ReactNode {
  return (
    <div className="helmx-md-slot-field">
      {htmlFor !== undefined
        ? <label className="helmx-md-slot-label" htmlFor={htmlFor}>{label}</label>
        : <span className="helmx-md-slot-label">{label}</span>}
      {children}
    </div>
  )
}

export function TemplateSlotBuilderPopover({
  open, onOpenChange, disabled = false, showTriggerButton,
  allowedFormats, portalContainer, onInsertToken, onCancelFocusEditor,
}: TemplateSlotBuilderPopoverProps): ReactNode {
  const t = useUiTranslator()
  const presetFieldId = useId()
  const nameInputId = useId()
  const defaultInputId = useId()
  const optionsInputId = useId()
  const nameInputRef = useRef<HTMLInputElement | null>(null)

  const [presetId, setPresetId] = useState<TemplateSlotPresetId>('required')
  const [name, setName] = useState('')
  const [defaultValue, setDefaultValue] = useState('')
  const [enumOptionsText, setEnumOptionsText] = useState('a|b')

  const visiblePresets = useMemo(() => filterTemplateSlotPresets(allowedFormats), [allowedFormats])
  const effectivePresetId: TemplateSlotPresetId = visiblePresets.some((i) => i.id === presetId) ? presetId : (visiblePresets[0]?.id ?? 'required')
  const activePreset = useMemo(() => findTemplateSlotPreset(effectivePresetId), [effectivePresetId])
  const presetOptions = useMemo<ReadonlyArray<SelectOption>>(
    () => visiblePresets.map((item) => ({ value: item.id, label: t(item.label) })),
    [visiblePresets, t],
  )
  const previewToken = useMemo(
    () => buildCustomSlotToken({ presetId: effectivePresetId, name, defaultValue, enumOptionsText }),
    [effectivePresetId, name, defaultValue, enumOptionsText],
  )
  const fallbackPreview = useMemo(() => (
    buildCustomSlotToken({
      presetId: effectivePresetId,
      name: name.trim() || activePreset.sampleName,
      defaultValue: defaultValue || (activePreset.sampleDefault ?? ''),
      enumOptionsText: enumOptionsText.trim() || 'a|b',
    }) ?? activePreset.syntaxHint
  ), [activePreset, effectivePresetId, name, defaultValue, enumOptionsText])

  useEffect(() => {
    if (!open) return
    const timer = setTimeout(() => { nameInputRef.current?.focus(); nameInputRef.current?.select() }, 0)
    return () => clearTimeout(timer)
  }, [open])

  const handleApply = (): void => {
    if (previewToken === null) return
    onInsertToken(previewToken)
    setName('')
    onOpenChange(false)
  }
  const handleCancel = (): void => { onOpenChange(false); onCancelFocusEditor?.() }
  const handleInputKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.key === 'Enter') { event.preventDefault(); event.stopPropagation(); if (previewToken !== null) handleApply() }
    else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); handleCancel() }
  }

  if (!showTriggerButton && !open) return null

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      {showTriggerButton ? (
        <PopoverTrigger asChild>
          <Button variant="ghost" size="xs" icon="sliders" disabled={disabled} className="helmx-md-slot-trigger" onMouseDown={(e: MouseEvent<HTMLButtonElement>) => e.preventDefault()}>
            {t(MARKDOWN_EDITOR_COPY.insertVariable)}
          </Button>
        </PopoverTrigger>
      ) : (
        <PopoverAnchor asChild><span className="helmx-md-slot-anchor" aria-hidden="true" /></PopoverAnchor>
      )}
      <PopoverPortal container={portalContainer}>
        <PopoverContent
          portalled={false}
          align={showTriggerButton ? 'end' : 'start'}
          collisionPadding={8}
          sideOffset={6}
          className="helmx-md-slot-popover"
          onOpenAutoFocus={(e) => { e.preventDefault(); nameInputRef.current?.focus() }}
        >
          <PopoverHeader title={t(MARKDOWN_EDITOR_COPY.insertVariable)} subtitle={t(MARKDOWN_EDITOR_COPY.insertVariableSubtitle)} divider />
          <div className="helmx-md-slot-builder">
            <SlotField htmlFor={presetFieldId} label={t(MARKDOWN_EDITOR_COPY.presetLabel)}>
              <Select id={presetFieldId} size="sm" value={effectivePresetId} options={presetOptions} aria-label={t(MARKDOWN_EDITOR_COPY.presetLabel)} onChange={(e) => setPresetId(e.target.value as TemplateSlotPresetId)} />
            </SlotField>
            <SlotField htmlFor={nameInputId} label={t(MARKDOWN_EDITOR_COPY.variableNameLabel)}>
              <Input ref={nameInputRef} id={nameInputId} size="sm" mono value={name} placeholder={t(MARKDOWN_EDITOR_COPY.variableNamePlaceholder)} aria-label={t(MARKDOWN_EDITOR_COPY.variableNameLabel)} onChange={(e) => setName(e.target.value)} onKeyDown={handleInputKeyDown} />
            </SlotField>
            {activePreset.kind === 'default' ? (
              <SlotField htmlFor={defaultInputId} label={t(MARKDOWN_EDITOR_COPY.defaultValueLabel)}>
                <Input id={defaultInputId} size="sm" mono value={defaultValue} placeholder={t(MARKDOWN_EDITOR_COPY.defaultValuePlaceholder)} aria-label={t(MARKDOWN_EDITOR_COPY.defaultValueLabel)} onChange={(e) => setDefaultValue(e.target.value)} onKeyDown={handleInputKeyDown} />
              </SlotField>
            ) : null}
            {activePreset.kind === 'enum' ? (
              <SlotField htmlFor={optionsInputId} label={t(MARKDOWN_EDITOR_COPY.enumOptionsLabel)}>
                <Input id={optionsInputId} size="sm" mono value={enumOptionsText} placeholder={t(MARKDOWN_EDITOR_COPY.enumOptionsPlaceholder)} aria-label={t(MARKDOWN_EDITOR_COPY.enumOptionsLabel)} onChange={(e) => setEnumOptionsText(e.target.value)} onKeyDown={handleInputKeyDown} />
              </SlotField>
            ) : null}
            <SlotField label={t(MARKDOWN_EDITOR_COPY.previewLabel)}>
              <div className="helmx-md-slot-preview mono">{previewToken ?? fallbackPreview}</div>
              {name.trim() !== '' && previewToken === null ? <span className="helmx-md-slot-hint">{t(MARKDOWN_EDITOR_COPY.invalidSlotHint)}</span> : null}
            </SlotField>
            <div className="helmx-md-slot-actions">
              <Button variant="ghost" size="xs" onClick={handleCancel}>{t(MARKDOWN_EDITOR_COPY.cancelButton)}</Button>
              <Button variant="primary" size="xs" disabled={previewToken === null} onClick={handleApply}>{t(MARKDOWN_EDITOR_COPY.insertButton)}</Button>
            </div>
          </div>
        </PopoverContent>
      </PopoverPortal>
    </Popover>
  )
}

export function TemplateSlotQuickPick({ presets, nav }: {
  presets: readonly TemplateSlotPresetDescriptor[]
  nav: ReturnType<typeof usePopoverOptions>
}): ReactNode {
  const t = useUiTranslator()
  return (
    <div className="helmx-md-quickpick" role="listbox" tabIndex={-1} aria-label={t(MARKDOWN_EDITOR_COPY.quickPickTitle)} onMouseDown={(e: MouseEvent<HTMLElement>) => e.preventDefault()}>
      <PopoverHeader title={t(MARKDOWN_EDITOR_COPY.quickPickTitle)} divider />
      <div className="helmx-md-quickpick-list">
        {presets.map((preset, index) => {
          const token = buildPresetQuickToken(preset)
          return (
            <PopoverItem key={preset.id} {...nav.option(index)} trailing={<span className="helmx-md-quickpick-token mono">{token}</span>}>
              {t(preset.label)}
            </PopoverItem>
          )
        })}
        <PopoverItem {...nav.option(presets.length)} icon="sliders" meta={t(MARKDOWN_EDITOR_COPY.quickPickCustomMeta)}>
          {t(MARKDOWN_EDITOR_COPY.quickPickCustom)}
        </PopoverItem>
      </div>
    </div>
  )
}
