import { useLayoutEffect, useState } from 'react'
import { useConversationLink, usePluginAction, usePluginLocale } from '@helmx/plugin-client'
import { Button, Callout, Field, ModalDialog, Stack, Textarea } from '@helmx/ui'
import { extractBtwConversationId } from './models.ts'
import { BTW_ACTION_ASK } from './types.ts'

type SelectionProps = {
  conversationId: number
  text: string
  dismiss: () => void
  registerActions: (actions: readonly { id: string; label: string; icon: string; onSelect: () => void }[]) => () => void
}

export function BtwSelectionActions({ conversationId, text, dismiss, registerActions }: SelectionProps) {
  const zh = usePluginLocale() === 'zh-CN'
  const label = zh ? '临时问' : 'Quick question'
  const [editing, setEditing] = useState(false)
  useLayoutEffect(() => registerActions([
    { id: 'ask', label, icon: 'message-circle', onSelect: () => setEditing(true) },
  ]), [registerActions, label])
  return editing && <QuestionDialog conversationId={conversationId} text={text} dismiss={dismiss}
    label={label} close={() => setEditing(false)} />
}

function QuestionDialog({ conversationId, text, dismiss, label, close }:
  Omit<SelectionProps, 'registerActions'> & { label: string; close: () => void }) {
  const zh = usePluginLocale() === 'zh-CN'
  // Quoted mentions must not silently select a different BTW profile.
  const [question, setQuestion] = useState(() => text.startsWith('@') ? `> ${text}` : text)
  const [missing, setMissing] = useState(false)
  const open = useConversationLink()
  const { run, pending, error } = usePluginAction({ onSuccess: result => {
    const id = extractBtwConversationId(result)
    if (id === undefined) { setMissing(true); return }
    close()
    dismiss()
    open(`conversation:${id}`)
  } })
  const canAsk = !pending && !!question.trim()
  const ask = () => {
    if (!canAsk) return
    setMissing(false)
    void run(BTW_ACTION_ASK, { conversationId, question: question.trim(), keepOpen: true, wait: false })
  }
  return <ModalDialog open fullscreenOnMobile title={label} initialFocus="first-field" onClose={close} closeDisabled={pending}
    description={zh ? '在临时会话中提问，回答不会写入原会话。' : 'Ask in a temporary conversation. The answer stays out of the original conversation.'}
    onSubmit={canAsk ? ask : undefined} footer={<>
      <Button size="sm" variant="ghost" disabled={pending} onClick={close}>{zh ? '取消' : 'Cancel'}</Button>
      <Button size="sm" variant="primary" pending={pending} disabled={!canAsk} onClick={ask}>{zh ? '提问' : 'Ask'}</Button>
    </>}>
    <Stack gap="md">
      <Field label={zh ? '问题' : 'Question'} required>
        <Textarea rows={5} disabled={pending} value={question} onChange={e => setQuestion(e.target.value)} />
      </Field>
      {error && <Callout tone="err">{error}</Callout>}
      {missing && <Callout tone="err">{zh ? '未收到临时会话编号。' : 'Missing side conversation ID.'}</Callout>}
    </Stack>
  </ModalDialog>
}
