import { matchesPaneShortcut } from '@helmx/plugin-client'
import type { HelmxShortcutDetail } from '../shell/shortcuts-model.js'
import { isElementVisibleInDocument } from './dom-visibility.js'
import type { FocusedPanel } from './types.js'

export { PaneShortcutContext } from '@helmx/plugin-client'

export function matchesVisiblePaneShortcut(
  element: Element | null,
  detail: Partial<HelmxShortcutDetail>,
  fallback: FocusedPanel,
  paneId: string | undefined,
): boolean {
  return element !== null && element.closest('[inert], [aria-hidden="true"]') === null &&
    isElementVisibleInDocument(element) && matchesPaneShortcut(element, detail, fallback, paneId)
}
