import type { ActiveModal, FocusedPanel } from '../lib/types.js'
import { useId, useMemo, useSyncExternalStore } from 'react'
import type { DraftScope } from '@helmx/protocol/browser'
import { isElementVisibleInDocument, useIsomorphicLayoutEffect, isCoarseTouchViewport } from '@helmx/ui'
import { createStore } from 'zustand/vanilla'
import type { HelmxExternalStore } from '../lib/helmx-store.js'
import { resolveFocusedPanel } from '../lib/panel-focus.js'
import { hasDialogOpen } from '../shell/shortcuts-model.js'
import { isTextInputElement } from '../shell/version-watch-model.js'
import { flushSync } from 'react-dom'

interface OpenStandbyFocusTarget {
  panel: FocusedPanel
  profileId: string
  draftId?: string
  draftScope?: DraftScope
  caret?: 'start' | 'end'
}

export interface StandbyFocusRequest extends Readonly<OpenStandbyFocusTarget> {
  readonly seq: number
  readonly explicit: boolean
}

interface StandbyEditor {
  host: HelmxExternalStore | null
  topicSlot?: string
  key: string
  panel: FocusedPanel
  embedded: boolean
  focus: () => boolean
}

const editors = createStore<readonly (StandbyEditor & { instance: string })[]>(() => [])
const focusRequest = createStore<StandbyFocusRequest | null>(() => null)
let nextFocusSeq = 0

export function requestStandbyFocus(input: OpenStandbyFocusTarget & { explicit?: boolean }): number {
  const seq = ++nextFocusSeq
  focusRequest.setState({ ...input, seq, explicit: input.explicit !== false }, true)
  return seq
}

export const getStandbyFocusRequest = focusRequest.getState
export function clearStandbyFocusRequest(seq?: number): void {
  if (seq === undefined || getStandbyFocusRequest()?.seq === seq) focusRequest.setState(null, true)
}
export const useStandbyFocusRequest = (): StandbyFocusRequest | null =>
  useSyncExternalStore(focusRequest.subscribe, getStandbyFocusRequest, () => null)

// A visible full page takes precedence over an embed. Activity disconnects the registration on hide.
export function useOtherStandbyEditor({ host, topicSlot, key, panel, embedded, focus }: StandbyEditor, active: boolean): StandbyEditor | null {
  const instance = useId()
  const editor = useMemo(() => ({ host, topicSlot, key, panel, embedded, focus, instance }), [host, topicSlot, key, panel, embedded, focus, instance])
  useIsomorphicLayoutEffect(() => {
    if (!active) return
    editors.setState(current => [...current, editor].sort((a, b) =>
      Number(a.embedded) - Number(b.embedded) || Number(a.panel === 'split') - Number(b.panel === 'split')), true)
    return () => editors.setState(current => current.filter(entry => entry !== editor), true)
  }, [active, editor])
  const owner = useSyncExternalStore(editors.subscribe, () => editors.getState().find(entry => entry.host === host && entry.key === key), () => undefined)
  // A portal can change panels before its previous layout registration is released.
  return owner && owner.instance !== instance ? owner : null
}

// A project can host another draft with the same role. The caller checks its ID before focusing.
export function embeddedTopicEditor(host: HelmxExternalStore, panel: FocusedPanel, slot: string) {
  const current = editors.getState()
  const embed = current.find(entry => entry.host === host && entry.panel === panel && entry.topicSlot === slot)
  return embed && current.find(entry => entry.host === host && entry.key === embed.key)
}

interface StandbyAutoFocusInput {
  panel: 'primary' | 'split'
  focusedPanel: FocusedPanel
  rightOpen: boolean
  rightMaximized?: boolean
  rightOverlayOpen: boolean
  activeModal: ActiveModal
  isMobile: boolean
  explicitFocus?: boolean
  textarea?: Element | null
  paneEl?: Element | null
  hasOpenDialog?: boolean
  activeElement?: Element | null
  matchMedia?: (query: string) => { matches: boolean }
}

function isEditableFocusTarget(el: Element | null): boolean {
  if (el === null) return false
  if (isTextInputElement(el)) return true
  const attr = typeof el.getAttribute === 'function' ? el.getAttribute('contenteditable') : null
  if (attr !== null) return attr.trim().toLowerCase() !== 'false'
  if ((el as Partial<HTMLElement>).isContentEditable === true) return true
  const hostAttr = typeof el.closest === 'function' ? el.closest('[contenteditable]')?.getAttribute('contenteditable') : null
  return hostAttr != null && hostAttr.trim().toLowerCase() !== 'false'
}

export function shouldAutoFocusStandbyTextarea(input: StandbyAutoFocusInput): boolean {
  const effectiveFocused = input.rightMaximized && input.rightOpen ? 'split' : input.focusedPanel
  if (input.panel !== resolveFocusedPanel(effectiveFocused, input.rightOpen)) return false
  if (input.panel === 'primary' && (input.rightMaximized || input.rightOverlayOpen)) return false
  if (input.activeModal !== null || (input.hasOpenDialog ?? hasDialogOpen())) return false
  if (!input.explicitFocus && (input.isMobile || isCoarseTouchViewport(input.matchMedia))) return false
  const activeEl = input.activeElement !== undefined ? input.activeElement : typeof document !== 'undefined' ? document.activeElement : null
  if (activeEl !== null && activeEl !== input.textarea && isElementVisibleInDocument(activeEl) && isEditableFocusTarget(activeEl)) {
    if (input.paneEl?.contains(activeEl)) return false
    if (!input.explicitFocus && input.rightOpen && typeof activeEl.closest === 'function') {
      const activePanel = activeEl.closest('[data-helmx-panel]')?.getAttribute('data-helmx-panel')
      if ((activePanel === 'primary' || activePanel === 'split') && activePanel !== input.panel) return false
    }
  }
  return true
}

export interface OpenStandbyFocusOptions { flush?: boolean }

export function openStandbyWithFocus(target: OpenStandbyFocusTarget, navigate: () => void, opts?: OpenStandbyFocusOptions): void {
  requestStandbyFocus({ ...target, explicit: true })
  if (opts?.flush === false || typeof document === 'undefined') { navigate(); return }
  flushSync(navigate)
}
