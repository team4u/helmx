import { useCallback, useMemo, useRef, useState } from 'react'
import { CodeBlockView, PresentedCard, usePluginContext, usePluginTranslator } from '@helmx/plugin-client'
import type { MarkdownCodeBlockProps, ToolViewProps, WorkbenchPanelProps } from '@helmx/protocol/browser'
import {
  CardSurface, ConfirmDialog, CopyButton, DropdownMenu, EmptyState, IconButton, ModalDialog, PointDropdownMenu, useContextMenuTrigger,
  PaneToolbar, Select, ZoomPanStage, copyToClipboard,
} from '@helmx/ui'
import { copy as C } from './copy.ts'
import { downloadCard } from './document.ts'
import { Drawing, DrawingPreview } from './Drawing.tsx'
import { Frame } from './Frame.tsx'
import { HtmlPreview } from './HtmlPreview.tsx'
import { newPin, parsePins, usePins } from './pins.ts'
import { inspectHtmlPreview } from '../html-preview.js'
import { VisualError, isVisualLanguage, presentationLanguages, type PresentationSource } from '../policy.js'
import { inspectCard } from '../sanitize.js'
import './styles.css'

type Detail = Pick<ToolViewProps, 'detail'>

function Source({ code }: { code: string }) {
  return <pre className="visual-source selectable" tabIndex={0}><code>{code}</code></pre>
}

