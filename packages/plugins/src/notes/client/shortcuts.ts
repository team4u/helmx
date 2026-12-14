/**
 * Pure keyboard shortcut helpers and scope guards for `builtin:notes` (`NotesLibraryScreen`).
 * Zero React dependencies; Fast Refresh friendly.
 */
import { isImeComposingEvent } from '@helmx/ui'

export type NotesSingleKeyAction = 'new-note' | 'edit-note' | 'ask-ai' | 'note-history'

export interface VisibilityOptions {
  checkInert?: boolean
  checkVisibilityStyle?: boolean
}

export function isEditableShortcutTarget(target: EventTarget | null): boolean {
  if (typeof Element === 'undefined' || !(target instanceof Element)) return false
  const tag = target.tagName
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
  if (typeof HTMLElement !== 'undefined' && target instanceof HTMLElement && target.isContentEditable) {
    return true
  }
  const attr = target.getAttribute('contenteditable')
  if (attr !== null && attr.trim().toLowerCase() !== 'false') return true
  const editableHost = target.closest('[contenteditable]')
  if (editableHost !== null) {
    const hostAttr = editableHost.getAttribute('contenteditable')
    if (hostAttr !== null && hostAttr.trim().toLowerCase() !== 'false') return true
  }
  if (target.closest('[role="textbox"]') !== null) return true
  return false
}

export function isVisibleElement(el: Element | null, options?: VisibilityOptions): boolean {
  if (el === null || !el.isConnected) return false
  const win = el.ownerDocument?.defaultView
  const checkInert = options?.checkInert === true
  const checkVisibilityStyle = options?.checkVisibilityStyle === true
  let cur: Element | null = el
  while (cur !== null) {
    if ((cur as HTMLElement).hidden === true) return false
    if (cur.getAttribute('aria-hidden') === 'true') return false
    if (checkInert && cur.hasAttribute('inert')) return false
    if ((cur as HTMLElement).style?.display === 'none') return false
    if (win !== null && win !== undefined) {
      try {
        const computed = win.getComputedStyle(cur)
        if (computed.display === 'none') return false
        if (checkVisibilityStyle && computed.visibility === 'hidden') return false
      } catch {
        // Ignore detached or cross-realm elements.
      }
    }
    cur = cur.parentElement
  }
  return true
}

const BLOCKING_OVERLAY_SELECTOR = [
  '[role="alertdialog"]',
  '[role="dialog"]',
  '[role="menu"]',
  '[role="listbox"]',
  '.helmx-popover-content',
  '.helmx-dropdown-content',
  '.helmx-select-popover',
].join(', ')

const OVERLAY_POPUP_SELECTOR = [
  '.helmx-popover-content',
  '.helmx-select-popover',
  '.helmx-dropdown-content',
  '.composer-popover',
  '[role="dialog"]:not(.right-stage-overlay-dialog)',
  '[data-radix-popper-content-wrapper]',
].join(', ')

const INFLOW_STAGE_SELECTOR = '.helmx-workbench-view, .helmx-pane'

/**
 * Whether `workspaceEl` is currently active and eligible to handle single-key
 * Notes Library shortcuts (visible, not inert/hidden, no blocking overlay, and
 * holding panel focus in split view).
 */
export function isNotesShortcutScopeActive(workspaceEl: HTMLElement | null): boolean {
  if (workspaceEl === null || !workspaceEl.isConnected) return false
  if (workspaceEl.closest('[inert], [aria-hidden="true"]') !== null) return false
  if (!isVisibleElement(workspaceEl, { checkInert: true, checkVisibilityStyle: true })) {
    return false
  }

  const doc = workspaceEl.ownerDocument
  const owningDialog = workspaceEl.closest('[role="dialog"]')
  for (const overlay of doc.querySelectorAll(BLOCKING_OVERLAY_SELECTOR)) {
    if (owningDialog !== null && overlay === owningDialog) continue
    if (!isVisibleElement(overlay, { checkInert: true, checkVisibilityStyle: true })) continue
    if (
      overlay.getAttribute('role') === 'listbox' &&
      overlay.closest(INFLOW_STAGE_SELECTOR) !== null &&
      overlay.closest(OVERLAY_POPUP_SELECTOR) === null
    ) {
      continue
    }
    return false
  }

  const splitContainer = workspaceEl.closest('.helmx-panes.has-right:not(.is-right-maximized)')
  const ownPanel = workspaceEl.closest('[data-helmx-panel]')
  if (splitContainer !== null) {
    if (ownPanel === null || ownPanel.getAttribute('data-helmx-panel-focused') !== 'true') {
      return false
    }
  }

  const activeEl = doc.activeElement
  if (ownPanel !== null && activeEl instanceof Element) {
    const activePanel = activeEl.closest('[data-helmx-panel]')
    if (activePanel !== null && activePanel !== ownPanel) {
      return false
    }
  }

  return true
}

