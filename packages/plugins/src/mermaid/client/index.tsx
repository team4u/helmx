/** builtin:mermaid client component: on-demand ```mermaid code-block rendering with lazy fullscreen modal. */
import { useEffect, useRef, useState, type ComponentType, type ReactNode } from 'react'
import { Button, Callout, CopyButton, IconButton, LoadingState } from '@helmx/ui'
import { usePluginContext, usePluginTranslator } from '@helmx/plugin-client'
import type { MarkdownCodeBlockProps } from '@helmx/protocol/browser'
import { getCachedMermaidSvg, renderMermaidPreview, retainMermaidFrame } from './mermaid-preview-render.ts'
import { MERMAID_COPY as C } from './copy.ts'
import './styles.css'

type ModalComponent = ComponentType<{ code: string; onClose: () => void }>

let cachedModal: ModalComponent | null = null

function LazyMermaidPreviewModal({ code, onClose }: { code: string; onClose: () => void }): ReactNode {
  const t = usePluginTranslator()
  const [Modal, setModal] = useState<ModalComponent | null>(() => cachedModal)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    if (Modal !== null) return
    let active = true
    setLoadError(null)
    void import('./MermaidPreviewModal.tsx')
      .then((mod) => {
        if (!active) return
        cachedModal = mod.MermaidPreviewModal as ModalComponent
        setModal(() => cachedModal)
      })
      .catch((err: unknown) => { if (active) setLoadError(err instanceof Error ? err.message : String(err)) })
    return () => { active = false }
  }, [Modal, attempt])

  if (Modal !== null) return <Modal code={code} onClose={onClose} />
  if (loadError !== null) {
    return (
      <Callout tone="err" title={t(C.renderFailed)}>
        <div className="mermaid-error-body flex-col gap-2">
          <span className="selectable">{loadError}</span>
          <div className="flex-row-md">
            <Button variant="secondary" size="sm" icon="refresh-cw" onClick={() => setAttempt((n) => n + 1)}>{t(C.retry)}</Button>
          </div>
        </div>
      </Callout>
    )
  }
  return <LoadingState label={t(C.rendering)} />
}

export function MermaidCodeBlock({ code, chrome = 'standalone' }: MarkdownCodeBlockProps): ReactNode {
  const { theme } = usePluginContext()
  const t = usePluginTranslator()
  const [id] = useState(() => `helmx-mermaid-${Math.random().toString(36).slice(2)}`)
  const [svg, setSvg] = useState<string | null>(() => getCachedMermaidSvg(theme, code, id))
  const [error, setError] = useState<string | null>(null)
  const [zoomOpen, setZoomOpen] = useState(false)
  const [retryCount, setRetryCount] = useState(0)
  const seqRef = useRef(0)
  const aliveRef = useRef(true)
  const prevRef = useRef({ code, retryCount })
  const bodyRef = useRef<HTMLDivElement | null>(null)
  const visible = useRef(false)

  useEffect(retainMermaidFrame, [])
  useEffect(() => {
    const body = bodyRef.current
    if (body === null || typeof IntersectionObserver !== 'function') { visible.current = true; return }
    const observer = new IntersectionObserver(([entry]) => { visible.current = entry?.isIntersecting === true })
    observer.observe(body)
    return () => { observer.disconnect(); visible.current = false }
  }, [])

  useEffect(() => {
    aliveRef.current = true
    const seq = ++seqRef.current
    const isStale = (): boolean => !aliveRef.current || seqRef.current !== seq
    const codeChanged = prevRef.current.code !== code
    const retryRequested = prevRef.current.retryCount !== retryCount
    prevRef.current = { code, retryCount }

    const cached = getCachedMermaidSvg(theme, code, id)
    if (cached !== null) {
      setSvg(cached)
      setError(null)
      return () => { aliveRef.current = false }
    }
    if (codeChanged || retryRequested) setSvg(null)
    setError(null)

    const timer = setTimeout(() => {
      void (async () => {
        try {
          const rendered = await renderMermaidPreview({ theme, id, code, isStale, isVisible: () => visible.current })
          if (isStale()) return
          setSvg(rendered)
          setError(null)
        } catch (err) {
          if (!isStale()) { setError(err instanceof Error ? err.message : String(err)); setSvg(null) }
        }
      })()
    }, codeChanged ? 250 : 0)
    return () => { aliveRef.current = false; clearTimeout(timer) }
  }, [code, id, theme, retryCount])

  const diagramBody = (
    <div ref={bodyRef} className="mermaid-body selectable" data-swipe-ignore="">
      {svg !== null ? (
        <div className="mermaid-svg-host" dangerouslySetInnerHTML={{ __html: svg }} />
      ) : error !== null ? (
        <Callout tone="err" title={t(C.renderFailed)}>
          <div className="mermaid-error-body flex-col gap-2">
            <span className="selectable">{error}</span>
            <div className="flex-row-md">
              <Button variant="secondary" size="sm" icon="refresh-cw" onClick={() => { setError(null); setSvg(null); setRetryCount((n) => n + 1) }}>
                {t(C.retry)}
              </Button>
            </div>
            <pre className="code-block-pre code-block-pre-flush selectable"><code>{code}</code></pre>
          </div>
        </Callout>
      ) : (
        <div className="mermaid-placeholder">
          <LoadingState label={t(C.rendering)} />
          <pre className="code-block-pre code-block-pre-flush selectable mermaid-source-dim"><code>{code}</code></pre>
        </div>
      )}
    </div>
  )
  const modal = zoomOpen && <LazyMermaidPreviewModal code={code} onClose={() => setZoomOpen(false)} />

  if (chrome === 'embedded') {
    return (
      <div className="mermaid-embedded">
        <div className="mermaid-embedded-actions">
          <IconButton variant="secondary" size="xs" icon="maximize" label={t(C.zoomIn)} onClick={() => setZoomOpen(true)} />
        </div>
        {diagramBody}
        {modal}
      </div>
    )
  }
  return (
    <div className="code-block-wrap">
      <div className="code-block-header">
        <span>mermaid</span>
        <span className="code-block-header-actions">
          <Button variant="ghost" size="sm" icon="maximize" onClick={() => setZoomOpen(true)} title={t(C.zoomIn)}>{t(C.zoomIn)}</Button>
          <CopyButton text={code} label={t(C.copySource)} />
        </span>
      </div>
      {diagramBody}
      {modal}
    </div>
  )
}
