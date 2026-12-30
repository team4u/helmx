import type { ReactNode } from 'react'
import type { ConversationSummary } from '@helmx/protocol/browser'
import { Checkbox, Kbd, type PointDropdownMenuBindingProps } from '@helmx/ui'
import type { ConversationStatusIndication } from '../overview/conversation-item-model.js'
import { markConversationsRead, markReadBatchNotice } from '../overview/overview-actions-model.js'
import { useStoreActions } from '../lib/store-context.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { formatFullTimestamp, formatMessageTime } from '../lib/format.js'
import { formatModShortcut } from '../shell/shortcuts-model.js'
import { ConversationStatusLight } from './ConversationStatusLight.js'
import { ConversationRowActionsMenu, type RowMenuPrependItem } from './ConversationRowActionsMenu.js'

export function ConversationInteractionTime({ touchedAt }: { touchedAt: number }): ReactNode {
  const { t } = useWebLocale()
  const time = formatMessageTime(touchedAt)
  if (!time) return null
  const label = t('shell.overview.touchedAt', { time: formatFullTimestamp(touchedAt) })
  return (
    <time className="conversation-interaction-time tabular-nums" dateTime={new Date(touchedAt).toISOString()} title={label} aria-label={label}>
      {time}
    </time>
  )
}

export function ConversationViewActionsMenu({
  conversation, onOpenSplit, triggerTabIndex, contextMenu, checkScope, expectedScope, descendantCount, onRequestRename, showMarkRead,
}: {
  conversation: ConversationSummary
  onRequestRename?: () => void
  showMarkRead?: boolean
  descendantCount?: number
  checkScope?: (ids: readonly number[]) => string | undefined
  expectedScope?: string
  onOpenSplit: () => void
  triggerTabIndex?: number
  contextMenu?: PointDropdownMenuBindingProps
}): ReactNode {
  const { t } = useWebLocale()
  const { pushNotice } = useStoreActions()
  const prependItems: RowMenuPrependItem[] = [{
    key: 'open-split',
    icon: 'panel-right',
    label: t('common.openInWorkbench'),
    shortcut: <Kbd size="sm" desktopOnly>{formatModShortcut('Enter')}</Kbd>,
    onSelect: onOpenSplit,
  }]
  if (showMarkRead) prependItems.push({
    key: 'mark-read', icon: 'check', label: t('shell.overview.markRead'),
    onSelect: async () => {
      const outcome = await markConversationsRead([conversation], checkScope, expectedScope)
      if (outcome.rejected) pushNotice(markReadBatchNotice(outcome, t))
    },
  })
  return (
    <ConversationRowActionsMenu
      conversation={conversation} enableDelete onRequestRename={onRequestRename} checkScope={checkScope} expectedScope={expectedScope} prependItems={prependItems} descendantCount={descendantCount}
      triggerTabIndex={triggerTabIndex} contextMenu={contextMenu}
    />
  )
}

export function ConversationItemHeadMeta({
  className, actionsOnlyClassName, statusSlotClassName, actionsClassName, leading, status, actions,
}: {
  className: string
  actionsOnlyClassName: string
  statusSlotClassName: string
  actionsClassName: string
  leading?: ReactNode
  status: ConversationStatusIndication
  actions: ReactNode
}): ReactNode {
  const hasLeading = leading !== null && leading !== undefined
  const hasActions = actions !== null && actions !== undefined
  if (!hasLeading && !status.hasLight && !hasActions) return null
  return (
    <span className={`${className}${!hasLeading && !status.hasLight ? ` ${actionsOnlyClassName}` : ''}`}>
      {leading}
      {status.hasLight && (
        <ConversationStatusLight
          conv={status.conv} background={status.background} aggregate={status.aggregate}
          showDone={status.showDone} slotClassName={statusSlotClassName}
        />
      )}
      {hasActions && <span className={actionsClassName} onClick={(e) => e.stopPropagation()}>{actions}</span>}
    </span>
  )
}

export function ConversationBatchCheckbox({
  conversationId, titleText, selectable, selected, onToggleSelect, className, checkboxClassName,
}: {
  conversationId: number
  titleText: string
  selectable: boolean
  selected: boolean
  onToggleSelect: (conversationId: number, shiftKey?: boolean) => void
  className: string
  checkboxClassName?: string
}): ReactNode {
  const { t } = useWebLocale()
  return (
    <span className={className} onClick={(e) => e.stopPropagation()} onClickCapture={event => {
      if (!event.shiftKey || !selectable) return
      event.stopPropagation()
      onToggleSelect(conversationId, true)
    }}>
      <Checkbox
        className={checkboxClassName} checked={selected} aria-label={titleText} disabled={!selectable}
        title={selectable ? undefined : t('shell.overview.batchProtected')}
        onChange={() => { if (selectable) onToggleSelect(conversationId) }}
      />
    </span>
  )
}
