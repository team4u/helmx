/**
 * Host overlay visibility predicates built on `@helmx/ui`'s `isElementVisibleInDocument`.
 */
import { isElementVisibleInDocument } from '@helmx/ui'

const POPUP_OR_DIALOG_CONTAINER_SELECTOR = [
  '.helmx-popover-content',
  '.helmx-select-popover',
  '.helmx-dropdown-content',
  '.composer-popover',
  '[role="dialog"]:not(.right-stage-overlay-dialog)',
  '[data-radix-popper-content-wrapper]',
].join(', ')

const INFLOW_STAGE_CONTAINER_SELECTOR = '.helmx-workbench-view, .helmx-pane'

/**
 * Whether `el` is a currently visible, non-inert interactive overlay element.
 * Excludes in-flow `[role="listbox"]` widgets mounted directly inside
 * `.helmx-workbench-view` or `.helmx-pane` (e.g. file lists in `builtin:changes`)
 * unless wrapped in an actual popover, dropdown, or modal dialog.
 */
export function isActiveOverlayElement(el: Element): boolean {
  if (!isElementVisibleInDocument(el, { checkInert: true, checkVisibilityStyle: true })) {
    return false
  }
  if (
    el.getAttribute('role') === 'listbox' &&
    el.closest(INFLOW_STAGE_CONTAINER_SELECTOR) !== null &&
    el.closest(POPUP_OR_DIALOG_CONTAINER_SELECTOR) === null
  ) {
    return false
  }
  return true
}

/** Whether `doc` contains at least one visible, active overlay matching `selector`. */
export function hasVisibleOverlayElement(doc: Document, selector: string): boolean {
  for (const el of doc.querySelectorAll(selector)) {
    if (isActiveOverlayElement(el)) return true
  }
  return false
}
