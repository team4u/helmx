import {
  useCallback,
  useRef,
  type AriaAttributes,
  type AriaRole,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  type Ref,
} from 'react'
import { assignRef } from '../has-renderable.js'
import { joinClass } from '../join-class.js'
import { Popover, PopoverAnchor, PopoverContent, PopoverPortal, type PopoverContentProps } from './Popover.js'
import { SearchBox } from './SearchBox.js'
import { isImeComposingEvent } from './primitive-helpers.js'

export interface CompletionPopoverRectLike {
  readonly top: number
  readonly left: number
  readonly bottom: number
  readonly right: number
  readonly width: number
  readonly height: number
  readonly x?: number
  readonly y?: number
}

export interface CompletionPopoverMeasurable {
  getBoundingClientRect(): CompletionPopoverRectLike
  contextElement?: Element
}

export type CompletionPopoverAnchor = HTMLElement | CompletionPopoverMeasurable

export interface CompletionPopoverSearchConfig {
  readonly value: string
  readonly onChange: (nextValue: string) => void
  readonly placeholder?: string
  readonly ariaLabel?: string
  readonly clearLabel?: string
  readonly disabled?: boolean
  readonly inputRef?: Ref<HTMLInputElement>
  readonly onKeyDown?: (event: KeyboardEvent<HTMLInputElement>) => void
  readonly inputRole?: AriaRole
  readonly ariaAutocomplete?: AriaAttributes['aria-autocomplete']
  readonly ariaControls?: string
  readonly ariaExpanded?: boolean
  readonly ariaActiveDescendant?: string
}

export interface CompletionPopoverShellProps {
  open: boolean
  anchor: CompletionPopoverAnchor | null | undefined
  inputRef?: { current: HTMLElement | null }
  triggerRef?: { current: HTMLElement | null }
  side?: 'top' | 'bottom' | 'left' | 'right'
  align?: 'start' | 'center' | 'end'
  sideOffset?: number
  collisionPadding?: number
  portalled?: boolean
  portalContainer?: HTMLElement | null
  preserveFocus?: boolean
  escapeBehavior?: 'stop' | 'prevent'
  ariaLabel?: string
  className?: string
  header?: ReactNode
  search?: CompletionPopoverSearchConfig
  contentRef?: Ref<HTMLDivElement>
  contentProps?: Omit<
    PopoverContentProps,
    'children' | 'className' | 'side' | 'align' | 'sideOffset' | 'collisionPadding' | 'portalled' | 'onOpenAutoFocus' | 'onCloseAutoFocus' | 'onInteractOutside' | 'onEscapeKeyDown' | 'aria-label'
  > & { [key: `data-${string}`]: string | undefined }
  onReturnFocus?: () => boolean
  onClose?: () => void
  children: ReactNode
}

function toDomRect(r: CompletionPopoverRectLike): DOMRect {
  if (typeof DOMRect !== 'undefined' && r instanceof DOMRect) return r
  const rect = { x: r.x ?? r.left, y: r.y ?? r.top, top: r.top, left: r.left, bottom: r.bottom, right: r.right, width: r.width, height: r.height }
  return { ...rect, toJSON: () => rect }
}

function isCoarseTouchViewport(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  try {
    return window.matchMedia('(hover: none) and (pointer: coarse)').matches === true
  } catch {
    return false
  }
}

const ZERO_RECT: CompletionPopoverRectLike = { top: 0, left: 0, bottom: 0, right: 0, width: 0, height: 0 }

