import { createContext, useCallback, useContext, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import {
  FloatingLayerRegistryContext, FloatingPortalContainerHost, KeepAliveBoundary, ScreenTopbarNavigationContext,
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
  token: object
  layers: FloatingLayerRegistry | null
  navigation: ScreenTopbarNavigationState
  trailing: ReactNode
}

const Slots = createContext<((slot: Destination) => () => void) | null>(null)

/** A document or conversation has one editor even when both tab lists remember it. */
export function WorkspaceEditors({ children }: { children: ReactNode }) {
  const [slots, setSlots] = useState<Map<HTMLElement, Destination & { id: number }>>(() => new Map())
  const sequence = useRef(0)
  const attach = useCallback((slot: Destination) => {
    const fresh = ++sequence.current
    setSlots(prev => {
      // Replacing a plugin document in place rekeys its tab but retains its editor.
      const existing = [...prev.values()].find(entry => entry.name === slot.name)
      const id = existing?.id ?? prev.get(slot.element)?.id ?? fresh
      return new Map(prev).set(slot.element, { ...slot, id })
    })
    return () => {
      // The destination may mount one layout pass later as its keep-alive list wakes.
      queueMicrotask(() => setSlots(prev => {
        if (prev.get(slot.element)?.token !== slot.token) return prev
        const next = new Map(prev)
        next.delete(slot.element)
        return next
      }))
    }
  }, [])
  const destinations = new Map<string, Destination & { id: number }>()
  for (const slot of slots.values()) {
    const prev = destinations.get(slot.name)
    if (!prev || slot.visible || (!prev.visible && slot.active)) destinations.set(slot.name, slot)
  }
  return <Slots.Provider value={attach}>
    {children}
    {[...destinations.values()].map(slot => <Editor key={slot.id} slot={slot} />)}
  </Slots.Provider>
}

function Editor({ slot }: { slot: Destination }) {
  const [container] = useState(() => document.createElement('div'))
  const { setFocusedPanel } = useStoreActions()
  const { element, panel, navigation, trailing, layers } = slot
  useIsomorphicLayoutEffect(() => {
    container.className = 'workspace-editor'
    element.appendChild(container)
    return () => container.remove()
  }, [container, element])
  const focus = () => { if (slot.visible) setFocusedPanel(panel) }
  return createPortal(
    <ScreenTopbarNavigationContext.Provider value={navigation}>
      <ScreenTopbarTrailingContext.Provider value={trailing}>
        <FloatingLayerRegistryContext.Provider value={layers}>
          <PreviewModeContext.Provider value={panel === 'split' ? 'preview' : undefined}>
            <FloatingPortalContainerHost active={panel === 'split' && !!layers && !!element.closest('.right-stage-overlay-dialog')}>
              <div className="workspace-editor-body" onFocusCapture={focus} onPointerDownCapture={focus}>
                <KeepAliveBoundary active={slot.active}>{slot.children}</KeepAliveBoundary>
              </div>
            </FloatingPortalContainerHost>
          </PreviewModeContext.Provider>
        </FloatingLayerRegistryContext.Provider>
      </ScreenTopbarTrailingContext.Provider>
    </ScreenTopbarNavigationContext.Provider>, container)
}

export function EditorSlot(props: Slot) {
  const attach = useContext(Slots)
  const ref = useRef<HTMLDivElement>(null)
  const layers = useContext(FloatingLayerRegistryContext)
  const navigation = useScreenTopbarNavigation()
  const trailing = useScreenTopbarTrailing()
  useIsomorphicLayoutEffect(() => {
    if (attach && ref.current) return attach({ ...props, token: {}, element: ref.current, layers, navigation, trailing })
  }, [attach, props, layers, navigation, trailing])
  if (!attach || typeof document === 'undefined') return <KeepAliveBoundary active={props.active}>{props.children}</KeepAliveBoundary>
  return <div ref={ref} className="workspace-editor-slot" hidden={!props.visible} />
}
