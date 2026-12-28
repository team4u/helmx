import React, { useEffect, useMemo, useRef, useState } from 'react'
import * as RadixSelect from '@radix-ui/react-select'
import { HelmxIcon } from '../icons.js'
import { useUiTranslator } from '../ui-locale-context.js'
import { uiCopy } from '../ui-copy.js'
import { FieldContext, useChoiceControlProps } from './field-context.js'
import { Popover, PopoverContent, PopoverTrigger } from './Popover.js'
import { SearchBox } from './SearchBox.js'
import { Button } from './Button.js'
import { useListKeyboardNav } from './roving-nav.js'
import {
  isImeComposingEvent,
  useOverlayChildStyle,
  useOpenState,
  type MultiSelectChangeEvent,
  type SelectChangeEvent,
  type SelectOption,
} from './primitive-helpers.js'
import { useFloatingPortalContainer } from './floating-portal-container.js'
import { useWindowCollisionPadding } from './window-viewport.js'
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
  popoverClassName?: string
}

export interface SingleSelectProps<T extends string = string> extends BaseSelectProps<T> {
  multiple?: false
  searchable?: boolean
  /** Results are already filtered by the caller. The caller owns the query and paging state. */
  remoteSearch?: {
    value: string
    onChange: (value: string) => void
    empty?: React.ReactNode
    footer?: React.ReactNode
    loadMore?: { label: string; pending?: boolean; onLoad: () => void }
  }
  /** Keeps the trigger label available when the selection is outside the loaded options. */
  selectedOption?: SelectOption<T>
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
  renderTriggerLabel?: (selectedValues: T[], options: ReadonlyArray<SelectOption<T>>) => React.ReactNode
}

export type SelectProps<T extends string = string> = SingleSelectProps<T> | MultiSelectProps<T>

export function SelectPortal({
  inline = false,
  children,
  container,
}: RadixSelect.SelectPortalProps & { inline?: boolean }) {
  const target = useFloatingPortalContainer(container)
  if (inline || typeof window === 'undefined') return <>{children}</>
  return (
    <RadixSelect.Portal container={target ?? (typeof document !== 'undefined' ? document.body : undefined)}>
      {children}
    </RadixSelect.Portal>
  )
}

function optionContent(option: SelectOption, radix = false) {
  const { icon, label, meta } = option
  const text = <span className="helmx-select-option-label" title={typeof label === 'string' ? label : undefined}>{label}</span>
  return <>
    {icon ? <HelmxIcon name={icon} size={12} className="helmx-select-option-icon" /> : null}
    {radix ? <RadixSelect.ItemText asChild>{text}</RadixSelect.ItemText> : text}
    {meta ? <span className="helmx-select-option-meta">{meta}</span> : null}
  </>
}

function useSharedSelectState<T extends string>(props: SelectProps<T>, onClose?: () => void) {
  const t = useUiTranslator()
  const control = useChoiceControlProps(props)
  const [isOpen, handleOpenChange] = useOpenState({
    open: props.open,
    onOpenChange(next) {
      if (!next) onClose?.()
      props.onOpenChange?.(next)
    },
  })
  const { options, value, multiple, size, direction, className, style } = props
  const values = useMemo(() => multiple ? Array.from(value ?? []) : [value], [multiple, value])
  const selected = values[0]
  const match = !multiple && props.selectedOption?.value === selected ? props.selectedOption
    : values.length === 1 ? options.find(option => option.value === selected) : undefined
  const label = (text: React.ReactNode, placeholder = false) => (
    <span className={joinClass('helmx-select-label', placeholder && 'helmx-select-placeholder')}>{text}</span>
  )
  const triggerLabel = () => {
    if (multiple && props.renderTriggerLabel) return props.renderTriggerLabel(values, options)
    if (multiple && values.length > 1) {
      const all = values.length === options.filter(option => !option.disabled).length
      return label(all ? t({ en: `All selected (${values.length})`, 'zh-CN': `已全选 (${values.length})` })
        : t({ en: `${values.length} selected`, 'zh-CN': `已选择 ${values.length} 项` }))
    }
    if (match) return label(match.label)
    if (selected !== undefined && (multiple || (props.searchable && selected !== ''))) return label(selected)
    return label(props.placeholder ?? t(uiCopy.select), true)
  }
  return {
    t,
    wrapper: { className: joinClass('helmx-select', multiple && 'helmx-select-multi', size && `helmx-select-${size}`, className), style },
    popover: {
      side: direction === 'up' ? 'top' as const : direction === 'down' ? 'bottom' as const : undefined,
      sideOffset: 4,
      avoidCollisions: true,
      className: joinClass('helmx-select-popover', props.popoverClassName),
    },
    values,
    triggerLabel: triggerLabel(),
    title: typeof match?.label === 'string' ? match.label : undefined,
    trigger: {
      ...control,
      className: 'helmx-select-trigger',
      disabled: props.disabled ?? false,
      'aria-label': props['aria-label'],
      'aria-haspopup': 'listbox' as const,
    },
    prefix: props.prefixIcon ? <HelmxIcon name={props.prefixIcon} size={12} className="helmx-select-prefix" /> : null,
    chevron: <HelmxIcon name="chevron-down" size={12} className={joinClass('helmx-select-chevron', isOpen && 'helmx-select-chevron-open')} />,
    isOpen,
    handleOpenChange,
    layeredPopoverStyle: useOverlayChildStyle(),
    pluginScopeId: useUiScopeId(),
  }
}

