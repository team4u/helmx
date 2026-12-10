import React, { useEffect, useId, useMemo, useRef, useState } from 'react'
import * as RadixSelect from '@radix-ui/react-select'
import { HelmxIcon } from '../icons.js'
import { useUiTranslator } from '../ui-locale-context.js'
import { uiCopy } from '../ui-copy.js'
import { FieldContext, mergeAriaDescribedBy, useFieldContext } from './field-context.js'
import { Popover, PopoverContent, PopoverTrigger } from './Popover.js'
import { SearchBox } from './SearchBox.js'
import {
  isImeComposingEvent,
  useOverlayChildStyle,
  type MultiSelectChangeEvent,
  type SelectChangeEvent,
  type SelectOption,
} from './primitive-helpers.js'
import { useUiScopeId } from '../ui-scope-context.js'
import { joinClass } from '../join-class.js'

export type { MultiSelectChangeEvent, SelectChangeEvent, SelectOption }

export interface BaseSelectProps<T extends string = string> {
  options: ReadonlyArray<SelectOption<T>>
  disabled?: boolean
  prefixIcon?: string
  placeholder?: string
  className?: string
  style?: React.CSSProperties
  size?: 'sm' | 'md'
  invalid?: boolean
  required?: boolean
  'aria-label'?: string
  'aria-describedby'?: string
  id?: string
  name?: string
  direction?: 'down' | 'up' | 'auto'
  open?: boolean
  onOpenChange?: (open: boolean) => void
  inline?: boolean
  /** Extra class name for the dropdown overlay (e.g. helmx-select-popover-wide widens long model-ID panels). */
  popoverClassName?: string
}

export interface SingleSelectProps<T extends string = string> extends BaseSelectProps<T> {
  multiple?: false
  value: T
  onChange: (event: SelectChangeEvent<T>) => void
}

export interface MultiSelectProps<T extends string = string> extends BaseSelectProps<T> {
  multiple: true
  value: readonly T[] | T[]
  onChange?: (event: MultiSelectChangeEvent<T>) => void
  onValuesChange?: (values: T[]) => void
  showActions?: boolean
  searchable?: boolean
  renderTriggerLabel?: (
    selectedValues: T[],
    options: ReadonlyArray<SelectOption<T>>,
  ) => React.ReactNode
}

export type SelectProps<T extends string = string> = SingleSelectProps<T> | MultiSelectProps<T>

/**
 * SSR-tolerant Portal: on server rendering (typeof window === 'undefined') or in
 * explicit inline mode, children are rendered inline directly — this avoids
 * createPortal depending on document.body, which would degrade test rendering
 * or return empty content.
 */
export function SelectPortal({
  inline = false,
  children,
  container,
}: RadixSelect.SelectPortalProps & { inline?: boolean }) {
  if (inline || typeof window === 'undefined') {
    return <>{children}</>
  }
  return (
    <RadixSelect.Portal container={container ?? (typeof document !== 'undefined' ? document.body : undefined)}>
      {children}
    </RadixSelect.Portal>
  )
}

/**
 * Generic single-select dropdown implementation (keeps the original Radix UI Select contract).
 * The default placeholder follows the shared UI locale; an explicit prop wins.
 */
