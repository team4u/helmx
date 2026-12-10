/**
 * Inline fill-in-the-blank template slot composer for starter prompts.
 * Exports only the component and TS types (Fast Refresh compliant).
 */
import { Fragment, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react'
import type * as React from 'react'
import { Button, HelmxIcon, IconButton, Select, useIsomorphicLayoutEffect } from '@helmx/ui'
import { SchemaFieldControl, type SchemaFieldControlCopyOverride, type SchemaFieldSpec } from '@helmx/plugin-client'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { isImeComposing } from '../lib/ime.js'
import { isComposerSubmitEnterEvent } from './keybindings-model.js'
import { useModelPickerControlAdapter } from './model-picker-adapter.js'
import {
  findFirstMissingRequiredSlot,
  isTemplateUntouched,
  parsePromptTemplate,
  type TemplateSessionState,
  type TemplateSlotFormat,
} from './template-slots-model.js'

export interface TemplateSlotSubmitEvent {
  readonly metaKey: boolean
  readonly ctrlKey: boolean
}

export interface TemplateSlotComposerHandle {
  readonly validateAndFocusMissing: () => boolean
  readonly focusFirstSlot: () => void
  readonly getRootElement?: () => HTMLElement | null
}

export interface TemplateSlotComposerProps {
  session: TemplateSessionState
  disabled?: boolean
  browseNodeId?: string
  inline?: boolean
  handleRef?: React.RefObject<TemplateSlotComposerHandle | null>
  onSlotChange: (name: string, value: string) => void
  onSubmit: (event: TemplateSlotSubmitEvent) => void
  onEditAsText: () => void
  onClear: () => void
  onPasteFiles?: (e: React.ClipboardEvent) => void
}

function buildSchemaSlotSpec(format: TemplateSlotFormat, placeholderText: string): SchemaFieldSpec {
  if (format === 'directory' || format === 'file') return { kind: format }
  if (format === 'model') return { kind: 'model', allowReset: true, placeholderLabel: placeholderText }
  return { kind: format, allowUnset: true, unsetLabel: placeholderText }
}

function isInsideSchemaOverlay(target: EventTarget | null, wrapper: HTMLElement | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (wrapper !== null && !wrapper.contains(target)) return true
  if (target.closest('[role="dialog"], [role="listbox"], .helmx-popover-content, .helmx-select-popover') !== null) return true
  return target.getAttribute('aria-expanded') === 'true' || target.getAttribute('data-state') === 'open'
}

const getSlotValue = (values: Readonly<Record<string, string>>, name: string, fallback: string): string =>
  Object.hasOwn(values, name) ? values[name]! : fallback

export function TemplateSlotComposer({
  session,
  disabled = false,
  browseNodeId = 'local',
  inline = false,
  handleRef,
  onSlotChange,
  onSubmit,
  onEditAsText,
  onClear,
  onPasteFiles,
}: TemplateSlotComposerProps): React.JSX.Element {
  const { locale, t } = useWebLocale()
  const pickerAdapter = useModelPickerControlAdapter()
  const schemaFieldCopy = useMemo<SchemaFieldControlCopyOverride>(() => ({ modelPicker: pickerAdapter.copy }), [pickerAdapter.copy])
  const parsed = useMemo(() => parsePromptTemplate(session.template), [session.template])
  const [promotedMultiline, setPromotedMultiline] = useState<ReadonlySet<string>>(() => new Set())
  const [invalidSlotName, setInvalidSlotName] = useState<string | null>(null)
  const [openEnumOccurrence, setOpenEnumOccurrence] = useState<number | null>(null)

  const rootRef = useRef<HTMLDivElement | null>(null)
  const controlNodesRef = useRef<Map<number, HTMLElement>>(new Map())
  const focusedTemplateRef = useRef<string | null>(null)
  const pendingCaretRef = useRef<{ occurrenceIndex: number; caret: number } | null>(null)

  const bindControlNode = (occurrenceIndex: number) => (node: HTMLElement | null): void => {
    if (node !== null) controlNodesRef.current.set(occurrenceIndex, node)
    else controlNodesRef.current.delete(occurrenceIndex)
  }

  const resolveControlElement = useCallback((occurrenceIndex: number): HTMLElement | null => {
    const node = controlNodesRef.current.get(occurrenceIndex) ?? null
    if (node === null || !node.isConnected) return null
    if (node.tagName === 'INPUT' || node.tagName === 'TEXTAREA' || node.tagName === 'BUTTON') return node
    return node.querySelector<HTMLElement>(
      'input:not([disabled]), .helmx-select-trigger:not([disabled]), [role="combobox"]:not([disabled]), button:not([disabled]), textarea:not([disabled])',
    )
  }, [])

  const focusOccurrence = useCallback(
    (occurrenceIndex: number): boolean => {
      const el = resolveControlElement(occurrenceIndex)
      if (el === null) return false
      el.focus({ preventScroll: true })
      return true
    },
    [resolveControlElement],
  )

  const findFirstOccurrenceForName = useCallback(
    (name: string): number => {
      for (const s of parsed.segments) {
        if (s.kind === 'slot' && s.name === name) return s.occurrenceIndex
      }
      return 0
    },
    [parsed.segments],
  )

  const focusFirstSlot = useCallback((): void => {
    if (disabled || parsed.occurrenceCount === 0) return
    const missing = findFirstMissingRequiredSlot(parsed, session.values)
    focusOccurrence(missing !== null ? findFirstOccurrenceForName(missing.name) : 0)
  }, [disabled, findFirstOccurrenceForName, focusOccurrence, parsed, session.values])

  const validateAndFocusMissing = useCallback((): boolean => {
    const missing = findFirstMissingRequiredSlot(parsed, session.values)
    if (missing !== null) {
      setInvalidSlotName(missing.name)
      focusOccurrence(findFirstOccurrenceForName(missing.name))
      return false
    }
    setInvalidSlotName(null)
    return true
  }, [findFirstOccurrenceForName, focusOccurrence, parsed, session.values])

  useImperativeHandle(
    handleRef,
    () => ({
      validateAndFocusMissing,
      focusFirstSlot,
      getRootElement: () => rootRef.current,
    }),
    [validateAndFocusMissing, focusFirstSlot],
  )

  useEffect(() => {
    setPromotedMultiline(new Set())
    setInvalidSlotName(null)
    setOpenEnumOccurrence(null)
  }, [session.template])

  useEffect(() => {
    if (disabled || parsed.occurrenceCount === 0 || focusedTemplateRef.current === session.template) return
    focusedTemplateRef.current = session.template
    focusFirstSlot()
  }, [disabled, focusFirstSlot, parsed.occurrenceCount, session.template])

  useIsomorphicLayoutEffect(() => {
    const pending = pendingCaretRef.current
    if (pending === null) return
    const el = resolveControlElement(pending.occurrenceIndex)
    if (el === null || el.tagName !== 'TEXTAREA') return
    pendingCaretRef.current = null
    const textarea = el as HTMLTextAreaElement
    textarea.focus({ preventScroll: true })
    const pos = Math.max(0, Math.min(pending.caret, textarea.value.length))
    textarea.setSelectionRange(pos, pos)
  })

  const handleSlotValueChange = useCallback(
    (name: string, nextValue: string): void => {
      if (invalidSlotName === name && nextValue.trim() !== '') setInvalidSlotName(null)
      onSlotChange(name, nextValue)
    },
    [invalidSlotName, onSlotChange],
  )

  const promoteSlotWithInsertion = useCallback(
    (el: HTMLInputElement, name: string, occurrenceIndex: number, value: string, inserted: string): void => {
      const start = el.selectionStart ?? value.length
      const end = el.selectionEnd ?? start
      pendingCaretRef.current = { occurrenceIndex, caret: start + inserted.length }
      setPromotedMultiline((prev) => (prev.has(name) ? prev : new Set(prev).add(name)))
      handleSlotValueChange(name, value.slice(0, start) + inserted + value.slice(end))
    },
    [handleSlotValueChange],
  )

  const handleCommonSlotKeyDown = useCallback(
    (e: React.KeyboardEvent, occurrenceIndex: number, skipSubmit = false): boolean => {
      if (isImeComposing(e)) return true
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        if (openEnumOccurrence !== null) setOpenEnumOccurrence(null)
        else if (isTemplateUntouched(parsed, session.values)) onClear()
        else onEditAsText()
        return true
      }
      if (
        e.key === 'Tab' &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        openEnumOccurrence === null &&
        parsed.occurrenceCount > 0
      ) {
        const nextIndex = occurrenceIndex + (e.shiftKey ? -1 : 1)
        if (nextIndex >= 0 && nextIndex < parsed.occurrenceCount) {
          e.preventDefault()
          e.stopPropagation()
          focusOccurrence(nextIndex)
          return true
        }
        return false
      }
      if (!skipSubmit && isComposerSubmitEnterEvent(e)) {
        e.preventDefault()
        e.stopPropagation()
        if (!disabled && validateAndFocusMissing()) onSubmit({ metaKey: e.metaKey, ctrlKey: e.ctrlKey })
        return true
      }
      return false
    },
    [disabled, focusOccurrence, onClear, onEditAsText, onSubmit, openEnumOccurrence, parsed, session.values, validateAndFocusMissing],
  )

  const isBlockSegment = (index: number): boolean => {
    const seg = parsed.segments[index]
    if (seg?.kind !== 'slot') return false
    const spec = parsed.slotByName[seg.name]
    if (spec === undefined || spec.kind === 'enum' || spec.format !== undefined) return false
    const value = getSlotValue(session.values, seg.name, spec.defaultValue)
    return seg.multiline || promotedMultiline.has(seg.name) || value.includes('\n')
  }

  return (
    <div ref={rootRef} className="template-slot-composer" role="group" aria-label={t('composer.template.regionAria')} data-template-slot-composer="true">
      <div className="template-slot-header">
        <span className="template-slot-heading">
          <HelmxIcon name="sliders" size={12} />
          <span>{t('composer.template.badge')}</span>
          {invalidSlotName !== null ? (
            <span className="template-slot-error" role="alert">
              {t('composer.template.requiredMissing', { name: invalidSlotName })}
            </span>
          ) : null}
        </span>
        <span className="template-slot-actions">
          <Button
            variant="ghost"
            size="xs"
            icon="edit-3"
            className="template-slot-edit-btn"
            disabled={disabled}
            title={t('composer.template.editAsTextTitle')}
            onClick={onEditAsText}
          >
            {t('composer.template.editAsText')}
          </Button>
          <IconButton
            variant="ghost"
            size="xs"
            icon={<HelmxIcon name="x" size={12} />}
            className="template-slot-clear-btn"
            disabled={disabled}
            label={t('composer.template.clear')}
            title={t('composer.template.clear')}
            onClick={onClear}
          />
        </span>
      </div>

      <div className="template-slot-body">
        {parsed.segments.map((seg, index) => {
          if (seg.kind === 'text') {
            let display = seg.text
            if (isBlockSegment(index - 1)) display = display.replace(/^\r?\n/, '')
            if (isBlockSegment(index + 1)) display = display.replace(/\r?\n[ \t]*$/, '')
            return display === '' ? null : <span key={`text-${index}`} className="template-slot-text">{display}</span>
          }

          const spec = parsed.slotByName[seg.name]!
          const value = getSlotValue(session.values, seg.name, spec.defaultValue)
          const isInvalid = invalidSlotName === seg.name
          const placeholderText = spec.kind === 'optional' ? `${spec.name} (${t('composer.template.optionalTag')})` : spec.name
          const stateClasses = `${isInvalid ? ' is-invalid' : ''}${spec.kind === 'optional' ? ' is-optional' : ''}`

          if (spec.format !== undefined) {
            return (
              <span
                key={`slot-${seg.occurrenceIndex}`}
                className={`template-slot-schema template-slot-schema-${spec.format}${stateClasses}`}
                data-slot-name={spec.name}
                data-slot-kind={spec.kind}
                data-slot-format={spec.format}
                data-slot-occurrence={seg.occurrenceIndex}
                ref={bindControlNode(seg.occurrenceIndex)}
                onKeyDown={(e) => {
                  if (e.defaultPrevented || isInsideSchemaOverlay(e.target, e.currentTarget)) return
                  const skipSubmit = e.target instanceof HTMLButtonElement && e.target.classList.contains('cwd-picker-trigger')
                  handleCommonSlotKeyDown(e, seg.occurrenceIndex, skipSubmit)
                }}
              >
                <SchemaFieldControl
                  spec={buildSchemaSlotSpec(spec.format, placeholderText)}
                  value={value}
                  onChange={(next) => handleSlotValueChange(spec.name, typeof next === 'string' ? next : String(next))}
                  ariaLabel={spec.name}
                  placeholder={placeholderText}
                  size="sm"
                  invalid={isInvalid}
                  disabled={disabled}
                  inline={inline}
                  browseNodeId={browseNodeId}
                  locale={locale}
                  copy={schemaFieldCopy}
                  onNotice={pickerAdapter.onNotice}
                />
              </span>
            )
          }

          if (spec.kind === 'enum' && spec.options !== undefined) {
            const isOpen = openEnumOccurrence === seg.occurrenceIndex
            return (
              <span
                key={`slot-${seg.occurrenceIndex}`}
                className="template-slot-enum"
                data-slot-name={spec.name}
                data-slot-kind="enum"
                data-slot-occurrence={seg.occurrenceIndex}
                ref={bindControlNode(seg.occurrenceIndex)}
                onKeyDownCapture={(e) => {
                  if (isImeComposing(e)) return
                  if (e.key === 'Escape') {
                    handleCommonSlotKeyDown(e, seg.occurrenceIndex)
                    return
                  }
                  if (!isOpen) handleCommonSlotKeyDown(e, seg.occurrenceIndex)
                }}
              >
                <Select
                  size="sm"
                  className="template-slot-select"
                  aria-label={spec.name}
                  value={value}
                  options={spec.options.map((opt) => ({ value: opt, label: opt }))}
                  disabled={disabled}
                  open={isOpen}
                  onOpenChange={(nextOpen) => setOpenEnumOccurrence(nextOpen ? seg.occurrenceIndex : null)}
                  onChange={(e) => handleSlotValueChange(spec.name, e.target.value)}
                />
              </span>
            )
          }

          const sharedInputProps = {
            ref: bindControlNode(seg.occurrenceIndex),
            value,
            placeholder: placeholderText,
            disabled,
            'aria-label': spec.name,
            'aria-required': spec.required ? true : undefined,
            'aria-invalid': isInvalid ? true : undefined,
            'data-slot-control': 'true',
            'data-slot-name': spec.name,
            'data-slot-occurrence': seg.occurrenceIndex,
            spellCheck: false,
            onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
              handleSlotValueChange(spec.name, e.target.value),
          }

          if (isBlockSegment(index)) {
            return (
              <div
                key={`slot-${seg.occurrenceIndex}`}
                className={`template-slot-multiline${stateClasses}`}
                data-slot-name={spec.name}
                data-slot-kind={spec.kind}
                data-slot-multiline="true"
                data-slot-occurrence={seg.occurrenceIndex}
              >
                <span className="template-slot-multiline-sizer" aria-hidden="true">
                  {value === '' ? placeholderText : value.endsWith('\n') ? `${value}\u200b` : value}
                </span>
                <textarea
                  {...sharedInputProps}
                  className="template-slot-textarea selectable"
                  rows={2}
                  onPaste={(e) => onPasteFiles?.(e)}
                  onKeyDown={(e) => handleCommonSlotKeyDown(e, seg.occurrenceIndex)}
                />
              </div>
            )
          }

          return (
            <Fragment key={`slot-${seg.occurrenceIndex}`}>
              <span
                className={`template-slot-inline${stateClasses}${value === '' ? ' is-empty' : ''}`}
                data-slot-name={spec.name}
                data-slot-kind={spec.kind}
                data-slot-occurrence={seg.occurrenceIndex}
              >
                <span className="template-slot-sizer" aria-hidden="true">{value || placeholderText}</span>
                <input
                  {...sharedInputProps}
                  type="text"
                  className="template-slot-input selectable"
                  onPaste={(e) => {
                    if (e.clipboardData?.files && e.clipboardData.files.length > 0) {
                      onPasteFiles?.(e)
                      if (e.defaultPrevented) return
                    }
                    const pastedText = e.clipboardData?.getData('text/plain') || e.clipboardData?.getData('text') || ''
                    if (pastedText.includes('\n') || pastedText.includes('\r')) {
                      e.preventDefault()
                      promoteSlotWithInsertion(e.currentTarget, spec.name, seg.occurrenceIndex, value, pastedText.replace(/\r\n?/g, '\n'))
                    }
                  }}
                  onKeyDown={(e) => {
                    if (isImeComposing(e)) return
                    if (e.key === 'Enter' && e.shiftKey && !e.altKey) {
                      e.preventDefault()
                      e.stopPropagation()
                      promoteSlotWithInsertion(e.currentTarget, spec.name, seg.occurrenceIndex, value, '\n')
                      return
                    }
                    handleCommonSlotKeyDown(e, seg.occurrenceIndex)
                  }}
                />
              </span>
            </Fragment>
          )
        })}
      </div>
    </div>
  )
}