function SingleSelectInner<T extends string = string>(props: SingleSelectProps<T>) {
  const { value, options, onChange, name } = props
  const s = useSharedSelectState(props)
  const collisionPadding = useWindowCollisionPadding()
  const [mounted, setMounted] = useState(false)
  useEffect(() => { setMounted(true) }, [])

  return (
    <div {...s.wrapper}>
      <RadixSelect.Root
        value={value}
        onValueChange={(val: string) => { if (val !== value) onChange({ target: { value: val as T, name } }) }}
        disabled={s.trigger.disabled}
        required={s.trigger['aria-required']}
        name={name}
        open={s.isOpen}
        onOpenChange={s.handleOpenChange}
      >
        <RadixSelect.Trigger {...s.trigger} title={s.title}>
          {s.prefix}
          <RadixSelect.Value placeholder={s.triggerLabel}>{s.triggerLabel}</RadixSelect.Value>
          <RadixSelect.Icon asChild>{s.chevron}</RadixSelect.Icon>
        </RadixSelect.Trigger>

        {s.isOpen || mounted ? (
          <SelectPortal inline={props.inline}>
            <RadixSelect.Content
              position="popper"
              {...s.popover}
              collisionPadding={collisionPadding}
              data-plugin-id={s.pluginScopeId}
              style={s.layeredPopoverStyle}
            >
              <RadixSelect.Viewport className="helmx-select-viewport">
                {options.map((opt) => (
                  <RadixSelect.Item
                    key={opt.value}
                    value={opt.value}
                    disabled={opt.disabled}
                    textValue={typeof opt.label === 'string' ? opt.label : String(opt.value)}
                    className={joinClass('helmx-select-option', opt.value === value ? 'selected' : undefined)}
                  >
                    {optionContent(opt, true)}
                    <RadixSelect.ItemIndicator asChild>
                      <HelmxIcon name="check" size={12} className="helmx-select-check" />
                    </RadixSelect.ItemIndicator>
                  </RadixSelect.Item>
                ))}
              </RadixSelect.Viewport>
            </RadixSelect.Content>
          </SelectPortal>
        ) : null}
      </RadixSelect.Root>
    </div>
  )
}