function SingleSelectInner<T extends string = string>({
  value,
  options,
  onChange,
  disabled = false,
  prefixIcon,
  placeholder,
  className = '',
  style,
  size,
  invalid,
  required,
  'aria-label': ariaLabel,
  'aria-describedby': ariaDescribedBy,
  id,
  name,
  direction = 'auto',
  open: openProp,
  onOpenChange,
  inline = false,
  popoverClassName,
}: SingleSelectProps<T>) {
  const t = useUiTranslator()
  const resolvedPlaceholder = placeholder ?? t(uiCopy.select)
  const generatedId = useId()
  const field = useFieldContext()
  const selectId = id ?? field?.controlId ?? generatedId
  const resolvedInvalid = invalid ?? field?.invalid ?? false
  const resolvedRequired = required ?? (field?.required === true ? true : undefined)
  const resolvedDescribedBy = mergeAriaDescribedBy(ariaDescribedBy, field?.describedBy)
  const [internalOpen, setInternalOpen] = useState(false)
  const [mounted, setMounted] = useState(false)

  useEffect(() => {
    setMounted(true)
  }, [])

  const isControlled = openProp !== undefined
  const isOpen = isControlled ? openProp : internalOpen

  const handleOpenChange = (nextOpen: boolean) => {
    if (!isControlled) {
      setInternalOpen(nextOpen)
    }
    onOpenChange?.(nextOpen)
  }

  const selectedOption = options.find((opt) => opt.value === value)
  const popperSide = direction === 'up' ? 'top' : direction === 'down' ? 'bottom' : undefined
  const layeredPopoverStyle = useOverlayChildStyle()
  const pluginScopeId = useUiScopeId()

  const displayedLabel = (
    <span className={`helmx-select-label${selectedOption ? '' : ' helmx-select-placeholder'}`}>
      {selectedOption ? selectedOption.label : resolvedPlaceholder}
    </span>
  )

  return (
    <div
      className={joinClass('helmx-select', size ? `helmx-select-${size}` : undefined, className)}
      style={style}
    >
      <RadixSelect.Root
        value={value}
        onValueChange={(val: string) => {
          if (val !== value) {
            onChange({ target: { value: val as T, name } })
          }
        }}
        disabled={disabled}
        required={resolvedRequired}
        name={name}
        open={isOpen}
        onOpenChange={handleOpenChange}
      >
        <RadixSelect.Trigger
          id={selectId}
          className="helmx-select-trigger"
          disabled={disabled}
          aria-label={ariaLabel}
          aria-invalid={resolvedInvalid ? true : undefined}
          aria-required={resolvedRequired}
          aria-describedby={resolvedDescribedBy}
          aria-haspopup="listbox"
          title={selectedOption && typeof selectedOption.label === 'string' ? selectedOption.label : undefined}
        >
          {prefixIcon ? <HelmxIcon name={prefixIcon} size={12} className="helmx-select-prefix" /> : null}
          <RadixSelect.Value placeholder={displayedLabel}>
            {displayedLabel}
          </RadixSelect.Value>
          <RadixSelect.Icon asChild>
            <HelmxIcon
              name="chevron-down"
              size={12}
              className={`helmx-select-chevron${isOpen ? ' helmx-select-chevron-open' : ''}`}
            />
          </RadixSelect.Icon>
        </RadixSelect.Trigger>

        {isOpen || mounted ? (
          <SelectPortal inline={inline}>
            <RadixSelect.Content
              position="popper"
              side={popperSide}
              sideOffset={4}
              avoidCollisions
              data-plugin-id={pluginScopeId}
              className={`helmx-select-popover${popoverClassName ? ` ${popoverClassName}` : ''}`}
              style={layeredPopoverStyle}
            >
              <RadixSelect.Viewport className="helmx-select-viewport">
                {options.map((opt) => {
                  const isSelected = opt.value === value
                  return (
                    <RadixSelect.Item
                      key={opt.value}
                      value={opt.value}
                      disabled={opt.disabled}
                      textValue={typeof opt.label === 'string' ? opt.label : String(opt.value)}
                      className={`helmx-select-option${isSelected ? ' selected' : ''}`}
                    >
                      {opt.icon ? <HelmxIcon name={opt.icon} size={12} className="helmx-select-option-icon" /> : null}
                      <RadixSelect.ItemText asChild>
                        <span className="helmx-select-option-label" title={typeof opt.label === 'string' ? opt.label : undefined}>
                          {opt.label}
                        </span>
                      </RadixSelect.ItemText>
                      {opt.meta ? <span className="helmx-select-option-meta">{opt.meta}</span> : null}
                      <RadixSelect.ItemIndicator asChild>
                        <HelmxIcon name="check" size={12} className="helmx-select-check" />
                      </RadixSelect.ItemIndicator>
                    </RadixSelect.Item>
                  )
                })}
              </RadixSelect.Viewport>
            </RadixSelect.Content>
          </SelectPortal>
        ) : null}
      </RadixSelect.Root>
    </div>
  )
}

/**
 * Generic multi-select dropdown implementation (built on the Radix UI Popover + Checkbox primitives).
 * Defaults for placeholders, actions and summaries follow the shared UI locale.
 */
