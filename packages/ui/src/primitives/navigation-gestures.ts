/**
 * Shared navigation-row pointer & keyboard gesture primitives (`@helmx/ui`):
 * - `isPinnedOpenClick`: `Cmd/Ctrl + Click` (no Alt / Shift) -> open pinned in primary stage.
 * - `isSplitOpenClick`: `Shift + Click` (no Alt / Ctrl / Meta) -> open in right split stage.
 * - `isSplitOpenKey`: IME-guarded `Cmd/Ctrl + Enter` (no Alt / Shift) -> open in right split stage.
 * - `createNavigableItemHandlers`: unified composite row (`div > button`) handlers shared across
 *   host sidebars (Conversations / Views / Settings) and plugin `<Screen sidebar>` lists.
 */
import type {
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
} from 'react'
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

/** Whether a mouse click explicitly requests opening the target as a pinned primary tab (`Cmd/Ctrl + Click`). */
export function isPinnedOpenClick(event: ClickModifierEventLike): boolean {
  return (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey
}

/** Whether a mouse click explicitly requests opening the target in the right split stage (`Shift + Click`). */
export function isSplitOpenClick(event: ClickModifierEventLike): boolean {
  return event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey
}

/** Whether a keyboard event is the canonical IME-guarded right-split chord (`Cmd/Ctrl + Enter`). */
export function isSplitOpenKey(event: SplitKeyEventLike): boolean {
  if (isImeComposingEvent(event)) return false
  return event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey
}

export interface NavigableItemHandlerOptions {
  /** Open the item (`pinned: true` on Cmd/Ctrl+Click, double-click, or middle-click). */
  onOpen: (opts: { pinned: boolean }) => void
  /** Optional right-split open handler (`Shift+Click` and IME-guarded `Cmd/Ctrl+Enter`). */
  onOpenSplit?: () => void
  /** Optional predicate to ignore row-level pointer events originating inside nested controls. */
  shouldIgnoreRowEvent?: (target: EventTarget | null, currentTarget: HTMLElement) => boolean
  /** Disable all open/split handlers (e.g. while in batch-selection mode). */
  disabled?: boolean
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

/**
 * Create unified composite row + primary button handlers for navigable list/tree items.
 */
export function createNavigableItemHandlers(
  options: NavigableItemHandlerOptions,
): NavigableItemHandlers {
  const { onOpen, onOpenSplit, shouldIgnoreRowEvent, disabled = false } = options

  const ignoreRow = (event: ReactMouseEvent<HTMLDivElement>): boolean =>
    disabled || (shouldIgnoreRowEvent !== undefined && shouldIgnoreRowEvent(event.target, event.currentTarget))

  const handlePrimaryClick = (event: ReactMouseEvent): void => {
    if (disabled) return
    if (onOpenSplit !== undefined && isSplitOpenClick(event)) {
      event.preventDefault()
      onOpenSplit()
      return
    }
    const pinned = isPinnedOpenClick(event)
    if (pinned) event.preventDefault()
    onOpen({ pinned })
  }

  return {
    rowHandlers: {
      onClick: (event) => {
        if (!ignoreRow(event)) handlePrimaryClick(event)
      },
      onDoubleClick: (event) => {
        if (!ignoreRow(event)) onOpen({ pinned: true })
      },
      onMouseDown: (event) => {
        if (event.button === 1 && !ignoreRow(event)) event.preventDefault()
      },
      onAuxClick: (event) => {
        if (event.button === 1 && !ignoreRow(event)) {
          event.preventDefault()
          onOpen({ pinned: true })
        }
      },
    },
    buttonHandlers: {
      onClick: handlePrimaryClick,
      onDoubleClick: () => {
        if (!disabled) onOpen({ pinned: true })
      },
      onMouseDown: (event) => {
        if (!disabled && event.button === 1) event.preventDefault()
      },
      onAuxClick: (event) => {
        if (!disabled && event.button === 1) {
          event.preventDefault()
          onOpen({ pinned: true })
        }
      },
      ...(onOpenSplit !== undefined
        ? {
            onKeyDown: (event: ReactKeyboardEvent<HTMLButtonElement>) => {
              if (disabled || !isSplitOpenKey(event)) return
              event.preventDefault()
              event.stopPropagation()
              onOpenSplit()
            },
          }
        : {}),
    },
  }
}
