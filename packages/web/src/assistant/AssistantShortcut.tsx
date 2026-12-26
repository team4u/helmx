import { Button, EmptyState, LoadingState } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useAuthConnection, useStoreActions } from '../lib/store-context.js'
import { useConversationGrouping } from '../overview/use-conversation-grouping.js'
import { ConversationScopeStatus } from '../overview/ConversationScopeStatus.js'

/** Workspace reconciliation replaces this placeholder once membership is known. */
export function AssistantShortcut({ isSplit }: { isSplit?: boolean }) {
  const { t } = useWebLocale()
  const { openTarget, reconnectLive } = useStoreActions()
  const { directoryIssue } = useConversationGrouping('status')
  const { sseConnected, ssePhase } = useAuthConnection()
  if (!sseConnected && ssePhase !== 'connecting') return <EmptyState compact title={t('shell.connection.cannotConnect')}
    action={<Button size="sm" onClick={reconnectLive}>{t('shell.connection.reconnect')}</Button>} />
  if (directoryIssue) return <ConversationScopeStatus issue={directoryIssue} onClear={() => openTarget({ kind: 'overview' }, { split: isSplit })} />
  return <LoadingState label={t('conv.shell.loadingWorkspace')} />
}
