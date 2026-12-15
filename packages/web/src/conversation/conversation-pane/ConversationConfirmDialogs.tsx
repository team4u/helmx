/** Destructive confirmations of ConversationPane (context reset, delete). */
import { ConfirmDialog } from '@helmx/ui'
import { useWebLocale } from '../../i18n/use-web-locale.js'
import { DeleteImpactSummary } from '../../shell/DeleteImpactSummary.js'

export type ConversationConfirmAction = 'reset' | 'delete'
export interface ConversationConfirmDialogsProps {
  conversationId: number; confirmAction: ConversationConfirmAction | null
  onConfirmActionChange: (action: ConversationConfirmAction | null) => void
  onConfirmReset: () => void; onConfirmDelete: () => void
}

export function ConversationConfirmDialogs({
  conversationId, confirmAction, onConfirmActionChange, onConfirmReset, onConfirmDelete,
}: ConversationConfirmDialogsProps) {
  const { t } = useWebLocale()
  const close = () => onConfirmActionChange(null)
  return (
    <>
      <ConfirmDialog
        open={confirmAction === 'reset'} onOpenChange={(open) => { if (!open) close() }}
        title={t('conv.pane.resetConfirmTitle', { id: conversationId })} description={t('conv.pane.resetConfirmDesc')}
        confirmText={t('conv.pane.resetConfirmAction')} danger onConfirm={() => { close(); onConfirmReset() }} onCancel={close}
      />
      <ConfirmDialog
        open={confirmAction === 'delete'} onOpenChange={(open) => { if (!open) close() }}
        title={t('conv.pane.deleteConfirmTitle', { id: conversationId })} description={t('conv.pane.deleteConfirmDesc')}
        confirmText={t('conv.pane.deleteConversation')} danger onConfirm={() => { close(); onConfirmDelete() }} onCancel={close}
      >
        {confirmAction === 'delete' ? <DeleteImpactSummary mode="single" targetIds={[conversationId]} /> : null}
      </ConfirmDialog>
    </>
  )
}