function SearchSelectInner<T extends string>(props: SelectProps<T>) {
  const { options, name, multiple, disabled = false, inline = false, searchable = true } = props
  const remote = multiple ? undefined : props.remoteSearch
  const [localSearch, setLocalSearch] = useState('')
  const searchTerm = remote?.value ?? localSearch
  const setSearchTerm = remote?.onChange ?? setLocalSearch
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const viewportRef = useRef<HTMLDivElement | null>(null)
  const s = useSharedSelectState(props, () => {
    setLocalSearch('')
    nav.setActiveIndex(-1)
  })
  const listboxId = `${s.trigger.id}-listbox`
  useEffect(() => { if (!s.isOpen) setLocalSearch('') }, [s.isOpen])

  const { values } = s
  const selectedSet = useMemo(() => new Set(values), [values])
  const commitChange = (next: T[]) => {
    if (!multiple) return
    props.onChange?.({ target: { value: next, name } })
    props.onValuesChange?.(next)
  }

  const toggleValue = (val: T) => {
    if (disabled) return
    if (multiple) commitChange(selectedSet.has(val) ? values.filter(v => v !== val) : [...values, val])
    else {
      props.onChange({ target: { value: val, name } })
      s.handleOpenChange(false)
    }
  }

  const filteredOptions = useMemo(() => {
    const term = searchTerm.toLowerCase().trim()
    if (remote || !term) return options
    return options.filter(option => [option.label, String(option.value), option.description].some(
      field => typeof field === 'string' && field.toLowerCase().includes(term),
    ))
  }, [options, searchTerm, remote])

  const nav = useListKeyboardNav({
    count: filteredOptions.length,
    enabled: s.isOpen || inline,
    resetKey: `${s.isOpen}:${searchTerm}`,
    clearOutOfBounds: true,
    isDisabled: (index) => filteredOptions[index]?.disabled === true,
    onSelect: (index) => toggleValue(filteredOptions[index]!.value),
    scrollActiveItem: s.isOpen,
    scrollOnKeyboardOnly: true,
    scrollContainerRef: viewportRef,
  })
  const { activeIndex } = nav

  const handlePopoverKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.defaultPrevented || isImeComposingEvent(e)) return
    // Mod+Enter belongs to neither the option list nor the enclosing form.
    if (e.key === 'Enter' && e.metaKey !== e.ctrlKey && !e.altKey && !e.shiftKey) { e.preventDefault(); return }
    if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return
    const tag = (e.target as HTMLElement | null)?.tagName
    const { key } = e
    if (tag === 'INPUT' && (key === 'Home' || key === 'End' || key === ' ')) return
    if (tag === 'BUTTON' && (key === 'Enter' || key === ' ')) return
    if (filteredOptions.length === 0 && (key === 'ArrowDown' || key === 'ArrowUp' || key === 'Home' || key === 'End')) {
      e.preventDefault()
      return
    }
    if (key === ' ') nav.onKeyDown({ key: 'Enter', preventDefault: () => e.preventDefault() })
    else nav.onKeyDown(e)
  }

  const activeOpt = filteredOptions[activeIndex]
  const activeOptionId = activeOpt && !activeOpt.disabled ? `${listboxId}-opt-${activeIndex}` : undefined

  const renderAction = (label: string, getValues: () => T[], unavailable = false) => (
    <button
      type="button"
      className="btn btn-ghost btn-xs helmx-select-action-btn"
      disabled={disabled || unavailable}
      onClick={(event) => {
        event.preventDefault()
        event.stopPropagation()
        commitChange(getValues())
      }}
    >
      {label}
    </button>
  )

  const viewport = (
    <div ref={viewportRef} className="helmx-select-viewport" style={{ maxHeight: 280, overflowY: 'auto' }} onKeyDown={handlePopoverKeyDown}>
      {(remote || (searchable && options.length > 4)) && (
        <div className="helmx-select-search" onClick={(e) => e.stopPropagation()}>
          <SearchBox
            size="sm"
            surface="subtle"
            clearOnEscape={searchTerm !== ''}
            inputRef={searchInputRef}
            inputRole="combobox"
            ariaExpanded={s.isOpen}
            ariaControls={listboxId}
            ariaAutocomplete="list"
            ariaActiveDescendant={activeOptionId}
            value={searchTerm}
            onChange={setSearchTerm}
            placeholder={s.t(uiCopy.searchPlaceholder)}
            ariaLabel={s.t(uiCopy.searchOptions)}
          />
        </div>
      )}
      {multiple && props.showActions !== false && (
        <div className="helmx-select-actions" onClick={(e) => e.stopPropagation()}>
          {renderAction(s.t(uiCopy.selectAll), () => options.filter((opt) => !opt.disabled).map((opt) => opt.value))}
          {renderAction(s.t(uiCopy.clear), () => [], values.length === 0)}
        </div>
      )}
      <div id={listboxId} role="listbox" aria-multiselectable={multiple || undefined} aria-label={props['aria-label']} aria-activedescendant={activeOptionId} tabIndex={0}>
        {filteredOptions.length === 0 ? (
          remote ? null : <div className="helmx-select-empty">{s.t(uiCopy.noMatchingOptions)}</div>
        ) : (
          filteredOptions.map((opt, idx) => {
            const isSelected = selectedSet.has(opt.value)
            return (
              <div
                key={opt.value}
                ref={nav.getItemRef(idx)}
                id={`${listboxId}-opt-${idx}`}
                role="option"
                tabIndex={-1}
                aria-selected={isSelected}
                aria-disabled={opt.disabled}
                data-highlighted={idx === activeIndex && !opt.disabled ? '' : undefined}
                className={joinClass(
                  'helmx-select-option',
                  multiple && 'helmx-select-multi-option',
                  isSelected ? 'selected' : undefined,
                  opt.disabled ? 'is-disabled' : undefined,
                )}
                onMouseEnter={(e) => { if (!opt.disabled) nav.hoverIndex(idx, e) }}
                onClick={(e) => {
                  e.preventDefault()
                  if (!opt.disabled) {
                    nav.setActiveIndex(idx)
                    toggleValue(opt.value)
                  }
                }}
              >
                <span aria-hidden="true" className={joinClass('helmx-checkbox', 'helmx-select-multi-check', isSelected ? 'is-checked' : undefined, opt.disabled ? 'is-disabled' : undefined)}>
                  {isSelected ? <HelmxIcon name="check" size={10} className="helmx-checkbox-icon" /> : null}
                </span>
                {optionContent(opt)}
              </div>
            )
          })
        )}
      </div>
      {remote && filteredOptions.length === 0 && (remote.empty ?? <div className="helmx-select-empty">{s.t(uiCopy.noMatchingOptions)}</div>)}
      {remote?.footer}
      {remote?.loadMore && <Button size="sm" variant="inline" pending={remote.loadMore.pending} disabled={disabled}
        onClick={event => {
          if (event.currentTarget.ownerDocument.activeElement === event.currentTarget) {
            searchInputRef.current?.focus({ preventScroll: true })
            nav.setActiveIndex(filteredOptions.findLastIndex(option => !option.disabled))
          }
          remote.loadMore?.onLoad()
        }}>
        {remote.loadMore.label}
      </Button>}
    </div>
  )
  const contentNode = <FieldContext.Provider value={null}>{viewport}</FieldContext.Provider>

  return (
    <div {...s.wrapper}>
      <Popover open={s.isOpen} onOpenChange={s.handleOpenChange}>
        <PopoverTrigger asChild>
          <button
            type="button"
            role="combobox"
            {...s.trigger}
            aria-expanded={s.isOpen}
            aria-controls={listboxId}
            onKeyDown={(event) => { if (s.isOpen && event.key === 'Enter' && (event.ctrlKey || event.metaKey)) event.preventDefault() }}
          >
            {s.prefix}
            {s.triggerLabel}
            {s.chevron}
          </button>
        </PopoverTrigger>
        {inline ? (
          <div className={s.popover.className} style={{ position: 'relative', marginTop: 4, ...s.layeredPopoverStyle }}>
            {contentNode}
          </div>
        ) : (
          <PopoverContent
            {...s.popover}
            onEscapeKeyDown={(event) => {
              if (isImeComposingEvent(event)) {
                event.preventDefault()
                return
              }
              if (searchTerm !== '') {
                event.preventDefault()
                setSearchTerm('')
                searchInputRef.current?.focus({ preventScroll: true })
              }
            }}
          >
            {contentNode}
          </PopoverContent>
        )}
      </Popover>
    </div>
  )
}

export function Select<T extends string = string>(props: SelectProps<T>) {
  if (props.multiple === true || props.searchable === true || props.remoteSearch) return <SearchSelectInner {...props} />
  return <SingleSelectInner {...props} />
}

export function MultiSelect<T extends string = string>(props: Omit<MultiSelectProps<T>, 'multiple'>) {
  return <Select<T> multiple {...props} />
}