export function resolveNotesSingleKeyAction(
  event: KeyboardEvent,
  state: { hasActiveNote: boolean; editing: boolean },
): NotesSingleKeyAction | null {
  if (event.defaultPrevented || event.repeat) return null
  if (isImeComposingEvent(event)) return null
  if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return null
  if (state.editing) return null

  const doc =
    event.target instanceof Element
      ? event.target.ownerDocument
      : typeof document !== 'undefined'
        ? document
        : undefined
  if (isEditableShortcutTarget(event.target)) return null
  if (doc !== undefined && isEditableShortcutTarget(doc.activeElement)) return null

  const key = event.key.toLowerCase()
  if (key === 'n') return 'new-note'
  if (key === 'e' && state.hasActiveNote) return 'edit-note'
  if (key === 'a' && state.hasActiveNote) return 'ask-ai'
  if (key === 'h' && state.hasActiveNote) return 'note-history'
  return null
}

export interface ModEnterKeyEventShape {
  key: string
  code?: string
  metaKey: boolean
  ctrlKey: boolean
  altKey: boolean
  shiftKey: boolean
  isComposing?: boolean
  keyCode?: number
}

function isNotesApplePlatform(): boolean {
  const nav = (
    globalThis as { navigator?: { platform?: string; userAgent?: string; userAgentData?: { platform?: string } } }
  ).navigator
  if (nav === undefined) return false
  const platform = nav.userAgentData?.platform ?? nav.platform ?? nav.userAgent ?? ''
  return /mac|iphone|ipad|ipod/i.test(platform)
}

/**
 * Strict platform `Mod+Shift+R` matcher for selection AI rewrite:
 * uses `Cmd` (`metaKey && !ctrlKey`) on Apple platforms and `Ctrl` (`ctrlKey && !metaKey`)
 * elsewhere, tolerating idle IME `key: 'Process'` via physical `code: 'KeyR'`.
 */
export function isModShiftRewriteKey(
  event: ModEnterKeyEventShape,
  apple: boolean = isNotesApplePlatform(),
): boolean {
  if (event.isComposing === true) return false
  const hasStrictMod = apple ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey
  if (!hasStrictMod || !event.shiftKey || event.altKey) return false
  return event.key.toLowerCase() === 'r' || event.code === 'KeyR'
}

export function isModEnterKey(event: ModEnterKeyEventShape): boolean {
  if (isImeComposingEvent(event)) return false
  if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return false
  return event.key === 'Enter'
}

export function isPlainEscapeKey(
  event: ModEnterKeyEventShape & { repeat?: boolean },
): boolean {
  if (event.repeat === true) return false
  if (isImeComposingEvent(event)) return false
  if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return false
  return event.key === 'Escape'
}

/**
 * Read trimmed active DOM text selection strictly inside `.notes-reader-prose-host`
 * of `readerRoot` (returns `''` when collapsed, detached, or outside the prose body).
 */
export function readActiveProseSelection(readerRoot: HTMLElement | null): string {
  if (readerRoot === null || !readerRoot.isConnected) return ''
  const proseHost = readerRoot.querySelector('.notes-reader-prose-host')
  if (proseHost === null) return ''
  const win =
    readerRoot.ownerDocument?.defaultView ?? (typeof window !== 'undefined' ? window : null)
  const sel = win?.getSelection?.()
  if (sel === null || sel === undefined || sel.isCollapsed || sel.rangeCount === 0) return ''
  const range = sel.getRangeAt(0)
  if (!proseHost.contains(range.commonAncestorContainer)) return ''
  return sel.toString().trim()
}
