import type { ConversationSelectionSlotProps as SelectionProps } from '@helmx/protocol/browser'
import { useLayoutEffect, useState } from 'react'
import { useConversation, useConversationLink, useConversationReplacement, usePluginClientHost, usePluginConfig, usePluginContext, usePluginLocale } from '@helmx/plugin-client'
import { Callout, ModalDialog, Stack } from '@helmx/ui'
import { isBtwConversation, requireBtwConversationId } from './models.ts'
import { BTW_ACTION_ASK } from './types.ts'

export function BtwSelectionActions({ registerActions, ...source }: SelectionProps) {
  const zh = usePluginLocale() === 'zh-CN'
  const label = zh ? '临时问' : 'Quick question'
  const [editing, setEditing] = useState(false)
  useLayoutEffect(() => source.surface === 'selection' ? registerActions([
    { id: 'ask', label, icon: 'message-circle', onSelect: () => setEditing(true) },
  ]) : undefined, [registerActions, label, source.surface])
  return editing && <QuestionDialog {...source} label={label} close={navigate => { setEditing(false); source.dismiss(navigate) }} />
}

function QuestionDialog({ conversationId, text, quotes, expectedScope, sourceIssue, mobile, label, close }:
  Omit<SelectionProps, 'registerActions'> & { label: string; close: (navigate?: boolean) => void }) {
  const zh = usePluginLocale() === 'zh-CN'
  const ctx = usePluginContext()
  const Draft = usePluginClientHost().conversationDraft
  const { summary } = useConversation(conversationId, { includeDetail: false, includeLive: false })
  const config = usePluginConfig<{ model?: string }>()
  const open = useConversationLink()
  const [parent] = useState(summary)
  const replacing = isBtwConversation(parent)
  const replace = useConversationReplacement(id => open(`conversation:${id}`))
  const issue = sourceIssue || (!parent || !summary ? zh ? '原会话不可用' : 'Source unavailable' : undefined)
  return <Draft initial={parent && { profileId: parent.profileId, text, references: [...quotes] }} action={{
    sourceConversationId: conversationId, label: zh ? '提问' : 'Ask', inheritedEnvironment: true,
    defaults: id => ({
      model: config.model?.trim() || (id === parent?.profileId ? parent.model : undefined),
      thinkingLevel: id === parent?.profileId ? parent.thinkingLevel : undefined,
    }),
    submit({ text: question, ...draft }, files) {
      // Explicit profile selection keeps a leading @mention in the quoted question literal.
      const destination = ctx.callAction(BTW_ACTION_ASK, { ...draft, conversationId, expectedScope, question, keepOpen: true, wait: false }, { files })
        .then(result => requireBtwConversationId(result, conversationId, zh))
      return replacing ? replace(destination) : destination
    },
  }} onAccepted={id => { close(true); if (!replacing) open(`conversation:${id}`) }}>
    {(editor, sending) => <ModalDialog open allowFullscreen mobilePreview sheet={mobile} title={label} onClose={() => close()} closeDisabled={sending}>
      <div className="conversation-preview-draft">
        <Stack gap="sm">
          {issue && <Callout tone="err">{issue}</Callout>}
          {editor && <div inert={!!issue}>{editor}</div>}
        </Stack>
      </div>
    </ModalDialog>}
  </Draft>
}
