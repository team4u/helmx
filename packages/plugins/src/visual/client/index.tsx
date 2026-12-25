import { useCallback, useMemo, useState } from 'react'
import { usePluginContext, usePluginTranslator } from '@helmx/plugin-client'
import type { MarkdownCodeBlockProps, WorkbenchPanelProps } from '@helmx/protocol/browser'
import {
  Callout, CardSurface, ConfirmDialog, CopyButton, DropdownMenu, EmptyState, IconButton, LoadingState, ModalDialog,
  PaneToolbar, Select, ZoomPanStage, copyToClipboard,
} from '@helmx/ui'
import { copy as C } from './copy.ts'
import { downloadCard } from './document.ts'
import { Frame } from './Frame.tsx'
import { newPin, parsePins, usePins } from './pins.ts'
import { VisualError } from './policy.ts'
import { validateCard, type CardSource } from './sanitize.ts'
import './styles.css'

function Source({ code, issue }: { code: string; issue?: string }) {
  const t = usePluginTranslator()
  const source = <pre className="visual-source selectable" tabIndex={0}><code>{code}</code></pre>
  if (!issue) return source
  return <Callout tone="warn" title={issue}><CopyButton text={code} label={t(C.copy)} />{source}</Callout>
}

export function VisualCodeBlock({ language, code, conversationId, streaming, interrupted, readOnlyPreview }: MarkdownCodeBlockProps) {
  const t = usePluginTranslator()
  const format = language.toLowerCase()
  if (format !== 'visual' && format !== 'svg') return <Source code={code} />
  if (streaming) return <LoadingState label={t(C.generating)} />
  if (interrupted) return <Source code={code} issue={t(C.interrupted)} />
  return <Card language={format} code={code} conversationId={conversationId} readOnly={readOnlyPreview} />
}

function Card({ language, code, conversationId, readOnly, panel }: CardSource & {
  conversationId?: number; readOnly?: boolean; panel?: boolean
}) {
  const ctx = usePluginContext()
  const t = usePluginTranslator()
  const canPin = !readOnly && !panel && conversationId !== undefined
  const [pins, setPins] = usePins(canPin ? conversationId : undefined)
  const card = useMemo(() => validateCard({ language, code }), [language, code])
  const [failed, setFailed] = useState<typeof card>()
  const onFailure = useCallback(() => setFailed(card), [card])
  const [view, setView] = useState<'source' | 'expanded' | null>(null)
  if (card instanceof VisualError) {
    return <Source code={code} issue={[t(C[card.issue]), card.detail].filter(Boolean).join(' · ')} />
  }
  if (failed === card) return <Source code={code} issue={t(C.failed)} />
  const title = card.title || t(C.preview)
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
  const actions = (
    <DropdownMenu>
      <DropdownMenu.Trigger asChild>
        <IconButton className="visual-more" size="xs" icon="more-horizontal" label={t(C.more)} />
      </DropdownMenu.Trigger>
      <DropdownMenu.Content portalled>
        <DropdownMenu.Item icon="maximize" onSelect={() => setView('expanded')}>{t(C.expand)}</DropdownMenu.Item>
        {canPin && <DropdownMenu.Item icon="pin" onSelect={pin}>{t(existing ? C.open : C.pin)}</DropdownMenu.Item>}
        <DropdownMenu.Item icon="code" onSelect={() => setView('source')}>{t(C.source)}</DropdownMenu.Item>
        <DropdownMenu.Item icon="copy" onSelect={() => {
          void copyToClipboard(code).then((ok) => ctx.notify(t(ok ? C.copied : C.copyError), ok ? 'success' : 'error'))
        }}>{t(C.copy)}</DropdownMenu.Item>
        {!readOnly && <DropdownMenu.Item icon="download" onSelect={() => {
          try { downloadCard(card, ctx.theme) } catch { ctx.notify(t(C.downloadError), 'error') }
        }}>{t(C.download)} {language === 'svg' ? 'SVG' : 'HTML'}</DropdownMenu.Item>}
      </DropdownMenu.Content>
    </DropdownMenu>
  )
  return (
    <CardSurface className="visual-card" data-swipe-ignore="" actions={actions}>
      <Frame card={card} onFailure={onFailure} />
      {view && (
        <ModalDialog open dockable onClose={() => setView(null)} title={view === 'source' ? t(C.source) : title}
          size={view === 'source' ? 'lg' : 'fullscreen'} fullscreenOnMobile flushBody
          headerActions={<CopyButton text={code} label={t(C.copy)} responsiveLabel />}>
          {view === 'source' ? <Source code={code} /> : card.size ? (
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
      <Card key={active.id} code={active.code} language={active.language} panel />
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
