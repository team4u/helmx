/**
 * ComposerController live binding hook (the host-side constructor of the
 * protocol's ComposerScopeProps.composer).
 *
 * Design constraints:
 * - the single source of truth is the Composer's React state
 *   (text/attachments/sending) plus textareaRef; the controller is rebuilt
 *   every render (all reads forwarded through refs to the latest values, no
 *   stale closures);
 * - setDraft / insertText follow the same path as user typing: they advance
 *   liveDraftRef, focus and restore the caret when necessary, and preserve
 *   edit-target (historical edit anchor) and attachment semantics as-is;
 * - submit() reuses the host's real send flow (optimistic clear + rollback by
 *   live draft version on failure + whenBusy policy); submit(text) submits
 *   explicit text, consuming no draft / edit anchor / attachments;
 * - this module exports only the hook and pure types (no components), keeping
 *   the .tsx Fast Refresh rule.
 */
import { useCallback, useEffect, useMemo, useRef } from 'react'
import type { ComposerController, WhenBusy } from '@helmx/protocol/browser'
import type { MarkdownEditorCursorContext } from '@helmx/ui'
import { removeTokenBeforeCaret } from '../lib/commands-model.js'
import { isElementVisibleInDocument } from '../lib/dom-visibility.js'
import type { HelmxShortcutDetail } from '../shell/shortcuts-model.js'

const HELMX_SHORTCUT_EVENT = 'helmx:shortcut' as const

export interface ComposerInputHandle {
  getEditableElement: () => HTMLElement | null
  getHostElement?: () => HTMLElement | null
  focus: (pos?: 'start' | 'end') => void
  focusWithCaret: (caret: number) => void
  getCursorContext: () => MarkdownEditorCursorContext
  replaceBeforeCursor: (deleteChars: number, insertText: string) => void
  insertText: (fragment: string) => void
  replaceAllPlainText: (text: string) => void
  isDisabled: () => boolean
}

const registeredInputHandles = new WeakMap<object, ComposerInputHandle>()
const mountListeners = new WeakMap<object, Set<() => void>>()

export function registerComposerInputHandle(ref: object, handle: ComposerInputHandle | null): void {
  if (handle === null) {
    registeredInputHandles.delete(ref)
  } else {
    registeredInputHandles.set(ref, handle)
  }
}

export function getRegisteredComposerInputHandle(
  ref: object | null | undefined,
): ComposerInputHandle | null {
  if (ref === null || ref === undefined) return null
  return registeredInputHandles.get(ref) ?? null
}

export function notifyComposerInputMount(ref: object): void {
  const listeners = mountListeners.get(ref)
  if (listeners === undefined) return
  for (const listener of listeners) {
    listener()
  }
}

export function subscribeComposerInputMount(ref: object, listener: () => void): () => void {
  let set = mountListeners.get(ref)
  if (set === undefined) {
    set = new Set<() => void>()
    mountListeners.set(ref, set)
  }
  set.add(listener)
  return () => {
    const current = mountListeners.get(ref)
    if (current === undefined) return
    current.delete(listener)
    if (current.size === 0) {
      mountListeners.delete(ref)
    }
  }
}

export function isComposerInputElementDisabled(
  el: HTMLElement | null,
  handle?: ComposerInputHandle | null,
): boolean {
  if (handle !== undefined && handle !== null) return handle.isDisabled()
  if (el === null) return true
  if (el instanceof HTMLTextAreaElement) return el.disabled
  return el.getAttribute('aria-disabled') === 'true' || el.closest('.helmx-md-root.is-disabled') !== null
}

export function focusComposerInput(
  ref: { current: HTMLTextAreaElement | null },
  pos?: 'start' | 'end',
): boolean {
  const handle = getRegisteredComposerInputHandle(ref)
  if (handle !== null) {
    if (handle.isDisabled()) return false
    handle.focus(pos)
    return true
  }
  const el = ref.current
  if (el === null || !el.isConnected || isComposerInputElementDisabled(el)) return false
  try {
    el.focus({ preventScroll: true })
  } catch {
    return false
  }
  if (pos !== undefined && el instanceof HTMLTextAreaElement) {
    const caret = pos === 'end' ? el.value.length : 0
    el.setSelectionRange(caret, caret)
  }
  return true
}

