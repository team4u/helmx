import { createContext, useCallback, useContext, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import {
  isElementVisibleInDocument, revokeHtmlScripts, FloatingLayerRegistryContext, FloatingPortalContainerContext, KeepAliveBoundary, ScreenTopbarNavigationContext,
  ScreenTopbarTrailingContext, useIsomorphicLayoutEffect, useScreenTopbarNavigation, useScreenTopbarTrailing,
  type FloatingLayerRegistry, type ScreenTopbarNavigationState,
} from '@helmx/ui'
import { useStoreActions } from '../lib/store-context.js'
import { PreviewModeContext } from '../lib/preview-model.js'
import type { FocusedPanel } from '../lib/types.js'

interface Slot {
  name: string
  panel: FocusedPanel
  active: boolean
  visible: boolean
  children: ReactNode
}

interface Destination extends Slot {
  element: HTMLDivElement
  portal: HTMLElement | null
  layers: FloatingLayerRegistry | null
  navigation: ScreenTopbarNavigationState
  trailing: ReactNode
}

interface RegisteredSlot extends Destination {
  id: number
  retiring?: boolean
}

const Slots = createContext<((element: HTMLDivElement, slot: Destination | null) => void) | null>(null)

/** A document or conversation has one editor even when both tab lists remember it. */
export function WorkspaceEditors({ children }: { children: ReactNode }) {
  const [slots, setSlots] = useState<Map<HTMLElement, RegisteredSlot>>(() => new Map())
  const sequence = useRef(0)
  const register = useCallback((element: HTMLDivElement, slot: Destination | null) => {
    const fresh = ++sequence.current
    setSlots(prev => {
      const current = prev.get(element)
      if (!slot) return current ? new Map(prev).set(element, { ...current, retiring: true }) : prev
      const peers = [...prev.values()].filter(entry => entry.element !== element)
      // Renaming one document rekeys its tab in place. A second reference to the old name keeps its own identity.
      const same = peers.find(entry => entry.name === slot.name)
      const own = current && !peers.some(entry => entry.id === current.id) ? current.id : undefined
      return new Map(prev).set(element, { ...slot, id: same?.id ?? own ?? fresh })
    })
  }, [])
  // The destination can appear one layout pass later as its keep-alive list wakes.
  useIsomorphicLayoutEffect(() => {
    if ([...slots.values()].some(slot => slot.retiring)) {
      setSlots(prev => new Map([...prev].filter(([, slot]) => !slot.retiring)))
    }
  }, [slots])
  const destinations = new Map<string, RegisteredSlot>()
  for (const slot of slots.values()) {
    const prev = destinations.get(slot.name)
    if (!prev || prev.retiring || (!slot.retiring && (slot.visible || (!prev.visible && slot.active)))) destinations.set(slot.name, slot)
  }
  return <Slots.Provider value={register}>
    {children}
    {[...destinations.values()].map(slot => <Editor key={slot.id} slot={slot} />)}
  </Slots.Provider>
}

function Editor({ slot }: { slot: Destination }) {
  const [container] = useState(() => document.createElement('div'))
  const { setFocusedPanel } = useStoreActions()
  const { element, panel, navigation, trailing, layers, portal } = slot
  const focused = useRef<HTMLElement | null>(null)
  useIsomorphicLayoutEffect(() => {
    container.className = 'workspace-editor'
    revokeHtmlScripts(container)
    element.appendChild(container)
    const target = focused.current
    const active = document.activeElement
    if (target && container.contains(target) && (active === document.body || active === element.closest('[data-helmx-panel]')) &&
        isElementVisibleInDocument(target, { checkInert: true })) target.focus({ preventScroll: true })
    return () => container.remove()
  }, [container, element])
  const focus = () => { if (slot.visible) setFocusedPanel(panel) }
  return createPortal(
    <ScreenTopbarNavigationContext.Provider value={navigation}>
      <ScreenTopbarTrailingContext.Provider value={trailing}>
        <FloatingLayerRegistryContext.Provider value={layers}>
          <PreviewModeContext.Provider value={panel === 'split' ? 'preview' : undefined}>
            <FloatingPortalContainerContext.Provider value={portal}>
              <div className="workspace-editor-body" onPointerDownCapture={focus}
                onFocusCapture={event => { focused.current = event.target; focus() }}
                onBlurCapture={event => {
                  // The shell focuses the receiving panel before its editor slot is ready.
                  if (event.relatedTarget instanceof HTMLElement && !event.relatedTarget.hasAttribute('data-helmx-panel')) focused.current = null
                }}
              >
                <KeepAliveBoundary active={slot.active}>{slot.children}</KeepAliveBoundary>
              </div>
            </FloatingPortalContainerContext.Provider>
          </PreviewModeContext.Provider>
        </FloatingLayerRegistryContext.Provider>
      </ScreenTopbarTrailingContext.Provider>
    </ScreenTopbarNavigationContext.Provider>, container)
}

export function EditorSlot(props: Slot) {
  const register = useContext(Slots)
  const portal = useContext(FloatingPortalContainerContext)
  const ref = useRef<HTMLDivElement>(null)
  const layers = useContext(FloatingLayerRegistryContext)
  const navigation = useScreenTopbarNavigation()
  const trailing = useScreenTopbarTrailing()
  useIsomorphicLayoutEffect(() => {
    const element = ref.current
    if (register && element) return () => register(element, null)
  }, [register])
  useIsomorphicLayoutEffect(() => {
    if (register && ref.current) register(ref.current, { ...props, element: ref.current, portal, layers, navigation, trailing })
  }, [register, props, portal, layers, navigation, trailing])
  if (!register || typeof document === 'undefined') return <KeepAliveBoundary active={props.active}>{props.children}</KeepAliveBoundary>
  return <div ref={ref} className="workspace-editor-slot" hidden={!props.visible} />
}
