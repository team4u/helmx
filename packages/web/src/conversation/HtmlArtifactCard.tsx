import { useCallback, useRef, useState, type MouseEvent } from 'react'
import { Button, Callout, CardSurface, IconButton, LoadingState, PaneToolbar, useVisibleSubscription } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { formatBytes } from '../lib/format.js'
import { isDocumentModal, previewIntent, previewKey, type PreviewPosition } from '../lib/preview-model.js'
import { useHelmxExternalStore, useHelmxSelector, useStoreActions } from '../lib/store-context.js'
import { MAX_PREVIEW_TEXT_BYTES } from './artifact-preview-text.js'
import { useConversationVisibility } from './conversation-visibility-context.js'
import { HtmlPreviewControls, HtmlPreviewStage } from './HtmlPreview.js'
import { PreviewSequence } from './PreviewSequence.js'
import { useArtifactPreview } from './preview-blob-hooks.js'
import { useHtmlPreview } from './use-html-preview.js'

export interface HtmlArtifactItem { id: string; label: string }
interface CardProps { items: HtmlArtifactItem[]; conversationId: number }

export function HtmlArtifactCard({ items, conversationId }: CardProps) {
  const targetRef = useRef<HTMLDivElement>(null)
  const [visible, setVisible] = useState(false)
  const [index, setIndex] = useState(0)
  const staged = useConversationVisibility()?.staged !== false
  const subscribe = useCallback((signal: AbortSignal) => {
    setVisible(true)
    signal.addEventListener('abort', () => setVisible(false), { once: true })
  }, [])
  useVisibleSubscription({ active: staged, targetRef, subscribe })
  return <div ref={targetRef} className="html-artifact-slot">
    {visible && staged && <VisibleCard items={items} index={index} conversationId={conversationId} move={delta => setIndex(index + delta)} />}
  </div>
}

function VisibleCard({ items, index, conversationId, move }: CardProps & { index: number; move: (delta: number) => void }) {
  const { t } = useWebLocale()
  const { openArtifactPreview } = useStoreActions()
  const memory = useHelmxExternalStore()?.previews
  const covered = useHelmxSelector(s => isDocumentModal(s.nav.activeModal))
  const { id: artifactId, label } = items[index]!
  const preview = useArtifactPreview({ artifactId, conversationId })
  const html = useHtmlPreview(preview, !covered)
  const title = label || preview.name
  const open = (event: MouseEvent<HTMLButtonElement>, pin = false) => {
    const intent = previewIntent(event, pin ? 'pinned' : undefined)
    if (html?.running) html.toggleRunning()
    if (html && memory) {
      const key = previewKey(preview.document)
      const position: PreviewPosition = {
        view: 'rich', archivePage: preview.html === 'zip' ? html.path : undefined,
        wrapped: false, top: 0, left: 0, scale: 1, offset: { x: 0, y: 0 },
      }
      if (intent.mode) memory.transfer(key, position)
      else memory.save(key, position)
    }
    openArtifactPreview({ ...intent, artifactId, conversationId, siblings: items.map(item => item.id) })
  }
  const { state } = preview
  const error = state.phase === 'error' ? t('conv.artifact.loadFailed', { message: state.message })
    : preview.textState === 'exceeded' ? t('conv.artifact.textExceededDefault', { limit: formatBytes(MAX_PREVIEW_TEXT_BYTES) })
    : state.phase === 'loaded' && !html && preview.textState !== 'decoding' ? t('conv.html.unsupported') : undefined
  return <CardSurface className="html-artifact-card" role="group" aria-label={title} data-swipe-ignore="true">
    <PaneToolbar density="compact" label={t('conv.artifact.toolbarAria')}
      meta={<span className="helmx-pane-toolbar-title" title={title} aria-live="polite">{title}</span>}
      actions={<>
        {items.length > 1 && <PreviewSequence index={index} count={items.length} move={move} />}
        {html && <HtmlPreviewControls html={html} source={false} inline />}
        <IconButton size="sm" icon="panel-right" label={t('conv.preview.pin')} onClick={event => open(event, true)} />
        <IconButton size="sm" icon="maximize" label={t('conv.html.enlarge')} onClick={event => open(event)} />
      </>} />
    {error ? <Callout tone="err"><div className="preview-modal-error-row">
      <span role="alert">{error}</span>
      {state.phase === 'error' && <Button size="sm" icon="rotate-cw" onClick={preview.retry}>{t('common.retry')}</Button>}
    </div></Callout> : html ? <HtmlPreviewStage html={html} /> : <LoadingState label={t('common.loadingPreview')} />}
  </CardSurface>
}
