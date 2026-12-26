/**
 * Keyboard shortcut helpers and scope guards for `builtin:notes` (`NotesLibraryScreen`).
 */
import { hasBlockingOverlayAbove, isImeComposingEvent, isVisibleForInteraction } from '@helmx/ui'

type EscapeKey = Pick<KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey' | 'repeat' | 'keyCode'>

export function isNotesShortcutScopeActive(workspaceEl: HTMLElement | null): boolean {
  if (!workspaceEl || !isVisibleForInteraction(workspaceEl) || hasBlockingOverlayAbove(workspaceEl)) return false
  const doc = workspaceEl.ownerDocument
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
