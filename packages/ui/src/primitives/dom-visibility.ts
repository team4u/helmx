export interface ElementVisibilityOptions {
  stopAt?: Element | null
  checkInert?: boolean
  checkAriaHidden?: boolean
  checkVisibilityStyle?: boolean
}

const POPUP_OR_DIALOG_SEL =
  '.helmx-popover-content, .helmx-select-popover, .helmx-dropdown-content, .composer-popover, [role="dialog"]:not(.right-stage-overlay-dialog), [data-radix-popper-content-wrapper]'

export function isElementVisibleInDocument(el: Element | null, options?: ElementVisibilityOptions): boolean {
  if (!el || (options?.stopAt === undefined && !el.isConnected)) return false
  const win = el.ownerDocument?.defaultView
  for (let cur: Element | null = el; cur !== null && cur !== options?.stopAt; cur = cur.parentElement) {
    if ((cur as HTMLElement).hidden || (cur as HTMLElement).style?.display === 'none') return false
    if (options?.checkInert && cur.hasAttribute('inert')) return false
    if (options?.checkAriaHidden && cur.getAttribute('aria-hidden') === 'true') return false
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

export function isVisibleForInteraction(el: Element | null): boolean {
  return isElementVisibleInDocument(el, { checkInert: true, checkVisibilityStyle: true, checkAriaHidden: true })
}

// A listbox in a page or workbench can be permanent content. Only a listbox in a popup blocks shortcuts.
function isInlineListbox(el: Element): boolean {
  return el.getAttribute('role') === 'listbox' && el.closest('.helmx-workbench-view, .helmx-pane') !== null &&
    el.closest(POPUP_OR_DIALOG_SEL) === null
}

export function hasVisibleOverlayElement(doc: Document, selector: string, owner?: HTMLElement): boolean {
  const owningDialog = owner?.closest('[role="dialog"]')
  const options = { checkInert: true, checkVisibilityStyle: true, checkAriaHidden: !!owner }
  for (const el of doc.querySelectorAll(selector)) {
    if (el !== owningDialog && !isInlineListbox(el) && isElementVisibleInDocument(el, options)) return true
  }
  return false
}

const BLOCKING_OVERLAYS = '[role="alertdialog"], [role="dialog"], [role="menu"], [role="listbox"], .helmx-popover-content, .helmx-dropdown-content, .helmx-select-popover'

export function hasBlockingOverlayAbove(element: HTMLElement, extraSelector?: string): boolean {
  const selector = extraSelector ? `${BLOCKING_OVERLAYS}, ${extraSelector}` : BLOCKING_OVERLAYS
  return hasVisibleOverlayElement(element.ownerDocument, selector, element)
}
