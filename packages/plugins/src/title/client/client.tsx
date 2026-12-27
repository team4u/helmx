import { useLayoutEffect } from 'react'
import type { ConversationHeaderSlotProps } from '@helmx/protocol/browser'
import { usePluginAction, usePluginContext } from '@helmx/plugin-client'
import { resolveLocalizedText } from '@helmx/ui'
import { TITLE_ACTION_GENERATE, TITLE_COMMAND_ID, TITLE_COMMAND_LABEL } from '../command.js'
import type { TitleGenerateResult } from '../contracts.js'

export function ConversationTitleMenuItem({ conversation, menuOpen, registerMenuItems }: ConversationHeaderSlotProps) {
  const { locale, notify } = usePluginContext()
  const conversationId = conversation.id
  const { pending, run } = usePluginAction<TitleGenerateResult>({
    notifyError: true,
    onSuccess({ changed, title }) {
      const message = changed ? (locale === 'zh-CN' ? '已更新会话标题' : 'Title updated')
        : (locale === 'zh-CN' ? '会话标题未变' : 'Title unchanged')
      notify(`${message} · ${title}`, 'success')
    },
  })
  useLayoutEffect(() => {
    if (!menuOpen) return
    const progress = locale === 'zh-CN' ? '正在整理会话标题…' : 'Generating conversation title…'
    return registerMenuItems([{
      id: TITLE_COMMAND_ID, icon: pending ? 'loader' : 'edit-3', disabled: pending,
      label: pending ? progress : resolveLocalizedText(TITLE_COMMAND_LABEL, locale),
      onSelect: () => void run(TITLE_ACTION_GENERATE, { conversationId }, { conversationId }),
    }])
  }, [menuOpen, registerMenuItems, conversationId, pending, run, locale])
  return null
}