// Only use complete, plain-text headings. Never parse streaming markup in a browser document.
function pendingTitle(code: string) {
  const prefix = code.slice(0, 8192)
  const heading = /<(title|h[1-6]|figcaption)\b[^>]*>([^<>]{1,160})<\/\1>/i.exec(prefix)?.[2]
  const label = /\saria-label\s*=\s*(["'])([^"'<>]{1,160})\1/i.exec(prefix)?.[2]
  return (heading ?? label)?.trim()
}

export function VisualCodeBlock({ language, code, conversationId, streaming, interrupted, readOnlyPreview, detail }: MarkdownCodeBlockProps & Detail) {
  const t = usePluginTranslator()
  const format = language.toLowerCase()
  if (!isVisualLanguage(format)) return <Source code={code} />
  if (streaming) {
    const label = { visual: C.generating, svg: C.generatingSvg, 'html-preview': C.generatingHtml }[format]
    return <CodeBlockView.Pending label={t(label)} title={pendingTitle(code)} />
  }
  const block = { language: format, code, conversationId, readOnlyPreview } as const
  if (interrupted) return <CodeBlockView.Failure {...block} summary={t(C.interrupted)} diagnostic="unclosed_fence" />
  return <CodeBlockView.Boundary {...block} key={`${conversationId}:${format}:${!!readOnlyPreview}:${code}`}>
    <Card {...block} detail={detail} />
  </CodeBlockView.Boundary>
}

function Card({ language, code, conversationId, readOnlyPreview, panel, detail }: PresentationSource & Detail & {
  conversationId?: number; readOnlyPreview?: boolean; panel?: boolean
}) {
  const ctx = usePluginContext()
  const t = usePluginTranslator()
  const canPin = !readOnlyPreview && !panel && conversationId !== undefined
  const [pins, setPins] = usePins(canPin ? conversationId : undefined)
  const { card, layout } = useMemo(() => language === 'html-preview'
    ? { card: inspectHtmlPreview(code), layout: { warnings: [] } }
    : inspectCard({ language, code }), [language, code])
  const [failed, setFailed] = useState<typeof card>()
  const [view, setView] = useState<'source' | 'expanded' | 'layout' | null>(null)
  const onFailure = useCallback(() => { setFailed(card); setView(null) }, [card])
  const trigger = useRef<HTMLButtonElement>(null)
  const contextMenu = useContextMenuTrigger({ returnFocusSelector: '.visual-more', disabled: view !== null })
  const block = { language, code, conversationId, readOnlyPreview }
  if (card instanceof VisualError) {
    return <CodeBlockView.Failure {...block} summary={t(C[card.issue])}
      diagnostic={[card.line && `L${card.line}:${card.column}`, card.code, t(C[card.issue]), card.detail, card.hint].filter(Boolean).join(' · ')} />
  }
  const demo = card.language === 'html-preview'
  const title = card.title || t(demo ? C.demo : C.preview)
  const existing = pins.find((p) => p.language === language && p.code === code)
  function pin() {
    const entry = existing ?? newPin({ language, code }, title)
    if (!existing) {
      const next = parsePins([entry, ...pins])
      if (!next) { ctx.notify(t(C.full), 'warning'); return }
      setPins(next)
    }
    ctx.openWorkbench('visual-cards', { entryId: entry.id })
  }
  const items = (
    <>
      <DropdownMenu.Item icon="maximize" onSelect={() => setView('expanded')}>{t(C.expand)}</DropdownMenu.Item>
      {!demo && !readOnlyPreview && <DropdownMenu.Item icon="layout" onSelect={() => setView('layout')}>{t({ en: 'Check layout', 'zh-CN': '检查布局' })}</DropdownMenu.Item>}
      {canPin && <DropdownMenu.Item icon="pin" onSelect={pin}>{t(existing ? C.open : C.pin)}</DropdownMenu.Item>}
      <DropdownMenu.Item icon="code" onSelect={() => setView('source')}>{t(C.source)}</DropdownMenu.Item>
      <DropdownMenu.Item icon="copy" onSelect={() => {
        void copyToClipboard(code).then((ok) => ctx.notify(t(ok ? C.copied : C.copyError), ok ? 'success' : 'error'))
      }}>{t(C.copy)}</DropdownMenu.Item>
      {!readOnlyPreview && <DropdownMenu.Item icon="download" onSelect={() => {
        try { downloadCard(card, ctx.theme) } catch { ctx.notify(t(C.downloadError), 'error') }
      }}>{demo ? t(C.downloadHtml) : `${t(C.download)} ${language === 'svg' ? 'SVG' : 'HTML'}`}</DropdownMenu.Item>}
      {detail && <DropdownMenu.Item icon="info" onSelect={() => { if (trigger.current) detail.onOpen(trigger.current) }}>{detail.label}</DropdownMenu.Item>}
    </>
  )
  const menu = (
    <DropdownMenu>
      <DropdownMenu.Trigger asChild>
        <IconButton ref={trigger} className="visual-more" size="sm" icon="more-horizontal" label={t(C.more)} />
      </DropdownMenu.Trigger>
      <DropdownMenu.Content portalled aria-label={t(C.more)}>{items}</DropdownMenu.Content>
    </DropdownMenu>
  )
  return (
    <CardSurface className="visual-card" actions={demo ? undefined : menu}
      data-swipe-ignore="true" {...contextMenu.triggerProps}>
      <PointDropdownMenu {...contextMenu.menuProps} aria-label={t(C.more)}>{items}</PointDropdownMenu>
      {demo ? (
        <HtmlPreview code={code} title={title} inlineMenu={menu} readOnlyPreview={readOnlyPreview} covered={view !== null} />
      ) : failed === card ? (
        <CodeBlockView.Failure {...block} summary={t(C.failed)} diagnostic={`frame_load_failed · ${t(C.failed)}`}
          retry={() => setFailed(undefined)} />
      ) : <Drawing card={card} layout={layout} onFailure={onFailure} />}
      {!demo && view === 'layout' && <DrawingPreview card={card} layout={layout} source={{ language: card.language, code, conversationId }} onClose={() => setView(null)} />}
      {(view === 'expanded' || view === 'source') && (
        <ModalDialog open dockable onClose={() => setView(null)} title={view === 'source' ? t(C.source) : title}
          size={view === 'source' ? 'lg' : 'fullscreen'} fullscreenOnMobile flushBody
          headerActions={<CopyButton text={code} label={t(C.copy)} responsiveLabel />}>
          {view === 'source' ? <Source code={code} /> : demo ? (
            <HtmlPreview code={code} title={title} readOnlyPreview={readOnlyPreview} />
          ) : card.size ? (
            <ZoomPanStage intrinsicSize={card.size} aria-label={title} allowUpscale maxUpscale={Infinity} doubleTapToggleZoom showControls>
              <Frame card={card} expanded onFailure={onFailure} />
            </ZoomPanStage>
          ) : <Frame card={card} expanded onFailure={onFailure} />}
        </ModalDialog>
      )}
    </CardSurface>
  )
}

export function VisualWorkbenchPanel({ conversation, params }: Partial<WorkbenchPanelProps>) {
  const ctx = usePluginContext()
  const conversationId = conversation?.id ?? ctx.conversationId
  const entryId = typeof params?.entryId === 'string' ? params.entryId : ''
  return <Panel key={conversationId} conversationId={conversationId} entryId={entryId} />
}

function Panel({ conversationId, entryId }: { conversationId?: number; entryId: string }) {
  const ctx = usePluginContext()
  const t = usePluginTranslator()
  const [pins, setPins, clear] = usePins(conversationId)
  const [pending, setPending] = useState<string>()
  const active = pins.find((pin) => pin.id === entryId) ?? pins[0]
  if (!active) return <EmptyState compact title={t(C.empty)} hint={t(C.hint)} />
  return (
    <div className="visual-panel">
      <PaneToolbar label={t(C.preview)} density="compact"
        meta={<Select size="sm" aria-label={t(C.preview)} value={active.id} onChange={(event) => ctx.openWorkbench('visual-cards', { entryId: event.target.value })}
          options={pins.map(({ id, title }, i) => ({ value: id, label: `${pins.length - i} · ${title}` }))} />}
        actions={<IconButton size="sm" label={t(C.remove)} icon="trash-2" onClick={() => setPending(active.id)} />} />
      <CodeBlockView.Boundary key={`${active.id}:${active.language}:${active.code}`} code={active.code} language={active.language} conversationId={conversationId}>
        <Card code={active.code} language={active.language} conversationId={conversationId} panel />
      </CodeBlockView.Boundary>
      <ConfirmDialog open={pending === active.id} danger onOpenChange={(open) => { if (!open) setPending(undefined) }}
        title={t(C.confirm)} description={t(C.keep)} confirmText={t(C.remove)} onCancel={() => setPending(undefined)}
        onConfirm={() => {
          if (pins.length === 1) clear()
          else setPins((current) => current.filter((p) => p.id !== pending))
          setPending(undefined)
        }} />
    </div>
  )
}

export function CardAnswer(call: ToolViewProps) {
  return <PresentedCard call={call} languages={presentationLanguages} render={VisualCodeBlock} />
}
