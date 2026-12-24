import { matchesPaneShortcut } from '@helmx/plugin-client'
import type { HelmxShortcutDetail } from '../shell/shortcuts-model.js'
import { isElementVisibleInDocument } from './dom-visibility.js'
import type { HelmxExternalStore } from './helmx-store.js'
import type { FocusedPanel, RightStageFrame } from './types.js'

export { PaneShortcutContext } from '@helmx/plugin-client'

export interface PaneShortcutScope {
  id: string
  target: RightStageFrame
  close: () => void
  restore?: () => void
  workbench?: () => void
}

const focusedScopes = new WeakMap<HelmxExternalStore, { scope: PaneShortcutScope }>()

/** The host binds on focus and disposes the binding when focus moves or the pane unmounts. */
export function bindPaneShortcutScope(store: HelmxExternalStore, scope: PaneShortcutScope): () => void {
  // Each disposer owns its registration, even when the pane binds again with the same ID.
  const binding = { scope }
  focusedScopes.set(store, binding)
  return () => {
    if (focusedScopes.get(store) === binding) focusedScopes.delete(store)
  }
}

export function focusedPaneShortcutScope(store: HelmxExternalStore): PaneShortcutScope | undefined {
  return focusedScopes.get(store)?.scope
}

export function matchesVisiblePaneShortcut(
  element: Element | null,
  detail: Partial<HelmxShortcutDetail>,
  fallback: FocusedPanel,
  paneId: string | undefined,
): boolean {
  return element !== null && element.closest('[inert], [aria-hidden="true"]') === null &&
    isElementVisibleInDocument(element) && matchesPaneShortcut(element, detail, fallback, paneId)
}
