import type { ConversationSelectionSlotProps as SelectionProps } from '@helmx/protocol/browser'
import { useLayoutEffect, useRef, useState } from 'react'
import { formatErrorMessage, isPosInt, usePluginAction, usePluginContext } from '@helmx/plugin-client'
import { Button, Callout, Field, Input, ModalDialog, Stack, Textarea } from '@helmx/ui'
import type { DiscussionDestination } from '../discussion.ts'
import type { DispatchIdentity } from '../dispatch-actions.ts'
import { useComparison, useConversationLink, useEnvironmentCheck, useText } from './model.ts'

type Mode = 'discuss' | 'dispatch'

export function SelectionActions({ registerActions, ...source }: SelectionProps) {
  const t = useText()
  const [mode, setMode] = useState<Mode>()
  const discuss = t('Discuss separately', '单独讨论')
  const dispatch = t('Delegate to AI', '交给 AI')
  useLayoutEffect(() => registerActions([
    { id: 'discuss', label: discuss, icon: 'git-branch', onSelect: () => setMode('discuss') },
    { id: 'dispatch', label: dispatch, icon: 'arrow-up-right', onSelect: () => setMode('dispatch') },
  ]), [registerActions, discuss, dispatch])
  return mode && <SelectionDialog {...source} mode={mode}
    heading={mode === 'discuss' ? discuss : dispatch} close={navigate => { setMode(undefined); source.dismiss(navigate) }} />
}

function topicTitle(text: string) {
  return Array.from(text.replace(/[\s\x00-\x1f\x7f]+/g, ' ').trim()).slice(0, 48).join('').trim()
}

