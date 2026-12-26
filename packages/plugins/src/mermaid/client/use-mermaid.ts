import { useEffect, useRef, useState, type RefObject } from 'react'
import { usePluginContext } from '@helmx/plugin-client'
import { getCachedMermaidSvg, renderMermaidPreview, retainMermaidFrame } from './mermaid-preview-render.ts'

type Diagram = { svg?: string; error?: string }

/** The modal is always visible. Inline edits debounce and retain the old diagram during theme changes. */
export function useMermaid(code: string | null, body?: RefObject<HTMLDivElement | null>, supplied?: string | null) {
  const { theme } = usePluginContext()
  const [id] = useState(() => `helmx-mermaid-${body ? '' : 'modal-'}${Math.random().toString(36).slice(2)}`)
  const [attempt, setAttempt] = useState(0)
  const [diagram, setDiagram] = useState<Diagram>(() => ({
    svg: supplied ?? (code === null ? undefined : getCachedMermaidSvg(theme, code, id) ?? undefined),
  }))
  const previous = useRef({ code, theme, attempt })
  const visible = useRef(!body)
  const enabled = code !== null
  useEffect(() => {
    if (!enabled) return
    const release = retainMermaidFrame()
    const el = body?.current
    if (!el || typeof IntersectionObserver !== 'function') {
      visible.current = true
      return release
    }
    const observer = new IntersectionObserver(([entry]) => { visible.current = !!entry?.isIntersecting })
    observer.observe(el)
    return () => { observer.disconnect(); visible.current = false; release() }
  }, [enabled, body])
  useEffect(() => {
    const prev = previous.current
    previous.current = { code, theme, attempt }
    if (code === null) return setDiagram({})
    const changed = prev.code !== code
    const seed = supplied && !changed && prev.theme === theme && prev.attempt === attempt ? supplied : undefined
    const cached = seed ?? getCachedMermaidSvg(theme, code, id)
    if (cached !== null) {
      setDiagram(old => old.svg === cached ? old : { svg: cached })
      return
    }
    setDiagram(old => old.error !== undefined || (old.svg && (!body || changed)) ? {} : old)
    let stale = false
    const render = () => renderMermaidPreview({ theme, code, id, isStale: () => stale, isVisible: () => visible.current }).then(
      svg => { if (!stale) setDiagram({ svg }) },
      error => { if (!stale) setDiagram({ error: error instanceof Error ? error.message : String(error) }) },
    )
    const timer = body ? setTimeout(render, changed && prev.code !== null ? 250 : 0) : undefined
    if (!body) void render()
    return () => { stale = true; clearTimeout(timer) }
  }, [attempt, body, code, id, supplied, theme])
  return { ...diagram, retry: () => { setDiagram({}); setAttempt(n => n + 1) } }
}
