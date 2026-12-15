/**
 * Keyboard shortcut helpers and scope guards for `builtin:notes` (`NotesLibraryScreen`).
 */
import { isImeComposingEvent } from '@helmx/ui'

export type NotesSingleKeyAction = 'new-note' | 'edit-note' | 'ask-ai' | 'note-history'
export interface VisibilityOptions { checkInert?: boolean; checkVisibilityStyle?: boolean }
export interface ModEnterKeyEventShape {
  key: string; code?: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean; isComposing?: boolean; keyCode?: number
}

const BLOCKING_OVERLAY_SELECTOR = '[role="alertdialog"], [role="dialog"], [role="menu"], [role="listbox"], .helmx-popover-content, .helmx-dropdown-content, .helmx-select-popover'
const OVERLAY_POPUP_SELECTOR = '.helmx-popover-content, .helmx-select-popover, .helmx-dropdown-content, .composer-popover, [role="dialog"]:not(.right-stage-overlay-dialog), [data-radix-popper-content-wrapper]'
const INFLOW_STAGE_SELECTOR = '.helmx-workbench-view, .helmx-pane'

export function isEditableShortcutTarget(target: EventTarget | null): boolean {
  if (typeof Element === 'undefined' || !(target instanceof Element)) return false
  if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT') return true
  if (typeof HTMLElement !== 'undefined' && target instanceof HTMLElement && target.isContentEditable) return true
  const attr = target.getAttribute('contenteditable')
  if (attr !== null && attr.trim().toLowerCase() !== 'false') return true
  const host = target.closest('[contenteditable]')
  if (host && host.getAttribute('contenteditable')?.trim().toLowerCase() !== 'false') return true
  return target.closest('[role="textbox"]') !== null
}

export function isVisibleElement(el: Element | null, options?: VisibilityOptions): boolean {
  if (!el || !el.isConnected) return false
  const win = el.ownerDocument?.defaultView
  for (let cur: Element | null = el; cur !== null; cur = cur.parentElement) {
    if ((cur as HTMLElement).hidden || cur.getAttribute('aria-hidden') === 'true' || (options?.checkInert && cur.hasAttribute('inert')) || (cur as HTMLElement).style?.display === 'none') {
      return false
    }
    if (win) {
      try {
        const computed = win.getComputedStyle(cur)
        if (computed.display === 'none' || (options?.checkVisibilityStyle && computed.visibility === 'hidden')) return false
      } catch {}
    }
  }
  return true
}

export function isNotesShortcutScopeActive(workspaceEl: HTMLElement | null): boolean {
  if (!workspaceEl || !workspaceEl.isConnected || workspaceEl.closest('[inert], [aria-hidden="true"]')) return false
  if (!isVisibleElement(workspaceEl, { checkInert: true, checkVisibilityStyle: true })) return false

  const doc = workspaceEl.ownerDocument
  const owningDialog = workspaceEl.closest('[role="dialog"]')
  for (const overlay of doc.querySelectorAll(BLOCKING_OVERLAY_SELECTOR)) {
    if (owningDialog && overlay === owningDialog) continue
    if (!isVisibleElement(overlay, { checkInert: true, checkVisibilityStyle: true })) continue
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

export function resolveNotesSingleKeyAction(
  event: KeyboardEvent,
  state: { hasActiveNote: boolean; editing: boolean },
): NotesSingleKeyAction | null {
  if (event.defaultPrevented || event.repeat || isImeComposingEvent(event) || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey || state.editing) return null
  const doc = event.target instanceof Element ? event.target.ownerDocument : typeof document !== 'undefined' ? document : undefined
  if (isEditableShortcutTarget(event.target) || (doc && isEditableShortcutTarget(doc.activeElement))) return null
  const key = event.key.toLowerCase()
  if (key === 'n') return 'new-note'
  if (state.hasActiveNote && key === 'e') return 'edit-note'
  if (state.hasActiveNote && key === 'a') return 'ask-ai'
  if (state.hasActiveNote && key === 'h') return 'note-history'
  return null
}

function isNotesApplePlatform(): boolean {
  const nav = (globalThis as { navigator?: { platform?: string; userAgent?: string; userAgentData?: { platform?: string } } }).navigator
  return /mac|iphone|ipad|ipod/i.test(nav?.userAgentData?.platform ?? nav?.platform ?? nav?.userAgent ?? '')
}

export function isModShiftRewriteKey(event: ModEnterKeyEventShape, apple = isNotesApplePlatform()): boolean {
  if (event.isComposing || !event.shiftKey || event.altKey) return false
  if (!(apple ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey)) return false
  return event.key.toLowerCase() === 'r' || event.code === 'KeyR'
}

export const isModEnterKey = (event: ModEnterKeyEventShape): boolean =>
  !isImeComposingEvent(event) && (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key === 'Enter'

export const isPlainEscapeKey = (event: ModEnterKeyEventShape & { repeat?: boolean }): boolean =>
  !event.repeat && !isImeComposingEvent(event) && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey && event.key === 'Escape'

export function readActiveProseSelection(readerRoot: HTMLElement | null): string {
  const proseHost = readerRoot?.isConnected ? readerRoot.querySelector('.notes-reader-prose-host') : null
  if (!proseHost) return ''
  const sel = (readerRoot!.ownerDocument?.defaultView ?? (typeof window !== 'undefined' ? window : null))?.getSelection?.()
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return ''
  return proseHost.contains(sel.getRangeAt(0).commonAncestorContainer) ? sel.toString().trim() : ''
}
