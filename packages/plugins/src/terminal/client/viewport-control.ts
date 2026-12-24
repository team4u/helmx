import { isTerminalElementVisible } from './parse-helpers.ts'

const paneOf = (stage: HTMLElement) => stage.closest('[data-pane-id]') ?? stage.closest('[data-helmx-panel]')
const FOCUSED_PANE = '[data-helmx-panel-focused="true"]'
const REGISTRY = Symbol.for('helmx.terminal.viewport-control')

interface Viewport {
  stage: HTMLElement
  terminalId: string
  active: () => boolean
  changed: (ownsControls: boolean) => void
}

function createRegistry(doc: Document) {
  const views = new Map<Viewport, boolean>()
  const owners = () => {
    if (doc.visibilityState === 'hidden') return new Map<string, Viewport>()
    const candidates = [...views.keys()].filter((view) => view.active() && isTerminalElementVisible(view.stage))
    const focused = doc.activeElement
    const hasMarkedPane = doc.querySelector(FOCUSED_PANE) !== null
    const ranked = candidates.flatMap((view) => {
      const pane = paneOf(view.stage)
      const inStage = focused !== null && view.stage.contains(focused)
      if (pane?.matches(FOCUSED_PANE)) return [{ view, rank: inStage ? 3 : 2 }]
      if (pane?.hasAttribute('data-pane-id') || hasMarkedPane) return []
      if (inStage || (focused !== null && pane?.contains(focused))) return [{ view, rank: 1 }]
      const competingPane = candidates.some((other) => other !== view && paneOf(other.stage) !== pane)
      return competingPane ? [] : [{ view, rank: 0 }]
    }).sort((a, b) => b.rank - a.rank)
    const result = new Map<string, Viewport>()
    for (const { view } of ranked) if (!result.has(view.terminalId)) result.set(view.terminalId, view)
    return result
  }
  const sync = () => {
    const next = owners()
    for (const [view, owns] of views) {
      if (owns && next.get(view.terminalId) !== view) { views.set(view, false); view.changed(false) }
    }
    for (const view of next.values()) {
      if (!views.get(view)) { views.set(view, true); view.changed(true) }
    }
  }
  const observer = new doc.defaultView!.MutationObserver(sync)
  const syncOnFocus = () => queueMicrotask(sync)
  return {
    register(view: Viewport) {
      if (views.size === 0) {
        observer.observe(doc.documentElement, { subtree: true, attributes: true, attributeFilter: ['data-pane-id', 'data-helmx-panel-focused', 'aria-hidden', 'hidden', 'inert'] })
        doc.addEventListener('focusin', syncOnFocus)
        doc.addEventListener('focusout', syncOnFocus)
        doc.addEventListener('visibilitychange', sync)
      }
      views.set(view, false)
      return {
        // DOM focus can change before React effects or MutationObserver callbacks run.
        owns: () => owners().get(view.terminalId) === view,
        sync,
        dispose: () => {
          if (views.get(view)) view.changed(false)
          views.delete(view)
          if (views.size > 0) { sync(); return }
          observer.disconnect()
          doc.removeEventListener('focusin', syncOnFocus)
          doc.removeEventListener('focusout', syncOnFocus)
          doc.removeEventListener('visibilitychange', sync)
          delete (doc as ControlDocument)[REGISTRY]
        },
      }
    },
  }
}

type ControlDocument = Document & { [REGISTRY]?: ReturnType<typeof createRegistry> }

export function registerTerminalViewportControl(view: Viewport) {
  const doc = view.stage.ownerDocument as ControlDocument
  // Plugin client entry points are bundled separately and share the document.
  return (doc[REGISTRY] ??= createRegistry(doc)).register(view)
}
