import { useRef, type MouseEvent, type ReactNode, type Ref } from 'react'
import { joinClass } from '../join-class.js'
import { Popover, PopoverAnchor, PopoverContent, PopoverPortal, type PopoverContentProps } from './Popover.js'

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
  anchor: CompletionPopoverAnchor | null | undefined
  inputRef?: { current: HTMLElement | null }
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
  contentRef?: Ref<HTMLDivElement>
  contentProps?: Omit<
    PopoverContentProps,
    'children' | 'className' | 'side' | 'align' | 'sideOffset' | 'collisionPadding' | 'portalled' | 'onOpenAutoFocus' | 'onCloseAutoFocus' | 'onInteractOutside' | 'onEscapeKeyDown' | 'aria-label'
  > & { [key: `data-${string}`]: string | undefined }
  onClose?: () => void
  children: ReactNode
}

function toDomRect(r: CompletionPopoverRectLike): DOMRect {
  if (typeof DOMRect !== 'undefined' && r instanceof DOMRect) return r
  const rect = { x: r.x ?? r.left, y: r.y ?? r.top, top: r.top, left: r.left, bottom: r.bottom, right: r.right, width: r.width, height: r.height }
  return { ...rect, toJSON: () => rect }
}

const ZERO_RECT: CompletionPopoverRectLike = { top: 0, left: 0, bottom: 0, right: 0, width: 0, height: 0 }

export function CompletionPopoverShell({
  open, anchor, inputRef, side = 'bottom', align = 'start', sideOffset = 6, collisionPadding = 8,
  portalled = false, portalContainer, preserveFocus = true, escapeBehavior = 'stop',
  ariaLabel, className, contentRef, contentProps, onClose, children,
}: CompletionPopoverShellProps): ReactNode {
  const anchorValueRef = useRef<CompletionPopoverAnchor | null>(null)
  anchorValueRef.current = anchor ?? null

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

  const { onMouseDown: callerMouseDown, ...restContentProps } = contentProps ?? {}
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
      onOpenAutoFocus={(e) => e.preventDefault()}
      onCloseAutoFocus={(e) => e.preventDefault()}
      onInteractOutside={(e) => {
        if (inputRef?.current && e.target instanceof Node && inputRef.current.contains(e.target)) e.preventDefault()
      }}
      onEscapeKeyDown={(e) => { if (escapeBehavior === 'prevent') e.preventDefault(); else e.stopPropagation() }}
      onMouseDown={(e: MouseEvent<HTMLDivElement>) => {
        if (preserveFocus && !(typeof Element !== 'undefined' && e.target instanceof Element && e.target.closest('input, textarea, [contenteditable="true"]') !== null)) {
          e.preventDefault()
        }
        callerMouseDown?.(e)
      }}
      {...restContentProps}
    >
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
