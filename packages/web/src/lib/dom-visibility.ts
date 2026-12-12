/**
 * Pure DOM visibility predicate shared across focus restoration, shortcut
 * guards, AskDock, Composer, and version-watcher dirty checks.
 */
export interface ElementVisibilityOptions {
  /** Stop walking ancestors when reaching `stopAt` (without inspecting `stopAt` itself). */
  stopAt?: Element | null
  /** Treat `inert` ancestors as hidden (used when collecting focusable dialog elements). */
  checkInert?: boolean
  /** Check computed `visibility === 'hidden'` in addition to `display: none`. */
  checkVisibilityStyle?: boolean
}

/**
 * Whether an element is connected and not hidden via `hidden`, `display: none`
 * (covering React `<Activity mode="hidden">`), or optional `inert` / `visibility`.
 */
export function isElementVisibleInDocument(
  el: Element | null,
  options?: ElementVisibilityOptions,
): boolean {
  if (el === null) return false
  const stopAt = options?.stopAt
  if (stopAt === undefined && !el.isConnected) return false
  const win = el.ownerDocument?.defaultView
  const checkInert = options?.checkInert === true
  const checkVisibilityStyle = options?.checkVisibilityStyle === true
  let cur: Element | null = el
  while (cur !== null && cur !== stopAt) {
    if ((cur as HTMLElement).hidden === true) return false
    if (checkInert && cur.hasAttribute('inert')) return false
    if ((cur as HTMLElement).style?.display === 'none') return false
    if (win !== null && win !== undefined) {
      try {
        const computed = win.getComputedStyle(cur)
        if (computed.display === 'none') return false
        if (checkVisibilityStyle && computed.visibility === 'hidden') return false
      } catch {
        /* ignore detached/foreign elements */
      }
    }
    cur = cur.parentElement
  }
  return true
}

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
