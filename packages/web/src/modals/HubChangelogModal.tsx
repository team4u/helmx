import { useEffect, useState, type ReactNode } from 'react'
import { Badge, Callout, LoadingState, ModalDialog, type ModalWindowMode } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { ApiClientError, coreRpc } from '../lib/api.js'
import { useIsMobileViewport } from '../lib/use-media-query.js'
import { MarkdownView } from '../conversation/MarkdownView.js'

interface ChangelogResponse {
  available: boolean
  version: string
  from?: string
  fromMatched?: boolean
  sections?: Array<{ version: string; date: string; markdown: string }>
}

type LoadState =
  | { phase: 'loading' }
  | { phase: 'error'; message: string }
  | { phase: 'loaded'; data: ChangelogResponse }

export interface HubChangelogModalProps {
  from?: string
  windowId?: string
  onWindowModeChange?: (mode: ModalWindowMode) => void
  onClose: () => void
  inline?: boolean
}

export function HubChangelogModal({
  from, windowId, onWindowModeChange, onClose, inline = false,
}: HubChangelogModalProps): ReactNode {
  const { t } = useWebLocale()
  const isMobile = useIsMobileViewport()
  const [state, setState] = useState<LoadState>({ phase: 'loading' })

  useEffect(() => {
    const controller = new AbortController()
    const path = from ? `/api/hub-update/changelog?from=${encodeURIComponent(from)}` : '/api/hub-update/changelog'
    coreRpc.request<ChangelogResponse>('GET', path, undefined, { signal: controller.signal })
      .then((data) => setState({ phase: 'loaded', data }))
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          setState({ phase: 'error', message: error instanceof ApiClientError ? error.message : String(error) })
        }
      })
    return () => controller.abort()
  }, [from])

  const data = state.phase === 'loaded' ? state.data : null
  const sections = data?.sections ?? []
  return (
    <ModalDialog
      open dockable windowId={windowId} onWindowModeChange={onWindowModeChange}
      inline={inline} onClose={onClose} size={isMobile ? 'fullscreen' : 'lg'}
      icon="file-text" title={t('shell.hubChangelog.title')}
      closeLabel={t('shell.hubChangelog.closeTitle')}
      className="hub-changelog-modal" bodyClassName="hub-changelog-body"
      aria-label={t('shell.hubChangelog.title')}
      titleExtra={
        <>
          {data !== null && <Badge tone="neutral" mono className="tabular-nums">v{data.version}</Badge>}
          {data?.from !== undefined && (
            <Badge tone="neutral" className="tabular-nums">
              {t(data.fromMatched === true ? 'shell.hubChangelog.range' : 'shell.hubChangelog.rangeOlder', { from: data.from, count: sections.length })}
            </Badge>
          )}
        </>
      }
    >
      {state.phase === 'loading' && <LoadingState label={t('shell.hubChangelog.loading')} iconSize={14} className="preview-modal-loading" />}
      {state.phase === 'error' && <Callout tone="err">{state.message}</Callout>}
      {data !== null && data.available !== true && <Callout>{t('shell.hubChangelog.absent')}</Callout>}
      {data !== null && data.available === true && sections.length === 0 && <Callout>{t('shell.hubChangelog.emptyRange')}</Callout>}
      {sections.map((s) => (
        <section key={s.version} className="hub-changelog-section">
          <header className="hub-changelog-section-head">
            <span className="hub-changelog-version mono tabular-nums">v{s.version}</span>
            <span className="hub-changelog-date tabular-nums">{s.date}</span>
          </header>
          <MarkdownView text={s.markdown} />
        </section>
      ))}
    </ModalDialog>
  )
}
