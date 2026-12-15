/** Shared navigation-row pointer & keyboard gesture primitives (`@helmx/ui`). */
import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent } from 'react'
import { isApplePlatform } from '@helmx/protocol/browser'
import { isImeComposingEvent, type ImeComposingEventLike } from './primitive-helpers.js'

export interface ClickModifierEventLike {
  metaKey: boolean
  ctrlKey: boolean
  altKey: boolean
  shiftKey: boolean
}

export interface SplitKeyEventLike extends ClickModifierEventLike, ImeComposingEventLike {
  key: string
}

export interface PlatformModifierOptions {
  apple?: boolean
}

const isPrimaryMod = (e: Pick<ClickModifierEventLike, 'metaKey' | 'ctrlKey'>, opts?: PlatformModifierOptions): boolean =>
  (opts?.apple ?? isApplePlatform()) ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey

export const isPinnedOpenClick = (e: ClickModifierEventLike, opts?: PlatformModifierOptions): boolean =>
  isPrimaryMod(e, opts) && !e.altKey && !e.shiftKey

export const isSplitOpenClick = (e: ClickModifierEventLike): boolean =>
  e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey

export const isSplitOpenKey = (e: SplitKeyEventLike, opts?: PlatformModifierOptions): boolean =>
  !isImeComposingEvent(e) && e.key === 'Enter' && isPrimaryMod(e, opts) && !e.altKey && !e.shiftKey

export interface NavigableItemHandlerOptions {
  onOpen: (opts: { pinned: boolean }) => void
  onOpenSplit?: () => void
  shouldIgnoreRowEvent?: (target: EventTarget | null, currentTarget: HTMLElement) => boolean
  disabled?: boolean
  apple?: boolean
}

export interface NavigableItemHandlers {
  rowHandlers: {
    onClick: (event: ReactMouseEvent<HTMLDivElement>) => void
    onDoubleClick: (event: ReactMouseEvent<HTMLDivElement>) => void
    onMouseDown: (event: ReactMouseEvent<HTMLDivElement>) => void
    onAuxClick: (event: ReactMouseEvent<HTMLDivElement>) => void
  }
  buttonHandlers: {
    onClick: (event: ReactMouseEvent<HTMLButtonElement>) => void
    onDoubleClick: () => void
    onMouseDown: (event: ReactMouseEvent<HTMLButtonElement>) => void
    onAuxClick: (event: ReactMouseEvent<HTMLButtonElement>) => void
    onKeyDown?: (event: ReactKeyboardEvent<HTMLButtonElement>) => void
  }
}

export function createNavigableItemHandlers({
  onOpen,
  onOpenSplit,
  shouldIgnoreRowEvent,
  disabled = false,
  apple,
}: NavigableItemHandlerOptions): NavigableItemHandlers {
  const platformOpts = apple === undefined ? undefined : { apple }

  const handlePrimaryClick = (event: ReactMouseEvent): void => {
    if (disabled) return
    if (onOpenSplit !== undefined && isSplitOpenClick(event)) {
      event.preventDefault()
      onOpenSplit()
      return
    }
    const pinned = isPinnedOpenClick(event, platformOpts)
    if (pinned) event.preventDefault()
    onOpen({ pinned })
  }

  const makeMouse = <E extends HTMLElement>(ignored: (e: ReactMouseEvent<E>) => boolean) => ({
    onClick: (e: ReactMouseEvent<E>) => { if (!ignored(e)) handlePrimaryClick(e) },
    onDoubleClick: (e: ReactMouseEvent<E>) => { if (!ignored(e)) onOpen({ pinned: true }) },
    onMouseDown: (e: ReactMouseEvent<E>) => { if (e.button === 1 && !ignored(e)) e.preventDefault() },
    onAuxClick: (e: ReactMouseEvent<E>) => {
      if (e.button === 1 && !ignored(e)) {
        e.preventDefault()
        onOpen({ pinned: true })
      }
    },
  })

  const rowIgnored = (e: ReactMouseEvent<HTMLDivElement>): boolean =>
    disabled || (shouldIgnoreRowEvent !== undefined && shouldIgnoreRowEvent(e.target, e.currentTarget))

  return {
    rowHandlers: makeMouse<HTMLDivElement>(rowIgnored),
    buttonHandlers: {
      ...makeMouse<HTMLButtonElement>(() => disabled),
      onDoubleClick: () => { if (!disabled) onOpen({ pinned: true }) },
      ...(onOpenSplit !== undefined
        ? {
            onKeyDown: (e: ReactKeyboardEvent<HTMLButtonElement>) => {
              if (disabled || !isSplitOpenKey(e, platformOpts)) return
              e.preventDefault()
              e.stopPropagation()
              onOpenSplit()
            },
          }
        : {}),
    },
  }
}
