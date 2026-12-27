import { Button, LoadingState } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import type { ProcessRequest } from './process-window.js'
import type { ProcessPages } from './use-process-pages.js'

export function ProcessPageAction({ pages, request, onInspect }: {
  pages: ProcessPages; request: ProcessRequest; onInspect?: () => void
}) {
  const { t } = useWebLocale()
  const direction = request.direction
  const current = !!pages.request && pages.request.direction === direction
  const failed = current && pages.error !== undefined
  if (!direction && !failed) return <LoadingState label={t('conv.exec.loading')} iconSize={12} />
  return <div className="trace-page-action">
    {failed && <span role="alert">{pages.error}</span>}
    <Button size="xs" variant="inline" pending={current && !failed} disabled={!!pages.request && pages.error === undefined}
      icon={failed ? 'rotate-cw' : direction === 'older' ? 'arrow-up' : 'arrow-down'}
      onClick={() => { onInspect?.(); pages.load(request) }}>
      {t(failed ? 'common.retry' : direction === 'older' ? 'conv.exec.earlier' : 'conv.exec.newer')}
    </Button>
  </div>
}
