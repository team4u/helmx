/** Fullscreen zoom/pan Mermaid preview modal. */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  Badge, Button, CopyButton, IconButton, LoadingState, ModalDialog, PaneToolbar, SegmentedControl, ZoomPanStage,
} from '@helmx/ui'
import { usePluginLocale, usePluginTranslator } from '@helmx/plugin-client'
import { useMermaid } from './use-mermaid.ts'
import { prepareModalMermaidSvg } from './mermaid-svg.ts'
import { MermaidFailure } from './MermaidFailure.tsx'
import { MERMAID_COPY as C, mermaidModalStatus } from './copy.ts'

const MIN_SCALE = 0.25
const MAX_SCALE = 8
const STEP = 0.2
const clampScale = (v: number): number => Math.min(MAX_SCALE, Math.max(MIN_SCALE, Number(v.toFixed(2))))

export function MermaidPreviewModal({ code, svg, onClose }: { code: string; svg?: string | null; onClose: () => void }): ReactNode {
  const locale = usePluginLocale()
  const t = usePluginTranslator()
  const [scale, setScale] = useState(1)
  const [offset, setOffset] = useState({ x: 0, y: 0 })
  const [view, setView] = useState<'diagram' | 'source'>('diagram')
  const { svg: renderedSvg, error, retry } = useMermaid(code, undefined, svg)
  const prepared = useMemo(() => renderedSvg === undefined ? null : prepareModalMermaidSvg(renderedSvg), [renderedSvg])
  const scaleRef = useRef(scale)
  scaleRef.current = scale
  const stageContainerRef = useRef<HTMLDivElement | null>(null)
  const autoFocusedStageRef = useRef(false)

  const focusStage = (): boolean => {
    const el = stageContainerRef.current?.querySelector<HTMLElement>('.helmx-zoom-stage')
    if (!el) return false
    autoFocusedStageRef.current = true
    el.focus({ preventScroll: true })
    return true
  }

  useEffect(() => {
    if (view !== 'diagram' || prepared === null) { autoFocusedStageRef.current = false; return }
    if (!autoFocusedStageRef.current) focusStage()
  }, [view, prepared])

  const resetView = useCallback(() => { scaleRef.current = 1; setScale(1); setOffset({ x: 0, y: 0 }) }, [])
  const previousCode = useRef(code)
  useEffect(() => {
    if (previousCode.current !== code) resetView()
    previousCode.current = code
  }, [code, resetView])
  const zoomBy = useCallback((d: number) => {
    const cur = scaleRef.current
    const next = clampScale(cur + d)
    scaleRef.current = next
    const ratio = cur > 0 ? next / cur : 1
    setScale(next)
    setOffset((prev) => ({ x: Math.round(prev.x * ratio), y: Math.round(prev.y * ratio) }))
  }, [])

  return (
    <ModalDialog
      open mobilePreview onClose={onClose} size="fullscreen" flushBody
      title={t(C.previewTitle)} closeLabel={t(C.closeTitle)} className="mermaid-preview-modal"
      onOpenAutoFocus={(event) => { if (focusStage()) event.preventDefault() }}
      toolbar={
        <PaneToolbar
          surface="transparent" border="none" label={t(C.previewTitle)}
          start={
            <SegmentedControl<'diagram' | 'source'>
              size="sm" value={view} onValueChange={setView} aria-label={t(C.viewModeAria)}
              items={[{ value: 'diagram', label: t(C.viewDiagram) }, { value: 'source', label: t(C.viewSource) }]}
            />
          }
          meta={<Badge tone="neutral" mono className="tabular-nums">{Math.round(scale * 100)}%</Badge>}
          actions={
            <>
              <IconButton variant="secondary" size="sm" icon="zoom-in" onClick={() => zoomBy(STEP)} label={t(C.zoomInTitle)} />
              <IconButton variant="secondary" size="sm" icon="zoom-out" onClick={() => zoomBy(-STEP)} label={t(C.zoomOutTitle)} />
              <Button variant="secondary" size="sm" icon="rotate-ccw" onClick={resetView} title={t(C.resetTitle)} aria-label={t(C.resetTitle)}>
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
            scale={scale} onScaleChange={setScale} offset={offset} onOffsetChange={setOffset}
            minScale={MIN_SCALE} maxScale={MAX_SCALE} wheelStep={STEP} intrinsicSize={prepared.intrinsicSize}
            allowUpscale fitPadding={32} doubleTapToggleZoom enableKeyboardShortcuts
            aria-label={t(C.previewTitle)} className="mermaid-modal-stage"
          >
            <div className="mermaid-svg-layer" dangerouslySetInnerHTML={{ __html: prepared.svg }} />
          </ZoomPanStage>
        </div>
      ) : error !== undefined ? (
        <div className="mermaid-modal-status">
          <MermaidFailure message={error} retry={retry} />
        </div>
      ) : (
        <div className="mermaid-modal-status">
          <LoadingState label={mermaidModalStatus(null, locale)} />
        </div>
      )}
    </ModalDialog>
  )
}
