/** Fullscreen zoom/pan Mermaid preview modal (ModalDialog, wheel zoom, pinch/drag pan via ZoomPanStage, Esc close). */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import {
  Badge,
  Button,
  Callout,
  CopyButton,
  IconButton,
  LoadingState,
  ModalDialog,
  SegmentedControl,
  ZoomPanStage,
} from '@helmx/ui'
import { usePluginContext, usePluginLocale, usePluginTranslator } from '@helmx/plugin-client'
import { renderMermaidSvg } from './mermaid-loader.ts'
import { MERMAID_COPY as C, mermaidModalStatus } from './copy.ts'

const MIN_SCALE = 0.2
const MAX_SCALE = 4
const STEP = 0.2
const clampScale = (v: number): number => Math.min(MAX_SCALE, Math.max(MIN_SCALE, Number(v.toFixed(2))))

export function MermaidPreviewModal({ code, svg, onClose }: { code: string; svg?: string | null; onClose: () => void }): ReactNode {
  const { theme } = usePluginContext()
  const locale = usePluginLocale()
  const t = usePluginTranslator()
  const [scale, setScale] = useState(1)
  const [offset, setOffset] = useState({ x: 0, y: 0 })
  const [view, setView] = useState<'diagram' | 'source'>('diagram')
  const [renderedSvg, setRenderedSvg] = useState<string | null>(svg ?? null)
  const [error, setError] = useState<string | null>(null)
  const [retryCount, setRetryCount] = useState(0)

  const seqRef = useRef(0)
  const lastRef = useRef({ theme, code, retryCount })

  useEffect(() => {
    if (svg) { seqRef.current += 1; setRenderedSvg(svg); setError(null) }
  }, [svg])

  useEffect(() => {
    const prev = lastRef.current
    const changed = prev.theme !== theme || prev.code !== code || prev.retryCount !== retryCount
    lastRef.current = { theme, code, retryCount }
    if (svg && !changed) return
    if (changed) { setRenderedSvg(null); setError(null) }
    let cancelled = false
    const seq = ++seqRef.current
    const stale = (): boolean => cancelled || seqRef.current !== seq
    void (async () => {
      try {
        const id = `helmx-mermaid-modal-${theme}-${seq}-${Math.random().toString(36).slice(2, 8)}`
        const out = await renderMermaidSvg({ theme, id, code, isStale: stale })
        if (!stale()) { setRenderedSvg(out); setError(null) }
      } catch (err) {
        if (!stale()) { setRenderedSvg(null); setError(err instanceof Error ? err.message : String(err)) }
      }
    })()
    return () => { cancelled = true }
  }, [code, svg, theme, retryCount])

  const resetView = useCallback(() => { setScale(1); setOffset({ x: 0, y: 0 }) }, [])
  const zoomBy = useCallback((d: number) => setScale((s) => clampScale(s + d)), [])

  return (
    <ModalDialog
      open
      onClose={onClose}
      size="fullscreen"
      flushBody
      title={t(C.previewTitle)}
      closeLabel={t(C.closeTitle)}
      className="mermaid-preview-modal"
      headerActions={
        <div className="mermaid-modal-actions">
          <Badge tone="neutral" mono className="tabular-nums">{Math.round(scale * 100)}%</Badge>
          <IconButton variant="secondary" size="sm" icon="zoom-in" onClick={() => zoomBy(STEP)} label={t(C.zoomInTitle)} />
          <IconButton variant="secondary" size="sm" icon="zoom-out" onClick={() => zoomBy(-STEP)} label={t(C.zoomOutTitle)} />
          <Button variant="secondary" size="sm" onClick={resetView} title={t(C.resetTitle)}>{t(C.reset)}</Button>
          <SegmentedControl<'diagram' | 'source'>
            size="sm"
            value={view}
            onValueChange={(v) => setView(v)}
            aria-label={t(C.viewModeAria)}
            items={[
              { value: 'diagram', label: t(C.viewDiagram) },
              { value: 'source', label: t(C.viewSource) },
            ]}
          />
          <CopyButton text={code} label={t(C.copySource)} className="btn btn-secondary btn-sm" />
        </div>
      }
    >
      {view === 'source' ? (
        <pre className="code-block-pre selectable mermaid-source-pre"><code>{code}</code></pre>
      ) : renderedSvg !== null ? (
        <ZoomPanStage
          scale={scale}
          onScaleChange={setScale}
          offset={offset}
          onOffsetChange={setOffset}
          minScale={MIN_SCALE}
          maxScale={MAX_SCALE}
          wheelStep={STEP}
          align="top"
          enableKeyboardShortcuts
          className="mermaid-modal-stage"
          planeClassName="mermaid-transform-plane"
        >
          <div className="mermaid-svg-layer" dangerouslySetInnerHTML={{ __html: renderedSvg }} />
        </ZoomPanStage>
      ) : error !== null ? (
        <div className="mermaid-modal-status">
          <Callout tone="err" title={t(C.renderFailed)}>
            <div className="mermaid-error-body">
              <span className="selectable">{error}</span>
              <div className="mermaid-error-actions">
                <Button variant="secondary" size="sm" icon="refresh-cw" onClick={() => { setError(null); setRenderedSvg(null); setRetryCount((n) => n + 1) }}>
                  {t(C.retry)}
                </Button>
              </div>
            </div>
          </Callout>
        </div>
      ) : (
        <div className="mermaid-modal-status">
          <LoadingState label={mermaidModalStatus(null, locale)} />
        </div>
      )}
    </ModalDialog>
  )
}
