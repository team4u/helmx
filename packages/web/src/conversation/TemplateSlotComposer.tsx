/**
 * Inline fill-in-the-blank template slot composer for starter prompts.
 *
 * Activated exclusively by explicit starter/template actions (never by typing
 * or pasting into the plain composer textarea). Every slot change synchronously
 * updates `templateSession` and derives the plain draft text via the caller.
 *
 * Exports only the component and TS types (Fast Refresh compliant).
 */
import {
  Fragment,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from 'react'
import type * as React from 'react'
import { Button, HelmxIcon, IconButton, Select } from '@helmx/ui'
import {
  SchemaFieldControl,
  type SchemaFieldControlCopyOverride,
  type SchemaFieldSpec,
} from '@helmx/plugin-client'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { isImeComposing } from '../lib/ime.js'
import { useIsomorphicLayoutEffect } from './agent-standby/use-isomorphic-layout-effect.js'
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
  /** Validate required slots; focuses and marks the first missing slot and returns false if incomplete. */
  readonly validateAndFocusMissing: () => boolean
  /** Focus the first missing required slot, or the first slot if all defaults are populated. */
  readonly focusFirstSlot: () => void
}

export interface TemplateSlotComposerProps {
  session: TemplateSessionState
  disabled?: boolean
  /** Compute node ID forwarded to `<SchemaFieldControl />` for `@directory` / `@file` slot browsing. */
  browseNodeId?: string
  /** Render schema popovers/modals inline instead of portalled (useful for SSR/tests). */
  inline?: boolean
  handleRef?: React.RefObject<TemplateSlotComposerHandle | null>
  onSlotChange: (name: string, value: string) => void
  onSubmit: (event: TemplateSlotSubmitEvent) => void
  onEditAsText: () => void
  onClear: () => void
  onPasteFiles?: (e: React.ClipboardEvent) => void
}

function buildSchemaSlotSpec(format: TemplateSlotFormat, placeholderText: string): SchemaFieldSpec {
  switch (format) {
    case 'directory':
      return { kind: 'directory' }
    case 'file':
      return { kind: 'file' }
    case 'model':
      return { kind: 'model', allowReset: true, placeholderLabel: placeholderText }
    case 'node':
      return { kind: 'node', allowUnset: true, unsetLabel: placeholderText }
    case 'profile':
      return { kind: 'profile', allowUnset: true, unsetLabel: placeholderText }
  }
}

function isInsideSchemaOverlay(target: EventTarget | null, wrapper: HTMLElement | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (wrapper !== null && !wrapper.contains(target)) return true
  if (
    target.closest('[role="dialog"], [role="listbox"], .helmx-popover-content, .helmx-select-popover') !== null
  ) {
    return true
  }
  if (target.getAttribute('aria-expanded') === 'true' || target.getAttribute('data-state') === 'open') {
    return true
  }
  return false
}

