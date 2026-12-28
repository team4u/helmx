import { DropdownMenuItem, DropdownMenuLabel, IconButton, CopyButton, PointDropdownMenu, Tooltip } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useMessageCopyNotice } from './use-message-copy.js'
import type { useMessageMenu } from './use-touch-context-menu.js'

interface MessageAction {
  icon: 'git-fork' | 'edit' | 'rotate-cw'
  label: string
  pending?: boolean
  disabled?: boolean
  run: () => void
}

interface TimelineMessageActionsProps {
  kind: 'input' | 'reply'
  menu: ReturnType<typeof useMessageMenu>
  copyText: string
  sentAt?: string
  trailing?: MessageAction
}

export function TimelineMessageActions({ kind, menu, copyText, sentAt, trailing }: TimelineMessageActionsProps) {
  const { t } = useWebLocale()
  const copyWithNotice = useMessageCopyNotice()
  const actions: MessageAction[] = [{
    icon: 'git-fork', label: t(kind === 'input' ? 'conv.human.forkFromMessage' : 'conv.turn.forkFromHere'),
    pending: menu.forking, disabled: !menu.canFork, run: menu.fork,
  }]
  if (trailing) actions.push(trailing)

  return (
    <span className="msg-hover-bar">
      {copyText ? <CopyButton text={copyText} className="btn btn-ghost btn-icon-xs" /> : null}
      {actions.map(({ icon, label, pending, disabled, run }) => (
        <Tooltip key={icon} content={label}>
          <IconButton icon={icon} size="xs" aria-label={label} pending={pending} disabled={disabled} onClick={run} />
        </Tooltip>
      ))}
      <PointDropdownMenu {...menu.menuProps} className="pane-more-popover" aria-label={t('conv.message.moreActions')}>
        {sentAt ? <DropdownMenuLabel className="tabular-nums">{sentAt}</DropdownMenuLabel> : null}
        {copyText ? <DropdownMenuItem icon="copy" onSelect={() => copyWithNotice(copyText)}>{t(kind === 'input' ? 'conv.message.copyMessage' : 'conv.turn.copyReply')}</DropdownMenuItem> : null}
        {actions.map(({ icon, label, pending, disabled, run }) => (
          <DropdownMenuItem key={icon} icon={icon} disabled={pending || disabled} onSelect={run}>{label}</DropdownMenuItem>
        ))}
      </PointDropdownMenu>
    </span>
  )
}