function MultiSelectInner<T extends string = string>({
  value,
  options,
  onChange,
  onValuesChange,
  disabled = false,
  prefixIcon,
  placeholder,
  className = '',
  style,
  size,
  invalid,
  required,
  'aria-label': ariaLabel,
  'aria-describedby': ariaDescribedBy,
  id,
  name,
  direction = 'auto',
  open: openProp,
  onOpenChange,
  inline = false,
  showActions = true,
  searchable = true,
  renderTriggerLabel,
  popoverClassName,
}: MultiSelectProps<T>) {
  const t = useUiTranslator()
  const resolvedPlaceholder = placeholder ?? t(uiCopy.select)
  const generatedId = useId()
  const field = useFieldContext()
  const selectId = id ?? field?.controlId ?? generatedId
  const resolvedInvalid = invalid ?? field?.invalid ?? false
  const resolvedRequired = required ?? (field?.required === true ? true : undefined)
  const resolvedDescribedBy = mergeAriaDescribedBy(ariaDescribedBy, field?.describedBy)
  const listboxId = `${selectId}-listbox`
  const [internalOpen, setInternalOpen] = useState(false)
  const [searchTerm, setSearchTerm] = useState('')
  const [activeIndex, setActiveIndex] = useState(-1)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const optionRefs = useRef<Map<number, HTMLDivElement>>(new Map())
  const keyboardNavScrollRef = useRef(false)

  const isControlled = openProp !== undefined
  const isOpen = isControlled ? openProp : internalOpen

  useEffect(() => {
    if (!isOpen) {
      keyboardNavScrollRef.current = false
      setSearchTerm('')
      setActiveIndex(-1)
    }
  }, [isOpen])

  useEffect(() => {
    if (!isOpen || !keyboardNavScrollRef.current) return
    keyboardNavScrollRef.current = false
    if (activeIndex < 0) return
    optionRefs.current.get(activeIndex)?.scrollIntoView?.({ block: 'nearest' })
  }, [isOpen, activeIndex])

  const handleOpenChange = (nextOpen: boolean) => {
    if (!isControlled) {
      setInternalOpen(nextOpen)
    }
    if (!nextOpen) {
      setSearchTerm('')
      setActiveIndex(-1)
    }
    onOpenChange?.(nextOpen)
  }

  const selectedValues = useMemo(() => Array.from(value ?? []), [value])
  const selectedSet = useMemo(() => new Set<T>(selectedValues), [selectedValues])

  const popperSide = direction === 'up' ? 'top' : direction === 'down' ? 'bottom' : undefined
  const layeredPopoverStyle = useOverlayChildStyle()

  // Commit a value change
  const commitChange = (nextValues: T[]) => {
    onChange?.({ target: { value: nextValues, name } })
    onValuesChange?.(nextValues)
  }

  // Toggle a single option
  const toggleValue = (val: T) => {
    if (disabled) return
    const next = selectedSet.has(val)
      ? selectedValues.filter((v) => v !== val)
      : [...selectedValues, val]
    commitChange(next)
  }

  // Select all
  const handleSelectAll = (e: React.MouseEvent) => {
    e.preventDefault()
    e.stopPropagation()
    const selectable = options.filter((opt) => !opt.disabled).map((opt) => opt.value)
    commitChange(selectable)
  }

  // Clear all
  const handleClearAll = (e: React.MouseEvent) => {
    e.preventDefault()
    e.stopPropagation()
    commitChange([])
  }

  // Option filtering
  const filteredOptions = useMemo(() => {
    if (!searchTerm.trim()) return options
    const term = searchTerm.toLowerCase().trim()
    return options.filter((opt) => {
      const labelStr = typeof opt.label === 'string' ? opt.label : String(opt.value)
      return (
        labelStr.toLowerCase().includes(term) ||
        String(opt.value).toLowerCase().includes(term) ||
        (typeof opt.description === 'string' && opt.description.toLowerCase().includes(term))
      )
    })
  }, [options, searchTerm])

  // Trigger display text
  const triggerLabel = useMemo(() => {
    if (renderTriggerLabel) {
      return renderTriggerLabel(selectedValues, options)
    }
    if (selectedValues.length === 0) {
      return (
        <span className="helmx-select-label helmx-select-placeholder">{resolvedPlaceholder}</span>
      )
    }
    if (selectedValues.length === 1) {
      const match = options.find((opt) => opt.value === selectedValues[0])
      return <span className="helmx-select-label">{match ? match.label : selectedValues[0]}</span>
    }
    const allCount = options.filter((opt) => !opt.disabled).length
    if (selectedValues.length === allCount && allCount > 0) {
      return <span className="helmx-select-label">{t({ en: `All selected (${selectedValues.length})`, 'zh-CN': `已全选 (${selectedValues.length})` })}</span>
    }
    return (
      <span className="helmx-select-label">{t({ en: `${selectedValues.length} selected`, 'zh-CN': `已选择 ${selectedValues.length} 项` })}</span>
    )
  }, [renderTriggerLabel, selectedValues, options, resolvedPlaceholder, t])

  const findNextEnabledIndex = (start: number, step: 1 | -1): number => {
    const len = filteredOptions.length
    if (len === 0) return -1
    for (let offset = 1; offset <= len; offset++) {
      const idx = (start + step * offset + len) % len
      if (!filteredOptions[idx]?.disabled) return idx
    }
    return -1
  }

  const findEdgeEnabledIndex = (fromEnd: boolean): number => {
    if (fromEnd) {
      for (let i = filteredOptions.length - 1; i >= 0; i--) {
        if (!filteredOptions[i]?.disabled) return i
      }
      return -1
    }
    return filteredOptions.findIndex((opt) => !opt.disabled)
  }

  const handlePopoverKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.defaultPrevented || isImeComposingEvent(e)) return
    if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return
    const target = e.target as HTMLElement | null
    const inInput = target?.tagName === 'INPUT'
    const inButton = target?.tagName === 'BUTTON'
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      keyboardNavScrollRef.current = true
      setActiveIndex((prev) =>
        prev < 0 || prev >= filteredOptions.length
          ? findEdgeEnabledIndex(false)
          : findNextEnabledIndex(prev, 1),
      )
      return
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault()
      keyboardNavScrollRef.current = true
      setActiveIndex((prev) =>
        prev < 0 || prev >= filteredOptions.length
          ? findEdgeEnabledIndex(true)
          : findNextEnabledIndex(prev, -1),
      )
      return
    }
    if (!inInput && e.key === 'Home') {
      e.preventDefault()
      keyboardNavScrollRef.current = true
      setActiveIndex(findEdgeEnabledIndex(false))
      return
    }
    if (!inInput && e.key === 'End') {
      e.preventDefault()
      keyboardNavScrollRef.current = true
      setActiveIndex(findEdgeEnabledIndex(true))
      return
    }
    if (
      (e.key === 'Enter' && !inButton) ||
      (e.key === ' ' && !inInput && !inButton)
    ) {
      const activeOpt = activeIndex >= 0 ? filteredOptions[activeIndex] : undefined
      if (activeOpt && !activeOpt.disabled) {
        e.preventDefault()
        toggleValue(activeOpt.value)
      }
    }
  }

  const activeOption =
    activeIndex >= 0 && activeIndex < filteredOptions.length ? filteredOptions[activeIndex] : undefined
  const activeOptionId = activeOption && !activeOption.disabled ? `${listboxId}-opt-${activeIndex}` : undefined

  const contentNode = (
    <div
      className="helmx-select-viewport"
      style={{ maxHeight: 280, overflowY: 'auto' }}
      onKeyDown={handlePopoverKeyDown}
    >
      {/* Search box */}
      {searchable && options.length > 4 && (
        <div className="helmx-select-search" onClick={(e) => e.stopPropagation()}>
          <SearchBox
            size="sm"
            surface="subtle"
            clearOnEscape={searchTerm !== ''}
            inputRef={searchInputRef}
            inputRole="combobox"
            ariaExpanded={isOpen}
            ariaControls={listboxId}
            ariaAutocomplete="list"
            ariaActiveDescendant={activeOptionId}
            value={searchTerm}
            onChange={(nextValue) => {
              setSearchTerm(nextValue)
              setActiveIndex(-1)
            }}
            placeholder={t(uiCopy.searchPlaceholder)}
            ariaLabel={t(uiCopy.searchOptions)}
          />
        </div>
      )}

      {/* Quick select-all / clear action bar */}
      {showActions && (
        <div className="helmx-select-actions" onClick={(e) => e.stopPropagation()}>
          <button
            type="button"
            className="btn btn-ghost btn-xs helmx-select-action-btn"
            onClick={handleSelectAll}
            disabled={disabled}
          >
            {t(uiCopy.selectAll)}
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-xs helmx-select-action-btn"
            onClick={handleClearAll}
            disabled={disabled || selectedValues.length === 0}
          >
            {t(uiCopy.clear)}
          </button>
        </div>
      )}

      {/* Option list */}
      <div
        id={listboxId}
        role="listbox"
        aria-multiselectable="true"
        aria-label={ariaLabel}
        aria-activedescendant={activeOptionId}
        tabIndex={0}
      >
        {filteredOptions.length === 0 ? (
          <div className="helmx-select-empty">
            {t(uiCopy.noMatchingOptions)}
          </div>
        ) : (
          filteredOptions.map((opt, idx) => {
            const isSelected = selectedSet.has(opt.value)
            const isHighlighted = idx === activeIndex && !opt.disabled
            const optionId = `${listboxId}-opt-${idx}`
            return (
              <div
                key={opt.value}
                ref={(node) => {
                  if (node) optionRefs.current.set(idx, node)
                  else optionRefs.current.delete(idx)
                }}
                id={optionId}
                role="option"
                tabIndex={-1}
                aria-selected={isSelected}
                aria-disabled={opt.disabled}
                data-highlighted={isHighlighted ? '' : undefined}
                className={`helmx-select-option helmx-select-multi-option${isSelected ? ' selected' : ''}${opt.disabled ? ' is-disabled' : ''}`}
                onMouseEnter={() => {
                  if (!opt.disabled) {
                    keyboardNavScrollRef.current = false
                    setActiveIndex(idx)
                  }
                }}
                onClick={(e) => {
                  e.preventDefault()
                  if (!opt.disabled) {
                    keyboardNavScrollRef.current = false
                    setActiveIndex(idx)
                    toggleValue(opt.value)
                  }
                }}
              >
                <span
                  aria-hidden="true"
                  className={joinClass(
                    'helmx-checkbox',
                    'helmx-select-multi-check',
                    isSelected ? 'is-checked' : undefined,
                    opt.disabled ? 'is-disabled' : undefined,
                  )}
                >
                  {isSelected ? <HelmxIcon name="check" size={10} className="helmx-checkbox-icon" /> : null}
                </span>
                {opt.icon ? <HelmxIcon name={opt.icon} size={12} className="helmx-select-option-icon" /> : null}
                <span className="helmx-select-option-label" title={typeof opt.label === 'string' ? opt.label : undefined}>{opt.label}</span>
                {opt.meta ? <span className="helmx-select-option-meta">{opt.meta}</span> : null}
              </div>
            )
          })
        )}
      </div>
    </div>
  )

  return (
    <div
      className={joinClass('helmx-select', 'helmx-select-multi', size ? `helmx-select-${size}` : undefined, className)}
      style={style}
    >
      <Popover open={isOpen} onOpenChange={handleOpenChange}>
        <PopoverTrigger asChild>
          <button
            type="button"
            role="combobox"
            id={selectId}
            className="helmx-select-trigger"
            disabled={disabled}
            aria-label={ariaLabel}
            aria-invalid={resolvedInvalid ? true : undefined}
            aria-required={resolvedRequired}
            aria-describedby={resolvedDescribedBy}
            aria-haspopup="listbox"
            aria-expanded={isOpen}
            aria-controls={listboxId}
          >
            {prefixIcon ? <HelmxIcon name={prefixIcon} size={12} className="helmx-select-prefix" /> : null}
            {triggerLabel}
            <HelmxIcon
              name="chevron-down"
              size={12}
              className={`helmx-select-chevron${isOpen ? ' helmx-select-chevron-open' : ''}`}
            />
          </button>
        </PopoverTrigger>

        {inline ? (
          <div
            className={`helmx-select-popover${popoverClassName ? ` ${popoverClassName}` : ''}`}
            style={{ position: 'relative', marginTop: 4, ...layeredPopoverStyle }}
          >
            <FieldContext.Provider value={null}>{contentNode}</FieldContext.Provider>
          </div>
        ) : (
          <PopoverContent
            side={popperSide}
            sideOffset={4}
            avoidCollisions
            className={`helmx-select-popover${popoverClassName ? ` ${popoverClassName}` : ''}`}
            onEscapeKeyDown={(event) => {
              if (isImeComposingEvent(event)) {
                event.preventDefault()
                return
              }
              if (searchTerm !== '') {
                event.preventDefault()
                setSearchTerm('')
                setActiveIndex(-1)
                searchInputRef.current?.focus({ preventScroll: true })
              }
            }}
          >
            <FieldContext.Provider value={null}>{contentNode}</FieldContext.Provider>
          </PopoverContent>
        )}
      </Popover>
    </div>
  )
}

/**
 * Generic dropdown selector (single and multiple selection, in the restrained
 * Helmx style):
 * - Default single mode: wraps @radix-ui/react-select with full keyboard
 *   navigation and Typeahead Search;
 * - multiple={true} mode: built on Popover + Checkbox with quick select-all /
 *   clear, multi-check selection and a summary trigger label;
 * - SSR / test-environment inline rendering supported, absolutely zero Emoji.
 */
export function Select<T extends string = string>(props: SelectProps<T>) {
  if (props.multiple === true) {
    return <MultiSelectInner<T> {...props} />
  }
  return <SingleSelectInner {...props} />
}

/**
 * Strongly typed explicit multi-select dropdown component.
 */
export function MultiSelect<T extends string = string>(
  props: Omit<MultiSelectProps<T>, 'multiple'>,
) {
  return <Select<T> multiple {...props} />
}
