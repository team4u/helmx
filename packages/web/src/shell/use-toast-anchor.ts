import { useIsomorphicLayoutEffect } from '@helmx/ui'

const ANCHOR_PROPERTY = '--helmx-toast-anchor-bottom'
const TOP_CONTROLS = [
  '.workspace-header', '.mobile-nav-toggle', '.sidebar-header', '.right-stage-tab-bar',
  '.pane-topbar', '.screen-header', '.screen-toolbar-bar', '.helmx-pane-toolbar', '[role="toolbar"]',
  '.workbench-artifacts-controls',
].join(', ')
// Follow shell frames and SDK slots. Conversation timelines and ordinary screen content stop here.
const LAYOUT_CONTAINERS = [
  '.helmx-main-stage', '.helmx-panes', '.helmx-primary-pane', '.helmx-right-pane',
  '.conversation-window-stage', '.screen-window-stage', '.screen-window-frame',
  '.right-stage-shell', '.right-stage-stage-slot', '.right-stage-stage-host', '.right-stage-stage-content',
  '.right-stage-body', '.right-stage-frame', '.right-stage-conv-frame', '.right-stage-target-frame', '.right-stage-wb-frame',
  '.helmx-pane', '.screen-host-toolbar-slot', '.screen-host-body', '.screen-container', '.sidebar-context',
  '.helmx-master-detail', '.helmx-master-detail-master', '.helmx-master-detail-detail', '[data-helmx-toast-layout]',
  '.helmx-workbench-view', '.workbench-surface-container', '.workbench-body', '.workbench-artifacts-body', '.workbench-plugin-body',
].join(', ')

interface ToastAnchorOptions {
  shell: HTMLElement | null
  host: HTMLElement | null
  drawerOpen: boolean
  rightOverlay: HTMLElement | null
}

export function useToastAnchor({ shell, host, drawerOpen, rightOverlay }: ToastAnchorOptions): void {
  useIsomorphicLayoutEffect(() => {
    if (shell === null || host === null) return
    const win = shell.ownerDocument.defaultView
    if (win === null) return

    let controls = new Set<Element>()
    const measure = () => {
      let bottom = 0
      for (const control of controls) {
        const rect = control.getBoundingClientRect()
        if (rect.width > 0 && rect.height > 0 && win.getComputedStyle(control).visibility !== 'hidden') {
          bottom = Math.max(bottom, rect.bottom)
        }
      }
      const value = `${bottom}px`
      if (host.style.getPropertyValue(ANCHOR_PROPERTY) !== value) host.style.setProperty(ANCHOR_PROPERTY, value)
    }

    const resize = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null
    const mutations = typeof MutationObserver === 'function' ? new MutationObserver(() => discover()) : null
    const watch = (node: Element, childList: boolean) => {
      mutations?.observe(node, { childList, attributes: true, attributeFilter: ['class', 'hidden', 'inert', 'style'] })
    }

    const collect = (container: Element, next: Set<Element>) => {
      watch(container, true)
      // UiScope is layout-transparent. Look inside the plugin's root for a direct PaneToolbar.
      const isPluginScope = container instanceof HTMLElement && container.hasAttribute('data-plugin-id') && container.style.display === 'contents'
      for (const child of container.children) {
        if (!(child instanceof HTMLElement) || child === host) continue
        if (child.matches(TOP_CONTROLS)) {
          watch(child, false)
          next.add(child)
        } else if (child.matches(LAYOUT_CONTAINERS) || isPluginScope || (child.hasAttribute('data-plugin-id') && child.style.display === 'contents')) {
          if (child.hidden || child.hasAttribute('inert') || child.style.display === 'none') watch(child, false)
          else collect(child, next)
        }
      }
    }

    const discover = () => {
      mutations?.disconnect()
      const next = new Set<Element>()
      if (drawerOpen) {
        // Radix mounts the drawer portal separately. Its direct insertion into the shell wakes this up.
        watch(shell, true)
        const drawer = shell.querySelector(':scope > .helmx-sidebar[role="dialog"]')
        if (drawer !== null) collect(drawer, next)
      } else {
        collect(rightOverlay ?? shell, next)
      }
      for (const control of controls) if (!next.has(control)) resize?.unobserve(control)
      for (const control of next) if (!controls.has(control)) resize?.observe(control, { box: 'border-box' })
      controls = next
      measure()
    }

    const onScroll = (event: Event) => {
      // A scrollable workbench can move its toolbar. Inner content scrollers cannot.
      const target = event.target
      if (target instanceof Element && [...controls].some((control) => target.contains(control))) measure()
    }
    const scrollRoot = !drawerOpen && rightOverlay !== null ? rightOverlay : shell
    const viewport = win.visualViewport
    const windowControls = (win.navigator as Navigator & { windowControlsOverlay?: EventTarget }).windowControlsOverlay
    discover()
    scrollRoot.addEventListener('scroll', onScroll, { capture: true, passive: true })
    win.addEventListener('resize', measure)
    viewport?.addEventListener('resize', measure)
    viewport?.addEventListener('scroll', measure)
    windowControls?.addEventListener('geometrychange', measure)
    return () => {
      mutations?.disconnect()
      resize?.disconnect()
      scrollRoot.removeEventListener('scroll', onScroll, true)
      win.removeEventListener('resize', measure)
      viewport?.removeEventListener('resize', measure)
      viewport?.removeEventListener('scroll', measure)
      windowControls?.removeEventListener('geometrychange', measure)
      host.style.removeProperty(ANCHOR_PROPERTY)
    }
  }, [shell, host, drawerOpen, rightOverlay])
}