export function focusComposerInputWithCaret(
  ref: { current: HTMLTextAreaElement | null },
  caret: number,
): void {
  const handle = getRegisteredComposerInputHandle(ref)
  if (handle !== null) {
    handle.focusWithCaret(caret)
    return
  }
  const el = ref.current
  if (el !== null) {
    focusWithCaret(el, caret)
  }
}

const REMOVABLE_SLASH_RE = /(?:^|\s)(\/[^\s/]*)$/
const REMOVABLE_AT_RE = /(?:^|\s)(@[^\s]*)$/

export function countRemovableTriggerChars(beforeCaret: string): number {
  const slashMatch = REMOVABLE_SLASH_RE.exec(beforeCaret)
  if (slashMatch !== null) return slashMatch[1]?.length ?? 0
  const atMatch = REMOVABLE_AT_RE.exec(beforeCaret)
  return atMatch?.[1]?.length ?? 0
}

export function hasDraftOutsideTriggerToken(
  ref: { current: HTMLTextAreaElement | null },
  fullText: string,
): boolean {
  const handle = getRegisteredComposerInputHandle(ref)
  const el = handle?.getEditableElement() ?? ref.current
  if (el instanceof HTMLTextAreaElement) {
    const caret = el.selectionStart ?? fullText.length
    return removeTokenBeforeCaret(fullText, caret).next.trim() !== ''
  }
  if (handle !== null) {
    const ctx = handle.getCursorContext()
    const deleteChars = countRemovableTriggerChars(ctx.textBeforeCursor)
    const remainingBefore = ctx.textBeforeCursor.slice(
      0,
      Math.max(0, ctx.textBeforeCursor.length - deleteChars),
    )
    return remainingBefore.trim() !== '' || !ctx.isAtDocEnd
  }
  return removeTokenBeforeCaret(fullText, fullText.length).next.trim() !== ''
}

export interface FocusComposerShortcutOptions {
  textareaRef: { current: HTMLTextAreaElement | null }
  panel?: 'primary' | 'split'
  staged?: boolean
}

/**
 * Listen for host `helmx:shortcut` `{ action: 'focus-composer' }` events scoped
 * to the active visible conversation/standby panel.
 */
export function useFocusComposerShortcut({
  textareaRef,
  panel = 'primary',
  staged = true,
}: FocusComposerShortcutOptions): void {
  useEffect(() => {
    if (!staged || typeof window === 'undefined') return
    const onShortcut = (event: Event): void => {
      const detail = (event as CustomEvent<Partial<HelmxShortcutDetail> | undefined>).detail
      if (detail === undefined || detail === null || detail.action !== 'focus-composer') return
      const handle = getRegisteredComposerInputHandle(textareaRef)
      const editableEl = handle?.getEditableElement() ?? textareaRef.current
      const scopeEl = editableEl ?? handle?.getHostElement?.() ?? null
      if (scopeEl === null || !scopeEl.isConnected || isComposerInputElementDisabled(editableEl, handle)) return
      if (!isElementVisibleInDocument(scopeEl) || scopeEl.closest('[inert], [aria-hidden="true"]') !== null) return
      const ownerPanel = scopeEl.closest('[data-helmx-panel]')?.getAttribute('data-helmx-panel')
      const resolvedPanel = ownerPanel === 'primary' || ownerPanel === 'split' ? ownerPanel : panel
      if (detail.panel !== resolvedPanel) return
      if (handle !== null) {
        handle.focus()
      } else {
        scopeEl.focus({ preventScroll: true })
      }
    }
    window.addEventListener(HELMX_SHORTCUT_EVENT, onShortcut)
    return () => window.removeEventListener(HELMX_SHORTCUT_EVENT, onShortcut)
  }, [textareaRef, panel, staged])
}