export function CompletionPopoverShell({
  open, anchor, inputRef, triggerRef, side = 'bottom', align = 'start', sideOffset = 6, collisionPadding = 8,
  portalled = false, portalContainer, preserveFocus, escapeBehavior = 'stop',
  ariaLabel, className, header, search, contentRef, contentProps, onReturnFocus, onClose, children,
}: CompletionPopoverShellProps): ReactNode {
  const effectivePreserveFocus = preserveFocus ?? (search === undefined)
  const isInteractive = !effectivePreserveFocus
  const anchorValueRef = useRef<CompletionPopoverAnchor | null>(null)
  anchorValueRef.current = anchor ?? null

  const internalContentRef = useRef<HTMLDivElement | null>(null)
  const internalSearchInputRef = useRef<HTMLInputElement | null>(null)
  const interactedOutsideRef = useRef(false)
  const dismissedByEscapeRef = useRef(false)

  const assignContentRef = useCallback((node: HTMLDivElement | null) => {
    internalContentRef.current = node
    assignRef(contentRef, node)
  }, [contentRef])

  const assignSearchInputRef = useCallback((node: HTMLInputElement | null) => {
    internalSearchInputRef.current = node
    assignRef(search?.inputRef, node)
  }, [search?.inputRef])

  const stableVirtualAnchorRef = useRef<{ getBoundingClientRect(): DOMRect; contextElement?: Element }>({
    getBoundingClientRect: () => toDomRect(anchorValueRef.current?.getBoundingClientRect() ?? ZERO_RECT),
  })

  if (anchor != null) {
    const ctxEl = typeof Element !== 'undefined' && anchor instanceof Element ? anchor : 'contextElement' in anchor ? anchor.contextElement : undefined
    if (ctxEl !== undefined) stableVirtualAnchorRef.current.contextElement = ctxEl
    else delete stableVirtualAnchorRef.current.contextElement
  } else {
    delete stableVirtualAnchorRef.current.contextElement
  }

  if (!open || anchor == null) return null

  const { onMouseDown: callerMouseDown, tabIndex: callerTabIndex, ...restContentProps } = contentProps ?? {}
  const content = (
    <PopoverContent
      ref={assignContentRef}
      tabIndex={callerTabIndex ?? (isInteractive ? -1 : undefined)}
      side={side}
      align={align}
      sideOffset={sideOffset}
      collisionPadding={collisionPadding}
      portalled={false}
      className={joinClass('helmx-completion-popover', className)}
      aria-label={ariaLabel}
      onOpenAutoFocus={(e) => {
        interactedOutsideRef.current = false
        dismissedByEscapeRef.current = false
        e.preventDefault()
        if (!isInteractive) return
        if (!isCoarseTouchViewport() && internalSearchInputRef.current !== null && !internalSearchInputRef.current.disabled) {
          internalSearchInputRef.current.focus({ preventScroll: true })
        } else {
          internalContentRef.current?.focus({ preventScroll: true })
        }
      }}
      onCloseAutoFocus={(e) => {
        if (!isInteractive) {
          e.preventDefault()
          return
        }
        const interactedOutside = interactedOutsideRef.current
        const dismissedByEscape = dismissedByEscapeRef.current
        interactedOutsideRef.current = false
        dismissedByEscapeRef.current = false
        if (interactedOutside) return
        if (dismissedByEscape) {
          e.preventDefault()
          if (onReturnFocus?.() === true) return
          const triggerEl = triggerRef?.current
          if (triggerEl && triggerEl.isConnected && !('disabled' in triggerEl && (triggerEl as HTMLButtonElement).disabled)) {
            triggerEl.focus({ preventScroll: true })
          }
          return
        }
        e.preventDefault()
      }}
      onInteractOutside={(e) => {
        if (e.target instanceof Node) {
          if (effectivePreserveFocus && inputRef?.current?.contains(e.target)) {
            e.preventDefault()
            return
          }
          if (triggerRef?.current?.contains(e.target)) {
            e.preventDefault()
            return
          }
        }
        interactedOutsideRef.current = true
      }}
      onEscapeKeyDown={(e) => {
        if (escapeBehavior === 'prevent') e.preventDefault()
        else e.stopPropagation()
        if (!isInteractive) return
        if (isImeComposingEvent(e)) {
          e.preventDefault()
          return
        }
        if (search !== undefined && search.value !== '') {
          e.preventDefault()
          search.onChange('')
          internalSearchInputRef.current?.focus({ preventScroll: true })
          return
        }
        dismissedByEscapeRef.current = true
      }}
      onMouseDown={(e: MouseEvent<HTMLDivElement>) => {
        if (effectivePreserveFocus && !(typeof Element !== 'undefined' && e.target instanceof Element && e.target.closest('input, textarea, [contenteditable="true"]') !== null)) {
          e.preventDefault()
        }
        callerMouseDown?.(e)
      }}
      {...restContentProps}
    >
      {header}
      {search !== undefined ? (
        <div className="helmx-completion-search">
          <SearchBox
            inputRef={assignSearchInputRef}
            size="sm"
            surface="subtle"
            value={search.value}
            onChange={search.onChange}
            onKeyDown={search.onKeyDown}
            disabled={search.disabled}
            clearOnEscape={search.value !== ''}
            onCleared={() => internalSearchInputRef.current?.focus({ preventScroll: true })}
            placeholder={search.placeholder}
            ariaLabel={search.ariaLabel ?? search.placeholder}
            clearLabel={search.clearLabel}
            inputRole={search.inputRole}
            ariaAutocomplete={search.ariaAutocomplete}
            ariaControls={search.ariaControls}
            ariaExpanded={search.ariaExpanded}
            ariaActiveDescendant={search.ariaActiveDescendant}
          />
        </div>
      ) : null}
      {children}
    </PopoverContent>
  )

  return (
    <Popover open={open} onOpenChange={(next) => { if (!next) onClose?.() }}>
      <PopoverAnchor virtualRef={stableVirtualAnchorRef} />
      {portalled ? <PopoverPortal container={portalContainer}>{content}</PopoverPortal> : content}
    </Popover>
  )
}