function SelectionDialog({ mode, heading, conversationId, entryId, text, mobile, expectedScope, sourceIssue, close }:
  Omit<SelectionProps, 'registerActions'> & { mode: Mode; heading: string; close: (navigate?: boolean) => void }) {
  const t = useText()
  const ctx = usePluginContext()
  const compare = useComparison()
  const open = useConversationLink()
  const check = useEnvironmentCheck()
  const dispatch = mode === 'dispatch'
  const [title, setTitle] = useState(() => topicTitle(text))
  const [body, setBody] = useState(() => !dispatch && text.startsWith('/') ? `> ${text}` : text)
  const [target, setTarget] = useState<number>()
  const [problem, setProblem] = useState<string>()
  const request = useRef<{ title: string; text: string; requestId: string } | undefined>(undefined)
  const draft = body.trim()
  const name = dispatch ? title.trim() : topicTitle(draft)
  const limit = dispatch ? 32000 : 2000
  const invalid = Array.from(draft).length > limit ? t(`Shorten the text to ${limit} characters.`, `请将内容缩短至 ${limit} 字以内。`)
    : !dispatch && draft.startsWith('/') ? t('Enter plain text without a slash command.', '请填写正文，开头不能是斜杠命令。') : undefined
  const mismatch = t('The result does not match this request.', '返回结果与本次请求不符。')
  const action = usePluginAction<DiscussionDestination | DispatchIdentity>({ onSuccess: result => {
    if (result.scope?.pluginId !== expectedScope?.pluginId || result.scope?.id !== expectedScope?.id) {
      setProblem(t('Conversation membership changed. Review the source.', '会话归属已变更，请核对原会话。'))
      return
    }
    if ('dispatchId' in result) {
      if (!dispatch || result.sourceConversationId !== conversationId || !isPosInt(result.targetConversationId) || result.targetConversationId === conversationId) {
        setProblem(mismatch)
        return
      }
      setTarget(result.targetConversationId)
      return
    }
    if (sourceIssue) return
    const item = result.suggestions[0]
    const expected = `conversation:${conversationId}${entryId === undefined ? '' : `?entry=${entryId}`}`
    if (dispatch || result.scope === undefined || result.conversationId !== conversationId || result.suggestions.length !== 1 || item?.title !== name
      || item.draft !== draft || item.targetConversationId !== undefined || result.reference.provider !== ctx.pluginId || result.reference.target !== expected) {
      setProblem(mismatch)
      return
    }
    const issue = check(result.profileId, result.nodeId)
    if (issue) { setProblem(issue); return }
    try {
      const opened = ctx.openAgentStandby(result.profileId, {
        ...(compare && !mobile && { split: true }), ...(result.scope && { draftScope: result.scope }),
        ...(result.nodeId && { nodeId: result.nodeId, cwd: result.cwd }),
        appendText: item.draft, references: [result.reference], onlyIfEmpty: true,
      })
      if (!opened) {
        setProblem(t('Handle the existing draft in the destination first. Your edits are still here.', '请先处理目标中已有的草稿。当前编辑的开场内容已保留。'))
        return
      }
      close(true)
    } catch (error) { setProblem(formatErrorMessage(error)) }
  } })
  if (target !== undefined) return <ModalDialog open size="sm" title={t('Task delegated', '已委托')} onClose={() => close()}
    footer={<>
      <Button size="sm" variant="ghost" onClick={() => close()}>{t('Close', '关闭')}</Button>
      <Button size="sm" variant="primary" onClick={() => { close(true); open(`conversation:${target}`) }}>
        {t('View conversation', '查看会话')}
      </Button>
    </>}>
    {t(`Sent to conversation #${target}. Check request history for updates.`, `已发送到会话 #${target}，可在委托记录中查看进展。`)}
  </ModalDialog>
  const canSubmit = !sourceIssue && !action.pending && !!name && !!draft && !invalid
  const submit = () => {
    if (!canSubmit) return
    setProblem(undefined)
    const anchor = entryId !== undefined ? { sourceEntryId: entryId } : {}
    if (!dispatch) {
      void action.run('suggest_discussion', { conversationId, expectedScope, suggestions: [{ title: name, draft }], ...anchor })
      return
    }
    // Retries of a lost response must address the original peer. Edited instructions are a new request.
    if (request.current?.text !== draft || request.current.title !== name) {
      const nonce = crypto.getRandomValues(new Uint32Array(4)).join('-')
      request.current = { title: name, text: draft, requestId: `selection-${nonce}` }
    }
    void action.run('dispatch', { sourceConversationId: conversationId, expectedScope, placement: 'inline', ...anchor, ...request.current })
  }
  return <ModalDialog open fullscreenOnMobile title={heading} initialFocus="first-field" onClose={() => close()}
    closeDisabled={action.pending} onSubmit={canSubmit ? submit : undefined}
    description={dispatch ? t('A new conversation will receive only these instructions. Your draft stays here.', '新会话只会收到这份工作要求。原草稿会保留。')
      : t('The draft links to the source. A conversation is created when you send it. Existing drafts are kept.', '草稿会附上来源，首次发送时才创建会话。已有草稿会保留。')}
    footer={<>
      <Button size="sm" variant="ghost" disabled={action.pending} onClick={() => close()}>{t('Cancel', '取消')}</Button>
      <Button size="sm" variant="primary" pending={action.pending} disabled={!canSubmit} onClick={submit}>
        {dispatch ? t('Confirm delegation', '确认委托') : t('Open draft', '打开草稿')}
      </Button>
    </>}>
    <Stack gap="md">
      {dispatch && <Field label={t('Topic name', '话题名称')} required>
        <Input value={title} maxLength={120} disabled={action.pending} onChange={e => setTitle(e.target.value)} />
      </Field>}
      <Field label={dispatch ? t('Instructions', '工作要求') : t('Opening message', '开场内容')} required error={invalid}>
        <Textarea rows={6} value={body} disabled={action.pending} onChange={e => setBody(e.target.value)} />
      </Field>
      {(sourceIssue || problem || action.error) && <Callout tone="err">{sourceIssue || problem || action.error}</Callout>}
    </Stack>
  </ModalDialog>
}
