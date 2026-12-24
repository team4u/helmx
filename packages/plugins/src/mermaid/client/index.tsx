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

export function MermaidCodeBlock({ code, chrome = 'standalone', streaming, interrupted }: MarkdownCodeBlockProps): ReactNode {
  const { theme } = usePluginContext()
  const t = usePluginTranslator()
  const canRender = !streaming && !interrupted
  const renderCode = canRender ? code : null
  const [id] = useState(() => `helmx-mermaid-${Math.random().toString(36).slice(2)}`)
  const [svg, setSvg] = useState<string | null>(() => renderCode === null ? null : getCachedMermaidSvg(theme, renderCode, id))
  const [error, setError] = useState<string | null>(null)
  const [zoomOpen, setZoomOpen] = useState(false)
  const [retryCount, setRetryCount] = useState(0)
  const previousCode = useRef(renderCode)
  const bodyRef = useRef<HTMLDivElement | null>(null)
  const visible = useRef(false)

  useEffect(() => canRender ? retainMermaidFrame() : undefined, [canRender])
  useEffect(() => {
    if (!canRender) return
    const body = bodyRef.current
    if (body === null || typeof IntersectionObserver !== 'function') { visible.current = true; return }
    const observer = new IntersectionObserver(([entry]) => { visible.current = entry?.isIntersecting === true })
    observer.observe(body)
    return () => { observer.disconnect(); visible.current = false }
  }, [canRender])

  useEffect(() => {
    const codeChanged = previousCode.current !== null && previousCode.current !== renderCode
    previousCode.current = renderCode
    if (renderCode === null) {
      setSvg(null)
      setError(null)
      setZoomOpen(false)
      return
    }

    const cached = getCachedMermaidSvg(theme, renderCode, id)
    setError(null)
    if (cached !== null || codeChanged) setSvg(cached)
    if (cached !== null) return

    let active = true
    const timer = setTimeout(() => {
      void (async () => {
        try {
          const rendered = await renderMermaidPreview({ theme, id, code: renderCode, isStale: () => !active, isVisible: () => visible.current })
          if (active) setSvg(rendered)
        } catch (err) {
          if (active) { setError(err instanceof Error ? err.message : String(err)); setSvg(null) }
        }
      })()
    }, codeChanged ? 250 : 0)
    return () => { active = false; clearTimeout(timer) }
  }, [renderCode, id, theme, retryCount])

  const diagramBody = (
    <div ref={bodyRef} className="mermaid-body selectable" data-swipe-ignore="">
      {streaming ? (
        <LoadingState label={t(C.generating)} />
      ) : interrupted ? (
        <>
          <div className="mermaid-interrupted" role="status">{t(C.interrupted)}</div>
          <pre tabIndex={0} className="code-block-pre code-block-pre-flush selectable"><code>{code}</code></pre>
        </>
      ) : svg !== null ? (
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
        <LoadingState label={t(C.rendering)} />
      )}
    </div>
  )
  const modal = canRender && zoomOpen && <LazyMermaidPreviewModal code={code} onClose={() => setZoomOpen(false)} />

  if (chrome === 'embedded') {
    return (
      <div className="mermaid-embedded">
        {canRender && (
          <div className="mermaid-embedded-actions">
            <IconButton variant="secondary" size="xs" icon="maximize" label={t(C.zoomIn)} onClick={() => setZoomOpen(true)} />
          </div>
        )}
        {diagramBody}
        {modal}
      </div>
    )
  }
  return (
    <div className="code-block-wrap">
      <div className="code-block-header">
        <span>mermaid</span>
        {!streaming && (
          <span className="code-block-header-actions">
            {canRender && <Button variant="ghost" size="sm" icon="maximize" onClick={() => setZoomOpen(true)} title={t(C.zoomIn)}>{t(C.zoomIn)}</Button>}
            <CopyButton text={code} label={t(C.copySource)} />
          </span>
        )}
      </div>
      {diagramBody}
      {modal}
    </div>
  )
}
