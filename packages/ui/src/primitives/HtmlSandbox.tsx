import { useRef } from 'react'
import { useTopOverlayContent } from './primitive-helpers.js'
import { useIsomorphicLayoutEffect } from '../use-isomorphic-layout-effect.js'
import { isRelativePage, sandboxDocument } from './html-sandbox-document.js'

export interface HtmlSandboxProps {
  html: string
  title: string
  active: boolean
  running: boolean
  onRevoke?: () => void
  /** Untrusted raw href. Resolve only against the caller's allowlist. */
  onNavigate?: (href: string) => void
  onError?: (message: string) => void
  className?: string
}

const permissions = [
  'camera', 'microphone', 'geolocation', 'display-capture', 'fullscreen', 'payment',
  'clipboard-read', 'clipboard-write', 'usb', 'serial', 'hid', 'picture-in-picture',
].map(feature => `${feature} 'none'`).join('; ')

const grants = new WeakMap<HTMLIFrameElement, () => void>()

/** Reparenting a live iframe with appendChild reloads its srcdoc synchronously. */
export function revokeHtmlScripts(root: HTMLElement) {
  for (const frame of root.querySelectorAll('iframe')) grants.get(frame)?.()
}

/** Opaque-origin browser preview. Running scripts still share browser resources. */
export function HtmlSandbox({ html, title, active, running, onRevoke, onNavigate, onError, className }: HtmlSandboxProps) {
  const host = useRef<HTMLDivElement>(null)
  const callbacks = useRef({ onNavigate, onError, onRevoke })
  useIsomorphicLayoutEffect(() => { callbacks.current = { onNavigate, onError, onRevoke } })
  const overlay = useTopOverlayContent()

  useIsomorphicLayoutEffect(() => {
    if (!active || !host.current) return
    const frame = document.createElement('iframe')
    frame.setAttribute('sandbox', 'allow-scripts')
    frame.allow = permissions
    frame.referrerPolicy = 'no-referrer'
    frame.style.cssText = 'display:block;width:100%;height:100%;border:0'
    frame.srcdoc = sandboxDocument(html, running)

    const receive = (event: MessageEvent) => {
      if (event.origin !== 'null' || !event.source || event.source !== frame.contentWindow) return
      const { type, value } = event.data ?? {}
      if (typeof value !== 'string' || !value) return
      if (type === 'navigate' && isRelativePage(value)) callbacks.current.onNavigate?.(value)
      if (type === 'error') callbacks.current.onError?.(value)
    }
    window.addEventListener('message', receive)
    host.current.appendChild(frame)
    if (running) grants.set(frame, () => {
      grants.delete(frame)
      frame.remove()
      callbacks.current.onRevoke?.()
    })
    return () => {
      grants.delete(frame)
      window.removeEventListener('message', receive)
      frame.remove()
    }
  }, [active, html, running])

  useIsomorphicLayoutEffect(() => {
    const frame = host.current?.querySelector('iframe')
    if (frame) frame.title = title
    if (frame && overlay && !overlay.contains(frame)) grants.get(frame)?.()
  }, [active, html, running, title, overlay])

  return active ? <div ref={host} className={className} style={{ width: '100%', height: '100%' }} /> : null
}
