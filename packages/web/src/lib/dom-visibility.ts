export interface ElementVisibilityOptions {
  stopAt?: Element | null
  checkInert?: boolean
  checkVisibilityStyle?: boolean
}

const POPUP_OR_DIALOG_SEL =
  '.helmx-popover-content, .helmx-select-popover, .helmx-dropdown-content, .composer-popover, [role="dialog"]:not(.right-stage-overlay-dialog), [data-radix-popper-content-wrapper]'

export function isElementVisibleInDocument(el: Element | null, options?: ElementVisibilityOptions): boolean {
  if (el === null || (options?.stopAt === undefined && !el.isConnected)) return false
  const win = el.ownerDocument?.defaultView
  for (let cur: Element | null = el; cur !== null && cur !== options?.stopAt; cur = cur.parentElement) {
    if ((cur as HTMLElement).hidden === true || (options?.checkInert && cur.hasAttribute('inert')) || (cur as HTMLElement).style?.display === 'none') {
      return false
    }
    if (win) {
      try {
        const computed = win.getComputedStyle(cur)
        if (computed.display === 'none' || (options?.checkVisibilityStyle && computed.visibility === 'hidden')) return false
      } catch {
        // ignore detached/foreign elements
      }
    }
  }
  return true
}

export function isActiveOverlayElement(el: Element): boolean {
  if (!isElementVisibleInDocument(el, { checkInert: true, checkVisibilityStyle: true })) return false
  return !(
    el.getAttribute('role') === 'listbox' &&
    el.closest('.helmx-workbench-view, .helmx-pane') !== null &&
    el.closest(POPUP_OR_DIALOG_SEL) === null
  )
}

export const hasVisibleOverlayElement = (doc: Document, selector: string): boolean =>
  Array.from(doc.querySelectorAll(selector)).some(isActiveOverlayElement)
