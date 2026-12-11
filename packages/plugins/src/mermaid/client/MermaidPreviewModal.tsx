/** Fullscreen zoom/pan Mermaid preview modal (ModalDialog, crisp layout-scaled vector ZoomPanStage, centered fit-window default, Esc close). */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  Badge,
  Button,
  Callout,
  CopyButton,
  IconButton,
  LoadingState,
  ModalDialog,
  PaneToolbar,
  SegmentedControl,
  ZoomPanStage,
} from '@helmx/ui'
import { usePluginContext, usePluginLocale, usePluginTranslator } from '@helmx/plugin-client'
import { renderMermaidSvg } from './mermaid-loader.ts'
import { prepareModalMermaidSvg } from './mermaid-svg.ts'
import { MERMAID_COPY as C, mermaidModalStatus } from './copy.ts'

const MIN_SCALE = 0.25
const MAX_SCALE = 8
const STEP = 0.2
const FIT_PADDING = 32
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
  const scaleRef = useRef(scale)
  scaleRef.current = scale
  const stageContainerRef = useRef<HTMLDivElement | null>(null)
  const autoFocusedStageRef = useRef(false)

  useEffect(() => {
    if (svg) { seqRef.current += 1; setRenderedSvg(svg); setError(null) }
  }, [svg])

  useEffect(() => {
    const prev = lastRef.current
    const codeChanged = prev.code !== code
    const changed = prev.theme !== theme || codeChanged || prev.retryCount !== retryCount
    lastRef.current = { theme, code, retryCount }
    if (codeChanged) {
      setScale(1)
      setOffset({ x: 0, y: 0 })
    }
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

  const prepared = useMemo(
    () => (renderedSvg !== null ? prepareModalMermaidSvg(renderedSvg) : null),
    [renderedSvg],
  )

  useEffect(() => {
    if (view !== 'diagram' || prepared === null) {
      autoFocusedStageRef.current = false
      return
    }
    if (autoFocusedStageRef.current) return
    const stageEl = stageContainerRef.current?.querySelector<HTMLElement>('.helmx-zoom-stage')
    if (stageEl) {
      autoFocusedStageRef.current = true
      stageEl.focus({ preventScroll: true })
    }
  }, [view, prepared])

  const resetView = useCallback(() => {
    scaleRef.current = 1
    setScale(1)
    setOffset({ x: 0, y: 0 })
  }, [])
  const zoomBy = useCallback((d: number) => {
    const cur = scaleRef.current
    const next = clampScale(cur + d)
    scaleRef.current = next
    const ratio = cur > 0 ? next / cur : 1
    setScale(next)
    setOffset((prev) => ({
      x: Math.round(prev.x * ratio),
      y: Math.round(prev.y * ratio),
    }))
  }, [])

  return (
    <ModalDialog
      open
      dockable
      onClose={onClose}
      size="fullscreen"
      flushBody
      title={t(C.previewTitle)}
      closeLabel={t(C.closeTitle)}
      className="mermaid-preview-modal"
      onOpenAutoFocus={(event) => {
        const stageEl = stageContainerRef.current?.querySelector<HTMLElement>('.helmx-zoom-stage')
        if (stageEl) {
          event.preventDefault()
          autoFocusedStageRef.current = true
          stageEl.focus({ preventScroll: true })
        }
      }}
      toolbar={
        <PaneToolbar
          surface="transparent"
          border="none"
          label={t(C.previewTitle)}
          start={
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
          }
          meta={
            <Badge tone="neutral" mono className="tabular-nums">
              {Math.round(scale * 100)}%
            </Badge>
          }
          actions={
            <>
              <IconButton variant="secondary" size="sm" icon="zoom-in" onClick={() => zoomBy(STEP)} label={t(C.zoomInTitle)} />
              <IconButton variant="secondary" size="sm" icon="zoom-out" onClick={() => zoomBy(-STEP)} label={t(C.zoomOutTitle)} />
              <Button
                variant="secondary"
                size="sm"
                icon="rotate-ccw"
                onClick={resetView}
                title={t(C.resetTitle)}
                aria-label={t(C.resetTitle)}
              >
                <span className="pane-action-label">{t(C.reset)}</span>
              </Button>
              <CopyButton text={code} label={t(C.copySource)} responsiveLabel className="btn btn-secondary btn-sm" />
            </>
          }
        />
      }
    >
      {view === 'source' ? (
        <pre className="code-block-pre selectable mermaid-source-pre"><code>{code}</code></pre>
      ) : prepared !== null ? (
        <div ref={stageContainerRef} className="flex-col flex-1 min-h-0">
          <ZoomPanStage
            scale={scale}
            onScaleChange={setScale}
            offset={offset}
            onOffsetChange={setOffset}
            minScale={MIN_SCALE}
            maxScale={MAX_SCALE}
            wheelStep={STEP}
            intrinsicSize={prepared.intrinsicSize}
            allowUpscale
            fitPadding={FIT_PADDING}
            doubleTapToggleZoom
            enableKeyboardShortcuts
            aria-label={t(C.previewTitle)}
            className="mermaid-modal-stage"
          >
            <div className="mermaid-svg-layer" dangerouslySetInnerHTML={{ __html: prepared.svg }} />
          </ZoomPanStage>
        </div>
      ) : error !== null ? (
        <div className="mermaid-modal-status">
          <Callout tone="err" title={t(C.renderFailed)}>
            <div className="mermaid-error-body flex-col gap-2">
              <span className="selectable">{error}</span>
              <div className="flex-row-md">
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