export interface ComposerControllerBindings {
  /** Current draft text (React state, read during render). */
  text: string
  /** Draft mutation can rewrite synchronously within the same event; reads
   * take the host's latest mirror. */
  readDraft?: () => string
  /** Current pending attachments (React state). */
  attachments: ReadonlyArray<{ artifactId: string; name: string; size: number; mimeType: string }>
  /** Whether a submission is in flight (React state). */
  sending: boolean
  /** textarea element ref. */
  textareaRef: { current: HTMLTextAreaElement | null }
  /** Replace the whole draft (same path as user typing: advances
   * liveDraftRef; never touches the edit anchor or attachments). */
  setDraftState: (text: string) => void
  /**
   * Insert text at the caret (same path as applyPopover): inserts at the
   * current caret and moves it after the fragment by default; focus=false
   * skips stealing focus (e.g. when the host itself moves the caret within an
   * animation frame).
   */
  insertTextState: (fragment: string) => void
  /** Host's real submission flow (reuses send validation / whenBusy /
   * attachments / failure recovery). */
  submitDraft: (whenBusy?: WhenBusy) => Promise<void>
  /** Submit explicit text to the current conversation (consumes no draft /
   * edit anchor / attachments; same sending concurrency guard). */
  submitExplicitText: (text: string, whenBusy?: WhenBusy) => Promise<void>
}

/** Focus the input and place the caret at the given position (focus
 * immediately and position the caret on the next animation frame, once the DOM
 * text update has landed). */
export function focusWithCaret(el: HTMLElement, caret: number): void {
  try {
    el.focus()
  } catch {
    /* ignore focus failures when offline or unmounted */
  }
  requestAnimationFrame(() => {
    if (!el.isConnected) return
    const active = el.ownerDocument.activeElement
    if (
      active !== null &&
      active !== el &&
      active !== el.ownerDocument.body &&
      active !== el.ownerDocument.documentElement
    ) {
      return
    }
    el.focus()
    if (el instanceof HTMLTextAreaElement) {
      el.setSelectionRange(caret, caret)
    }
  })
}

export function useComposerController(bindings: ComposerControllerBindings): ComposerController {
  // Submission in-flight guard: a set synchronized with the host's sendingRef,
  // preventing duplicate submissions in the gap before setState lands.
  const explicitInFlightRef = useRef(false)
  const latest = useRef(bindings)
  latest.current = bindings

  const setDraft = useCallback((text: string) => {
    const b = latest.current
    b.setDraftState(text)
    focusComposerInputWithCaret(b.textareaRef, text.length)
  }, [])

  const insertText = useCallback((fragment: string) => {
    const b = latest.current
    b.insertTextState(fragment)
  }, [])

  const submit = useCallback((text?: string, options?: { whenBusy?: WhenBusy }) => {
    const b = latest.current
    const whenBusy = options?.whenBusy
    if (text === undefined) return b.submitDraft(whenBusy)
    if (explicitInFlightRef.current) {
      // Same concurrency guard as sending: reject duplicate explicit
      // submissions while in flight; never fake success.
      return Promise.reject(new Error('composer_busy'))
    }
    explicitInFlightRef.current = true
    return b.submitExplicitText(text, whenBusy).finally(() => {
      explicitInFlightRef.current = false
    })
  }, [])

  return useMemo<ComposerController>(() => {
    return {
      get draft() {
        return latest.current.readDraft?.() ?? latest.current.text
      },
      get attachments() {
        return latest.current.attachments.map((a) => ({
          id: a.artifactId,
          name: a.name,
          mimeType: a.mimeType,
          size: a.size,
        }))
      },
      get sending() {
        return latest.current.sending
      },
      setDraft,
      insertText,
      submit,
    }
  }, [setDraft, insertText, submit])
}
