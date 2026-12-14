/**
 * Shared non-focus-stealing anchored popover shell for inline text completions
 * and slash-command pickers (chat composer `/` / `@`, Markdown editor `/`,
 * Notes `[[`, terminal SendBox `/` / `@`).
 *
 * Uses Radix `PopoverAnchor` (`virtualRef`) so both real DOM element anchors
 * and live caret virtual measurables automatically get viewport collision flips,
 * available-height clamping, and `container-type: inline-size` offset compensation.
 *
 * Fast Refresh compliant: exports only React components and TS types.
 */
import { useRef, type MouseEvent, type ReactNode, type Ref } from 'react'
import { joinClass } from '../join-class.js'
import {
  Popover,
  PopoverAnchor,
  PopoverContent,
  PopoverPortal,
  type PopoverContentProps,
} from './Popover.js'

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

export interface CompletionPopoverShellProps {
  open: boolean
  /**
   * Element anchor (e.g. `.composer-box`) or virtual measurable (e.g. live caret rect).
   * When `null` / `undefined`, renders nothing.
   */
  anchor: CompletionPopoverAnchor | null | undefined
  /**
   * Owner text input / editor root: pointer interactions inside it never dismiss the popover.
   */
  inputRef?: { current: HTMLElement | null }
  /** Placement side relative to `anchor` (defaults to `'bottom'`; use `'top'` for bottom composers). */
  side?: 'top' | 'bottom' | 'left' | 'right'
  align?: 'start' | 'center' | 'end'
  sideOffset?: number
  collisionPadding?: number
  /**
   * Render into a portal (`true`) or in-place inside the host container (`false`, default).
   * Keeping `false` preserves DOM subtree containment for editor Escape stacks and tests.
   */
  portalled?: boolean
  portalContainer?: HTMLElement | null
  /**
   * Prevent pointer `mousedown` inside the popover from stealing caret focus from the owner input
   * (except on nested `<input>` / `<textarea>` controls). Defaults to `true`.
   */
  preserveFocus?: boolean
  /**
   * Controls Radix `onEscapeKeyDown`:
   * - `'stop'` (default): stops propagation and lets Radix close via `onClose`.
   * - `'prevent'`: prevents Radix dismissal so the caller's own keydown handler owns Escape.
   */
  escapeBehavior?: 'stop' | 'prevent'
  ariaLabel?: string
  className?: string
  contentRef?: Ref<HTMLDivElement>
  contentProps?: Omit<
    PopoverContentProps,
    | 'children'
    | 'className'
    | 'side'
    | 'align'
    | 'sideOffset'
    | 'collisionPadding'
    | 'portalled'
    | 'onOpenAutoFocus'
    | 'onCloseAutoFocus'
    | 'onInteractOutside'
    | 'onEscapeKeyDown'
    | 'aria-label'
  > & { [key: `data-${string}`]: string | undefined }
  onClose?: () => void
  children: ReactNode
}

function toDomRect(rect: CompletionPopoverRectLike): DOMRect {
  if (typeof DOMRect !== 'undefined' && rect instanceof DOMRect) {
    return rect
  }
  const x = rect.x ?? rect.left
  const y = rect.y ?? rect.top
  return {
    x,
    y,
    top: rect.top,
    left: rect.left,
    bottom: rect.bottom,
    right: rect.right,
    width: rect.width,
    height: rect.height,
    toJSON() {
      return {
        x,
        y,
        top: rect.top,
        left: rect.left,
        bottom: rect.bottom,
        right: rect.right,
        width: rect.width,
        height: rect.height,
      }
    },
  }
}

function isElementNode(anchor: CompletionPopoverAnchor): anchor is HTMLElement {
  return typeof Element !== 'undefined' && anchor instanceof Element
}

function isFocusableTextControl(target: EventTarget | null): boolean {
  if (typeof Element === 'undefined' || !(target instanceof Element)) return false
  return target.closest('input, textarea, [contenteditable="true"]') !== null
}

export function CompletionPopoverShell({
  open,
  anchor,
  inputRef,
  side = 'bottom',
  align = 'start',
  sideOffset = 6,
  collisionPadding = 8,
  portalled = false,
  portalContainer,
  preserveFocus = true,
  escapeBehavior = 'stop',
  ariaLabel,
  className,
  contentRef,
  contentProps,
  onClose,
  children,
}: CompletionPopoverShellProps): ReactNode {
  const anchorValueRef = useRef<CompletionPopoverAnchor | null>(null)
  anchorValueRef.current = anchor ?? null

  const stableVirtualAnchorRef = useRef<{
    getBoundingClientRect(): DOMRect
    contextElement?: Element
  }>({
    getBoundingClientRect(): DOMRect {
      const current = anchorValueRef.current
      if (current === null) {
        return toDomRect({ top: 0, left: 0, bottom: 0, right: 0, width: 0, height: 0 })
      }
      return toDomRect(current.getBoundingClientRect())
    },
  })

  if (anchor !== null && anchor !== undefined) {
    if (isElementNode(anchor)) {
      stableVirtualAnchorRef.current.contextElement = anchor
    } else if (anchor.contextElement !== undefined) {
      stableVirtualAnchorRef.current.contextElement = anchor.contextElement
    } else {
      delete stableVirtualAnchorRef.current.contextElement
    }
  } else {
    delete stableVirtualAnchorRef.current.contextElement
  }

  if (!open || anchor === null || anchor === undefined) {
    return null
  }

  const { onMouseDown: callerMouseDown, ...restContentProps } = contentProps ?? {}

  const handleMouseDown = (event: MouseEvent<HTMLDivElement>): void => {
    if (preserveFocus && !isFocusableTextControl(event.target)) {
      event.preventDefault()
    }
    callerMouseDown?.(event)
  }

  const content = (
    <PopoverContent
      ref={contentRef}
      side={side}
      align={align}
      sideOffset={sideOffset}
      collisionPadding={collisionPadding}
      portalled={false}
      className={joinClass('helmx-completion-popover', className)}
      aria-label={ariaLabel}
      onOpenAutoFocus={(event) => event.preventDefault()}
      onCloseAutoFocus={(event) => event.preventDefault()}
      onInteractOutside={(event) => {
        const inputEl = inputRef?.current
        const target = event.target
        if (inputEl !== null && inputEl !== undefined && target instanceof Node && inputEl.contains(target)) {
          event.preventDefault()
        }
      }}
      onEscapeKeyDown={(event) => {
        if (escapeBehavior === 'prevent') {
          event.preventDefault()
        } else {
          event.stopPropagation()
        }
      }}
      onMouseDown={handleMouseDown}
      {...restContentProps}
    >
      {children}
    </PopoverContent>
  )

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose?.()
      }}
    >
      <PopoverAnchor virtualRef={stableVirtualAnchorRef} />
      {portalled ? <PopoverPortal container={portalContainer}>{content}</PopoverPortal> : content}
    </Popover>
  )
}
