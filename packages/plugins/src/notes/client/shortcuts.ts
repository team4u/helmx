/**
 * Keyboard shortcut helpers and scope guards for `builtin:notes` (`NotesLibraryScreen`).
 */
import { isImeComposingEvent } from '@helmx/ui'

type EscapeKey = Pick<KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey' | 'repeat' | 'keyCode'>

const BLOCKING_OVERLAY_SELECTOR = '[role="alertdialog"], [role="dialog"], [role="menu"], [role="listbox"], .helmx-popover-content, .helmx-dropdown-content, .helmx-select-popover'
const OVERLAY_POPUP_SELECTOR = '.helmx-popover-content, .helmx-select-popover, .helmx-dropdown-content, .composer-popover, [role="dialog"]:not(.right-stage-overlay-dialog), [data-radix-popper-content-wrapper]'
const INFLOW_STAGE_SELECTOR = '.helmx-workbench-view, .helmx-pane'

export function isVisibleElement(el: Element | null): boolean {
  if (!el || !el.isConnected) return false
  const win = el.ownerDocument?.defaultView
  for (let cur: Element | null = el; cur !== null; cur = cur.parentElement) {
    if ((cur as HTMLElement).hidden || cur.getAttribute('aria-hidden') === 'true' || cur.hasAttribute('inert') || (cur as HTMLElement).style?.display === 'none') {
      return false
    }
    if (win) {
      try {
        const computed = win.getComputedStyle(cur)
        if (computed.display === 'none' || computed.visibility === 'hidden') return false
      } catch {}
    }
  }
  return true
}

export function isNotesShortcutScopeActive(workspaceEl: HTMLElement | null): boolean {
  if (!workspaceEl || !isVisibleElement(workspaceEl)) return false

  const doc = workspaceEl.ownerDocument
  const owningDialog = workspaceEl.closest('[role="dialog"]')
  for (const overlay of doc.querySelectorAll(BLOCKING_OVERLAY_SELECTOR)) {
    if (owningDialog && overlay === owningDialog) continue
    if (!isVisibleElement(overlay)) continue
    if (overlay.getAttribute('role') === 'listbox' && overlay.closest(INFLOW_STAGE_SELECTOR) && !overlay.closest(OVERLAY_POPUP_SELECTOR)) continue
    return false
  }

  const ownPanel = workspaceEl.closest('[data-helmx-panel]')
  if (workspaceEl.closest('.helmx-panes.has-right:not(.is-right-maximized)') && ownPanel?.getAttribute('data-helmx-panel-focused') !== 'true') {
    return false
  }
  if (ownPanel && doc.activeElement instanceof Element) {
    const activePanel = doc.activeElement.closest('[data-helmx-panel]')
    if (activePanel && activePanel !== ownPanel) return false
  }
  return true
}

export const isPlainEscapeKey = (event: EscapeKey): boolean =>
  !event.repeat && !isImeComposingEvent(event) && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey && event.key === 'Escape'

export function readActiveProseSelection(readerRoot: HTMLElement | null): string {
  const proseHost = readerRoot?.isConnected ? readerRoot.querySelector('.notes-reader-prose-host') : null
  if (!proseHost) return ''
  const sel = (readerRoot!.ownerDocument?.defaultView ?? (typeof window !== 'undefined' ? window : null))?.getSelection?.()
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return ''
  return proseHost.contains(sel.getRangeAt(0).commonAncestorContainer) ? sel.toString().trim() : ''
}
