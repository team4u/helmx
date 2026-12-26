import type { ConversationSelectionSlotProps as SelectionProps } from '@helmx/protocol/browser'
import { useLayoutEffect, useState } from 'react'
import { useConversationLink, usePluginAction, usePluginLocale } from '@helmx/plugin-client'
import { Button, Callout, Field, ModalDialog, Stack, Textarea } from '@helmx/ui'
import { extractBtwConversationId } from './models.ts'
import { BTW_ACTION_ASK } from './types.ts'

export function BtwSelectionActions({ registerActions, ...source }: SelectionProps) {
  const zh = usePluginLocale() === 'zh-CN'
  const label = zh ? '临时问' : 'Quick question'
  const [editing, setEditing] = useState(false)
  useLayoutEffect(() => registerActions([
    { id: 'ask', label, icon: 'message-circle', onSelect: () => setEditing(true) },
  ]), [registerActions, label])
  return editing && <QuestionDialog {...source} label={label} close={navigate => { setEditing(false); source.dismiss(navigate) }} />
}

function QuestionDialog({ conversationId, text, expectedScope, sourceIssue, label, close }:
  Omit<SelectionProps, 'registerActions'> & { label: string; close: (navigate?: boolean) => void }) {
  const zh = usePluginLocale() === 'zh-CN'
  // Quoted mentions must not silently select a different BTW profile.
  const [question, setQuestion] = useState(() => text.startsWith('@') ? `> ${text}` : text)
  const [missing, setMissing] = useState(false)
  const open = useConversationLink()
  const { run, pending, error } = usePluginAction({ onSuccess: result => {
    const id = extractBtwConversationId(result)
    if (id === undefined) { setMissing(true); return }
    close(true)
    open(`conversation:${id}`)
  } })
  const canAsk = !sourceIssue && !pending && !!question.trim()
  const ask = () => {
    if (!canAsk) return
    setMissing(false)
    void run(BTW_ACTION_ASK, { conversationId, expectedScope, question: question.trim(), keepOpen: true, wait: false })
  }
  return <ModalDialog open fullscreenOnMobile title={label} initialFocus="first-field" onClose={() => close()} closeDisabled={pending}
    description={zh ? '在临时会话中提问，回答不会写入原会话。' : 'Ask in a temporary conversation. The answer stays out of the original conversation.'}
    onSubmit={canAsk ? ask : undefined} footer={<>
      <Button size="sm" variant="ghost" disabled={pending} onClick={() => close()}>{zh ? '取消' : 'Cancel'}</Button>
      <Button size="sm" variant="primary" pending={pending} disabled={!canAsk} onClick={ask}>{zh ? '提问' : 'Ask'}</Button>
    </>}>
    <Stack gap="md">
      <Field label={zh ? '问题' : 'Question'} required>
        <Textarea rows={5} disabled={pending} value={question} onChange={e => setQuestion(e.target.value)} />
      </Field>
      {(sourceIssue || error) && <Callout tone="err">{sourceIssue || error}</Callout>}
      {missing && <Callout tone="err">{zh ? '未收到临时会话编号。' : 'Missing side conversation ID.'}</Callout>}
    </Stack>
  </ModalDialog>
}
