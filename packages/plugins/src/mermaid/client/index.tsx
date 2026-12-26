/** builtin:mermaid client component: on-demand ```mermaid code-block rendering with lazy fullscreen modal. */
import { lazy, Suspense, useEffect, useRef, useState, type ReactNode } from 'react'
import { Button, CopyButton, IconButton, LoadingState, ViewBoundary } from '@helmx/ui'
import { usePluginTranslator } from '@helmx/plugin-client'
import type { MarkdownCodeBlockProps } from '@helmx/protocol/browser'
import { useMermaid } from './use-mermaid.ts'
import { MermaidFailure } from './MermaidFailure.tsx'
import { MERMAID_COPY as C } from './copy.ts'
import './styles.css'

// A rejected lazy import stays rejected. Only an explicit retry creates a fresh loader.
const loadModal = () => lazy(async () => ({ default: (await import('./MermaidPreviewModal.tsx')).MermaidPreviewModal }))

function LazyMermaidPreviewModal(props: { code: string; onClose: () => void }) {
  const t = usePluginTranslator()
  const [Modal, setModal] = useState(loadModal)
  return <ViewBoundary renderError={({ message, retry }) => (
    <MermaidFailure message={message} retry={() => { setModal(loadModal()); retry() }} />
  )}>
    <Suspense fallback={<LoadingState label={t(C.rendering)} />}><Modal {...props} /></Suspense>
  </ViewBoundary>
}

export function MermaidCodeBlock({ code, chrome = 'standalone', streaming, interrupted }: MarkdownCodeBlockProps): ReactNode {
  const t = usePluginTranslator()
  const canRender = !streaming && !interrupted
  const [zoomOpen, setZoomOpen] = useState(false)
  const bodyRef = useRef<HTMLDivElement>(null)
  const { svg, error, retry } = useMermaid(canRender ? code : null, bodyRef)
  useEffect(() => { if (!canRender) setZoomOpen(false) }, [canRender])

  const diagramBody = (
    <div ref={bodyRef} className="mermaid-body selectable" data-swipe-ignore="">
      {streaming ? (
        <LoadingState label={t(C.generating)} />
      ) : interrupted ? (
        <>
          <div className="mermaid-interrupted" role="status">{t(C.interrupted)}</div>
          <pre tabIndex={0} className="code-block-pre code-block-pre-flush selectable"><code>{code}</code></pre>
        </>
      ) : svg !== undefined ? (
        <div className="mermaid-svg-host" dangerouslySetInnerHTML={{ __html: svg }} />
      ) : error !== undefined ? (
        <MermaidFailure message={error} retry={retry}>
          <pre className="code-block-pre code-block-pre-flush selectable"><code>{code}</code></pre>
        </MermaidFailure>
      ) : (
        <LoadingState label={t(C.rendering)} />
      )}
    </div>
  )
  const modal = canRender && zoomOpen && <LazyMermaidPreviewModal code={code} onClose={() => setZoomOpen(false)} />

  const embedded = chrome === 'embedded'
  const zoom = () => setZoomOpen(true)
  return (
    <div className={embedded ? 'mermaid-embedded' : 'code-block-wrap'}>
      {embedded ? canRender && (
        <div className="mermaid-embedded-actions">
          <IconButton variant="secondary" size="xs" icon="maximize" label={t(C.zoomIn)} onClick={zoom} />
        </div>
      ) : (
        <div className="code-block-header">
          <span>mermaid</span>
          {!streaming && <span className="code-block-header-actions">
            {canRender && <Button variant="ghost" size="sm" icon="maximize" onClick={zoom} title={t(C.zoomIn)}>{t(C.zoomIn)}</Button>}
            <CopyButton text={code} label={t(C.copySource)} />
          </span>}
        </div>
      )}
      {diagramBody}
      {modal}
    </div>
  )
}