function getSlotValue(
  values: Readonly<Record<string, string>>,
  name: string,
  fallback: string,
): string {
  return Object.hasOwn(values, name) ? values[name]! : fallback
}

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
  const schemaFieldCopy = useMemo<SchemaFieldControlCopyOverride>(
    () => ({ modelPicker: pickerAdapter.copy }),
    [pickerAdapter.copy],
  )
  const parsed = useMemo(() => parsePromptTemplate(session.template), [session.template])
  const [promotedMultiline, setPromotedMultiline] = useState<ReadonlySet<string>>(() => new Set())
  const [invalidSlotName, setInvalidSlotName] = useState<string | null>(null)
  const [openEnumOccurrence, setOpenEnumOccurrence] = useState<number | null>(null)

  const controlNodesRef = useRef<Map<number, HTMLElement>>(new Map())
  const focusedTemplateRef = useRef<string | null>(null)
  const pendingCaretRef = useRef<{ occurrenceIndex: number; caret: number } | null>(null)

  const resolveControlElement = useCallback((occurrenceIndex: number): HTMLElement | null => {
    const node = controlNodesRef.current.get(occurrenceIndex) ?? null
    if (node === null || !node.isConnected) return null
    if (node.tagName === 'INPUT' || node.tagName === 'TEXTAREA' || node.tagName === 'BUTTON') {
      return node
    }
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
      for (const seg of parsed.segments) {
        if (seg.kind === 'slot' && seg.name === name) return seg.occurrenceIndex
      }
      return 0
    },
    [parsed.segments],
  )

  const focusFirstSlot = useCallback((): void => {
    if (disabled || parsed.occurrenceCount === 0) return
    const missing = findFirstMissingRequiredSlot(parsed, session.values)
    const targetOccurrence = missing !== null ? findFirstOccurrenceForName(missing.name) : 0
    focusOccurrence(targetOccurrence)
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
    }),
    [validateAndFocusMissing, focusFirstSlot],
  )

  // Reset per-template transient UI state and auto-focus the initial slot on template activation.
  useEffect(() => {
    setPromotedMultiline(new Set())
    setInvalidSlotName(null)
    setOpenEnumOccurrence(null)
  }, [session.template])

  useEffect(() => {
    if (disabled || parsed.occurrenceCount === 0) return
    if (focusedTemplateRef.current === session.template) return
    focusedTemplateRef.current = session.template
    focusFirstSlot()
  }, [disabled, focusFirstSlot, parsed.occurrenceCount, session.template])

  // Restore focus & caret immediately after an inline <input> upgrades into a multiline <textarea>.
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
      if (invalidSlotName === name && nextValue.trim() !== '') {
        setInvalidSlotName(null)
      }
      onSlotChange(name, nextValue)
    },
    [invalidSlotName, onSlotChange],
  )

  const promoteSlotToMultiline = useCallback((name: string, occurrenceIndex: number, caret: number): void => {
    pendingCaretRef.current = { occurrenceIndex, caret }
    setPromotedMultiline((prev) => {
      if (prev.has(name)) return prev
      const next = new Set(prev)
      next.add(name)
      return next
    })
  }, [])

  const handleSubmitAttempt = useCallback(
    (event: TemplateSlotSubmitEvent): void => {
      if (disabled) return
      if (!validateAndFocusMissing()) return
      onSubmit(event)
    },
    [disabled, onSubmit, validateAndFocusMissing],
  )

  const handleEscape = useCallback(
    (e: React.KeyboardEvent): void => {
      if (isImeComposing(e)) return
      e.preventDefault()
      e.stopPropagation()
      if (openEnumOccurrence !== null) {
        setOpenEnumOccurrence(null)
        return
      }
      if (isTemplateUntouched(parsed, session.values)) {
        onClear()
      } else {
        onEditAsText()
      }
    },
    [onClear, onEditAsText, openEnumOccurrence, parsed, session.values],
  )

  const handleTabCycle = useCallback(
    (e: React.KeyboardEvent, occurrenceIndex: number): boolean => {
      if (
        e.key !== 'Tab' ||
        e.ctrlKey ||
        e.metaKey ||
        e.altKey ||
        isImeComposing(e) ||
        openEnumOccurrence !== null ||
        parsed.occurrenceCount === 0
      ) {
        return false
      }
      e.preventDefault()
      e.stopPropagation()
      const delta = e.shiftKey ? -1 : 1
      const nextIdx = (occurrenceIndex + delta + parsed.occurrenceCount) % parsed.occurrenceCount
      focusOccurrence(nextIdx)
      return true
    },
    [focusOccurrence, openEnumOccurrence, parsed.occurrenceCount],
  )

  const isBlockSegment = (index: number): boolean => {
    const seg = parsed.segments[index]
    if (seg === undefined || seg.kind !== 'slot') return false
    const spec = parsed.slotByName[seg.name]
    if (spec === undefined || spec.kind === 'enum' || spec.format !== undefined) return false
    const value = getSlotValue(session.values, seg.name, spec.defaultValue)
    return seg.multiline || promotedMultiline.has(seg.name) || value.includes('\n')
  }

  return (
    <div
      className="template-slot-composer"
      role="group"
      aria-label={t('composer.template.regionAria')}
      data-template-slot-composer="true"
    >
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
            if (isBlockSegment(index - 1)) {
              display = display.replace(/^\r?\n/, '')
            }
            if (isBlockSegment(index + 1)) {
              display = display.replace(/\r?\n[ \t]*$/, '')
            }
            if (display === '') return null
            return (
              <span key={`text-${index}`} className="template-slot-text">
                {display}
              </span>
            )
          }

          const spec = parsed.slotByName[seg.name]!
          const value = getSlotValue(session.values, seg.name, spec.defaultValue)
          const isInvalid = invalidSlotName === seg.name
          const placeholderText =
            spec.kind === 'optional'
              ? `${spec.name} (${t('composer.template.optionalTag')})`
              : spec.name

          if (spec.format !== undefined) {
            const schemaSpec = buildSchemaSlotSpec(spec.format, placeholderText)
            return (
              <span
                key={`slot-${seg.occurrenceIndex}`}
                className={`template-slot-schema template-slot-schema-${spec.format}${isInvalid ? ' is-invalid' : ''}${spec.kind === 'optional' ? ' is-optional' : ''}`}
                data-slot-name={spec.name}
                data-slot-kind={spec.kind}
                data-slot-format={spec.format}
                data-slot-occurrence={seg.occurrenceIndex}
                ref={(node) => {
                  if (node !== null) controlNodesRef.current.set(seg.occurrenceIndex, node)
                  else controlNodesRef.current.delete(seg.occurrenceIndex)
                }}
                onKeyDown={(e) => {
                  if (e.defaultPrevented || isImeComposing(e)) return
                  if (isInsideSchemaOverlay(e.target, e.currentTarget)) return
                  if (e.key === 'Escape') {
                    handleEscape(e)
                    return
                  }
                  if (handleTabCycle(e, seg.occurrenceIndex)) return
                  if (
                    isComposerSubmitEnterEvent(e) &&
                    !(e.target instanceof HTMLButtonElement && e.target.classList.contains('cwd-picker-trigger'))
                  ) {
                    e.preventDefault()
                    e.stopPropagation()
                    handleSubmitAttempt({ metaKey: e.metaKey, ctrlKey: e.ctrlKey })
                  }
                }}
              >
                <SchemaFieldControl
                  spec={schemaSpec}
                  value={value}
                  onChange={(next) =>
                    handleSlotValueChange(spec.name, typeof next === 'string' ? next : String(next))
                  }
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
            const selectOptions = spec.options.map((opt) => ({ value: opt, label: opt }))
            return (
              <span
                key={`slot-${seg.occurrenceIndex}`}
                className="template-slot-enum"
                data-slot-name={spec.name}
                data-slot-kind="enum"
                data-slot-occurrence={seg.occurrenceIndex}
                ref={(node) => {
                  if (node !== null) controlNodesRef.current.set(seg.occurrenceIndex, node)
                  else controlNodesRef.current.delete(seg.occurrenceIndex)
                }}
                onKeyDownCapture={(e) => {
                  if (isImeComposing(e)) return
                  if (e.key === 'Escape') {
                    handleEscape(e)
                    return
                  }
                  if (isOpen) return
                  if (handleTabCycle(e, seg.occurrenceIndex)) return
                  if (isComposerSubmitEnterEvent(e)) {
                    e.preventDefault()
                    e.stopPropagation()
                    handleSubmitAttempt({ metaKey: e.metaKey, ctrlKey: e.ctrlKey })
                  }
                }}
              >
                <Select
                  size="sm"
                  className="template-slot-select"
                  aria-label={spec.name}
                  value={value}
                  options={selectOptions}
                  disabled={disabled}
                  open={isOpen}
                  onOpenChange={(nextOpen) => {
                    setOpenEnumOccurrence(nextOpen ? seg.occurrenceIndex : null)
                  }}
                  onChange={(e) => handleSlotValueChange(spec.name, e.target.value)}
                />
              </span>
            )
          }

          const multiline = isBlockSegment(index)
          if (multiline) {
            const sizerContent = value === '' ? placeholderText : value.endsWith('\n') ? `${value}\u200b` : value
            return (
              <div
                key={`slot-${seg.occurrenceIndex}`}
                className={`template-slot-multiline${isInvalid ? ' is-invalid' : ''}${spec.kind === 'optional' ? ' is-optional' : ''}`}
                data-slot-name={spec.name}
                data-slot-kind={spec.kind}
                data-slot-multiline="true"
                data-slot-occurrence={seg.occurrenceIndex}
              >
                <span className="template-slot-multiline-sizer" aria-hidden="true">
                  {sizerContent}
                </span>
                <textarea
                  ref={(node) => {
                    if (node !== null) controlNodesRef.current.set(seg.occurrenceIndex, node)
                    else controlNodesRef.current.delete(seg.occurrenceIndex)
                  }}
                  className="template-slot-textarea selectable"
                  rows={2}
                  value={value}
                  placeholder={placeholderText}
                  disabled={disabled}
                  aria-label={spec.name}
                  aria-required={spec.required ? true : undefined}
                  aria-invalid={isInvalid ? true : undefined}
                  data-slot-control="true"
                  data-slot-name={spec.name}
                  data-slot-occurrence={seg.occurrenceIndex}
                  spellCheck={false}
                  onChange={(e) => handleSlotValueChange(spec.name, e.target.value)}
                  onPaste={(e) => {
                    onPasteFiles?.(e)
                  }}
                  onKeyDown={(e) => {
                    if (isImeComposing(e)) return
                    if (e.key === 'Escape') {
                      handleEscape(e)
                      return
                    }
                    if (handleTabCycle(e, seg.occurrenceIndex)) return
                    if (isComposerSubmitEnterEvent(e)) {
                      e.preventDefault()
                      e.stopPropagation()
                      handleSubmitAttempt({ metaKey: e.metaKey, ctrlKey: e.ctrlKey })
                    }
                  }}
                />
              </div>
            )
          }

          return (
            <Fragment key={`slot-${seg.occurrenceIndex}`}>
              <span
                className={`template-slot-inline${isInvalid ? ' is-invalid' : ''}${value === '' ? ' is-empty' : ''}${spec.kind === 'optional' ? ' is-optional' : ''}`}
                data-slot-name={spec.name}
                data-slot-kind={spec.kind}
                data-slot-occurrence={seg.occurrenceIndex}
              >
                <span className="template-slot-sizer" aria-hidden="true">
                  {value || placeholderText}
                </span>
                <input
                  ref={(node) => {
                    if (node !== null) controlNodesRef.current.set(seg.occurrenceIndex, node)
                    else controlNodesRef.current.delete(seg.occurrenceIndex)
                  }}
                  type="text"
                  className="template-slot-input selectable"
                  value={value}
                  placeholder={placeholderText}
                  disabled={disabled}
                  aria-label={spec.name}
                  aria-required={spec.required ? true : undefined}
                  aria-invalid={isInvalid ? true : undefined}
                  data-slot-control="true"
                  data-slot-name={spec.name}
                  data-slot-occurrence={seg.occurrenceIndex}
                  spellCheck={false}
                  onChange={(e) => handleSlotValueChange(spec.name, e.target.value)}
                  onPaste={(e) => {
                    if (e.clipboardData?.files !== undefined && e.clipboardData.files.length > 0) {
                      onPasteFiles?.(e)
                      if (e.defaultPrevented) return
                    }
                    const pastedText =
                      e.clipboardData?.getData('text/plain') || e.clipboardData?.getData('text') || ''
                    if (pastedText.includes('\n') || pastedText.includes('\r')) {
                      e.preventDefault()
                      const normalized = pastedText.replace(/\r\n?/g, '\n')
                      const el = e.currentTarget
                      const start = el.selectionStart ?? value.length
                      const end = el.selectionEnd ?? start
                      const nextValue = value.slice(0, start) + normalized + value.slice(end)
                      promoteSlotToMultiline(spec.name, seg.occurrenceIndex, start + normalized.length)
                      handleSlotValueChange(spec.name, nextValue)
                    }
                  }}
                  onKeyDown={(e) => {
                    if (isImeComposing(e)) return
                    if (e.key === 'Escape') {
                      handleEscape(e)
                      return
                    }
                    if (handleTabCycle(e, seg.occurrenceIndex)) return
                    if (e.key === 'Enter' && e.shiftKey && !e.altKey) {
                      e.preventDefault()
                      e.stopPropagation()
                      const el = e.currentTarget
                      const start = el.selectionStart ?? value.length
                      const end = el.selectionEnd ?? start
                      const nextValue = `${value.slice(0, start)}\n${value.slice(end)}`
                      promoteSlotToMultiline(spec.name, seg.occurrenceIndex, start + 1)
                      handleSlotValueChange(spec.name, nextValue)
                      return
                    }
                    if (isComposerSubmitEnterEvent(e)) {
                      e.preventDefault()
                      e.stopPropagation()
                      handleSubmitAttempt({ metaKey: e.metaKey, ctrlKey: e.ctrlKey })
                    }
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
