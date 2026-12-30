import { PluginSlot } from '@helmx/plugin-client'
import { ASSISTANT_ANSWER_ACTIONS_SLOT, type AssistantAnswerActionsSlotProps } from '@helmx/protocol/browser'
import { useOptionalGroupedUi } from '../lib/store-context.js'
import { useConversationMenuItems } from '../ui/use-conversation-menu-items.js'
import { DropdownMenuItem, DropdownMenuLabel, IconButton, CopyButton, PointDropdownMenu, Tooltip } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useMessageCopyNotice } from './use-message-copy.js'
import type { useMessageMenu } from './use-touch-context-menu.js'

interface MessageAction {
  icon: string
  id?: string
  label: string
  pending?: boolean
  disabled?: boolean
  run: () => void
}

interface TimelineMessageActionsProps {
  kind: 'input' | 'reply'
  menu: ReturnType<typeof useMessageMenu>
  copyText: string
  answerConversationId?: number
  sentAt?: string
  trailing?: MessageAction
}

export function TimelineMessageActions({ kind, menu, copyText, answerConversationId, sentAt, trailing }: TimelineMessageActionsProps) {
  const { menuGroups, registerMenuItems } = useConversationMenuItems()
  const ui = useOptionalGroupedUi()
  const contribute = answerConversationId !== undefined && copyText && ui?.pluginSlots.some(item => item.spec.target === ASSISTANT_ANSWER_ACTIONS_SLOT)
  const { t } = useWebLocale()
  const copyWithNotice = useMessageCopyNotice()
  const actions: MessageAction[] = [{
    icon: 'git-fork', label: t(kind === 'input' ? 'conv.human.forkFromMessage' : 'conv.turn.forkFromHere'),
    pending: menu.forking, disabled: !menu.canFork, run: menu.fork,
  }]
  if (trailing) actions.push(trailing)
  if (contribute) {
    for (const { id, icon, label, disabled, onSelect } of menuGroups.flat()) {
      actions.push({ id: `plugin:${id}`, icon: icon ?? 'more-horizontal', label, disabled, run: onSelect })
    }
  }

  return (
    <span className="msg-hover-bar">
      {contribute && <PluginSlot ownerPluginId="builtin:conversation" name={ASSISTANT_ANSWER_ACTIONS_SLOT} inline quiet
        conversationId={answerConversationId} slotProps={{ conversationId: answerConversationId, markdown: copyText, registerMenuItems } satisfies AssistantAnswerActionsSlotProps} />}
      {copyText ? <CopyButton text={copyText} className="btn btn-ghost btn-icon-xs" /> : null}
      {actions.map(({ id, icon, label, pending, disabled, run }) => (
        <Tooltip key={id ?? icon} content={label}>
          <IconButton icon={icon} size="xs" aria-label={label} pending={pending} disabled={disabled} onClick={run} />
        </Tooltip>
      ))}
      <PointDropdownMenu {...menu.menuProps} className="pane-more-popover" aria-label={t('conv.message.moreActions')}>
        {sentAt ? <DropdownMenuLabel className="tabular-nums">{sentAt}</DropdownMenuLabel> : null}
        {copyText ? <DropdownMenuItem icon="copy" onSelect={() => copyWithNotice(copyText)}>{t(kind === 'input' ? 'conv.message.copyMessage' : 'conv.turn.copyReply')}</DropdownMenuItem> : null}
        {actions.map(({ id, icon, label, pending, disabled, run }) => (
          <DropdownMenuItem key={id ?? icon} icon={icon} disabled={pending || disabled} onSelect={run}>{label}</DropdownMenuItem>
        ))}
      </PointDropdownMenu>
    </span>
  )
}
