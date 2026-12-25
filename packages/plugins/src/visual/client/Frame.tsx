import { useEffect, useRef, useState } from 'react'
import { usePluginContext, usePluginTranslator } from '@helmx/plugin-client'
import { cardDocument, cardHeight, themeCss } from './document.ts'
import type { CleanCard } from '../sanitize.js'
import { copy } from './copy.ts'

export function Frame({ card, expanded = false, onFailure }: { card: CleanCard; expanded?: boolean; onFailure: () => void }) {
  const { theme } = usePluginContext()
  const t = usePluginTranslator()
  const title = t(copy.preview)
  const host = useRef<HTMLDivElement>(null)
  const [height, setHeight] = useState(96)
  const [visible, setVisible] = useState(expanded || typeof IntersectionObserver !== 'function')
  const [css, setCss] = useState('')

  useEffect(() => {
    if (expanded || !host.current || typeof IntersectionObserver !== 'function') return
    const observer = new IntersectionObserver(([entry]) => setVisible(!!entry?.isIntersecting), { rootMargin: '600px' })
    observer.observe(host.current)
    return () => observer.disconnect()
  }, [expanded])

  useEffect(() => {
    if (!visible) return
    const update = () => setCss(themeCss(theme))
    update()
    const observer = new MutationObserver(update)
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'data-font-size'] })
    window.addEventListener('resize', update)
    return () => { observer.disconnect(); window.removeEventListener('resize', update) }
  }, [theme, visible])

  useEffect(() => {
    if (!visible || !host.current || !css) return
    const frame = document.createElement('iframe')
    frame.title = title
    frame.referrerPolicy = 'no-referrer'
    frame.setAttribute('sandbox', expanded ? '' : 'allow-scripts')
    const channel = expanded ? null : new MessageChannel()
    const url = URL.createObjectURL(new Blob([cardDocument(card, css, expanded ? 'expanded' : 'inline')], { type: 'text/html' }))
    const timeout = setTimeout(onFailure, 10_000)
    frame.onerror = onFailure
    frame.onload = () => {
      if (!channel) { clearTimeout(timeout); return }
      channel.port1.onmessage = ({ data }: MessageEvent<unknown>) => {
        const next = cardHeight(data)
        if (next === undefined) return
        clearTimeout(timeout)
        setHeight(next)
      }
      // An opaque sandbox has no target origin. Transfer exactly once to this frame's WindowProxy.
      frame.contentWindow?.postMessage('measure', '*', [channel.port2])
      frame.onload = null
    }
    frame.src = url
    host.current.appendChild(frame)
    return () => {
      clearTimeout(timeout)
      channel?.port1.close()
      channel?.port2.close()
      frame.onload = frame.onerror = null
      frame.remove()
      URL.revokeObjectURL(url)
    }
  }, [card, css, expanded, onFailure, title, visible])
  return <div ref={host} className="visual-frame" style={expanded ? undefined : { height }} />
}
