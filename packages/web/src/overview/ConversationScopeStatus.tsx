import { Button, EmptyState, LoadingState } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import type { ScopeIssue } from './use-conversation-grouping.js'

export function ConversationScopeStatus({ issue, onClear }: { issue: ScopeIssue; onClear: () => void }) {
  const { t } = useWebLocale()
  const clear = <Button size="sm" variant="ghost" onClick={onClear}>{t('shell.scope.all')}</Button>
  if (issue.status === 'invalid') return <EmptyState compact title={t('shell.overview.scopeUnavailable')} action={clear} />
  if (issue.status !== 'error') return (
    <EmptyState compact>
      <LoadingState label={t('shell.scope.loading')} />
      {clear}
    </EmptyState>
  )
  return (
    <EmptyState compact title={t('shell.scope.loadFailed')} action={
      <>
        <Button size="sm" onClick={issue.retry}>{t('common.retry')}</Button>
        {clear}
      </>
    } />
  )
}
