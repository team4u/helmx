import type { ConversationSelectionSlotProps as SelectionProps } from '@helmx/protocol/browser'
import { useLayoutEffect, useState } from 'react'
import { useConversation, useConversationLink, usePluginClientHost, usePluginConfig, usePluginContext, usePluginLocale } from '@helmx/plugin-client'
import { Callout, ModalDialog, Stack } from '@helmx/ui'
import { extractBtwConversationId } from './models.ts'
import { useBtwNavigation } from './use-btw-navigation.ts'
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
  const link = useConversationLink()
  const open = useBtwNavigation(id => link(`conversation:${id}`))
  const [parent] = useState(summary)
  const issue = sourceIssue || (!parent || !summary ? zh ? '原会话不可用' : 'Source unavailable' : undefined)
  return <Draft initial={parent && { profileId: parent.profileId, text, references: [...quotes] }} action={{
    sourceConversationId: conversationId, label: zh ? '提问' : 'Ask', inheritedEnvironment: true,
    defaults: id => ({
      model: config.model?.trim() || (id === parent?.profileId ? parent.model : undefined),
      thinkingLevel: id === parent?.profileId ? parent.thinkingLevel : undefined,
    }),
    async submit({ text: question, ...draft }, files) {
      // Explicit profile selection keeps a leading @mention in the quoted question literal.
      const result = await ctx.callAction(BTW_ACTION_ASK, { ...draft, conversationId, expectedScope, question, keepOpen: true, wait: false }, { files })
      const id = extractBtwConversationId(result)
      if (!id || id === conversationId) throw new Error(zh ? '未收到临时会话编号。' : 'Missing side conversation ID.')
      return id
    },
  }} onAccepted={id => { close(true); open(id) }}>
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
