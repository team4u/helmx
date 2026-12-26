import type { ConversationSelectionSlotProps as SelectionProps } from '@helmx/protocol/browser'
import { useLayoutEffect, useRef, useState } from 'react'
import { ConversationPreview, PluginQueryState, isPosInt, usePluginAction, usePluginClientHost, usePluginContext, usePluginDocState, usePluginQuery } from '@helmx/plugin-client'
import { Badge, Button, Callout, Field, IconButton, Input, ModalDialog, Stack, Textarea } from '@helmx/ui'
import type { CollaborationRevision } from '../../collaboration.ts'
import type { DiscussionSource } from '../discussion.ts'
import type { DispatchIdentity } from '../dispatch-actions.ts'
import { Artifacts } from './topic-card.tsx'
import { conversationStatus } from './topic-model.ts'
import { useConversationLink, useEnvironmentCheck, usePeerSummary, useText } from './model.ts'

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
  const close = (navigate = false) => { setMode(undefined); source.dismiss(navigate) }
  if (mode === 'discuss') return <DiscussionDialog {...source} heading={discuss} close={close} />
  return mode && <DispatchDialog {...source} heading={dispatch} close={close} />
}

function topicTitle(text: string) {
  return Array.from(text.replace(/[\s\x00-\x1f\x7f]+/g, ' ').trim()).slice(0, 48).join('').trim()
}

type DialogProps = Omit<SelectionProps, 'registerActions'> & { heading: string; close: (navigate?: boolean) => void }

function DiscussionDialog({ heading, conversationId, entryId, text, mobile, expectedScope, sourceIssue, close }: DialogProps) {
  const t = useText()
  const ctx = usePluginContext()
  const Draft = usePluginClientHost().conversationDraft
  const check = useEnvironmentCheck()
  const open = useConversationLink()
  const [target, setTarget] = useState<number>()
  const [view, setView] = useState<'chat' | 'artifacts'>('chat')
  const peer = usePeerSummary(target)
  const status = peer && conversationStatus(peer, t)
  // Once the editor opens, a refresh must not replace its initial selection or destination.
  const [source, setSource] = useState<DiscussionSource>()
  const query = usePluginQuery<DiscussionSource>('discussion_source', { conversationId, sourceEntryId: entryId, expectedScope }, {
    enabled: !sourceIssue && !source && !target,
  })
  const result = query.data
  const expected = `conversation:${conversationId}${entryId === undefined ? '' : `?entry=${entryId}`}`
  const valid = result && result.scope !== undefined && result.scope?.pluginId === expectedScope?.pluginId && result.scope?.id === expectedScope?.id
    && result.conversationId === conversationId && result.reference.provider === ctx.pluginId && result.reference.target === expected
  if (query.ready && valid && !source) setSource(result)
  const problem = sourceIssue || (result && !valid ? t('Could not verify the discussion source.', '无法核实讨论来源。') : undefined)
  const issue = problem || (source && check(source.profileId, source.nodeId))
  return <Draft initial={source && {
    profileId: source.profileId, nodeId: source.nodeId, cwd: source.cwd, draftScope: source.scope ?? undefined,
    text: text.trimStart().startsWith('/') ? `> ${text}` : text, references: [source.reference],
  }} onAccepted={setTarget}>
    {(editor, sending) => <ConversationPreview mobile={mobile} title={peer?.title || heading} conversationId={target}
      closeDisabled={sending} onClose={() => close()} view={view} onViewChange={setView}
      draft={<Stack gap="sm">
        {issue ? <Callout tone="err">{issue}</Callout> : !source && <PluginQueryState query={query} />}
        {editor && <div inert={!!issue}>{editor}</div>}
      </Stack>}
      status={status && <Badge tone={status.tone}>{status.label}</Badge>}
      actions={target && <IconButton size="sm" icon="arrow-up-right" label={t('Open conversation', '打开会话')}
        onClick={() => { close(true); open(`conversation:${target}`) }} />}
      artifacts={target && <DiscussionFiles conversationId={target} close={close} />} />}
  </Draft>
}

function DiscussionFiles({ conversationId, close }: { conversationId: number; close: () => void }) {
  const revision = usePluginDocState<CollaborationRevision>('revision')
  return revision.data ? <Artifacts conversationId={conversationId} revision={revision.data} close={close} /> : <PluginQueryState query={revision} />
}

function DispatchDialog({ heading, conversationId, entryId, text, expectedScope, sourceIssue, close }: DialogProps) {
  const t = useText()
  const open = useConversationLink()
  const [title, setTitle] = useState(() => topicTitle(text))
  const [body, setBody] = useState(text)
  const [target, setTarget] = useState<number>()
  const [problem, setProblem] = useState<string>()
  const request = useRef<{ title: string; text: string; requestId: string } | undefined>(undefined)
  const draft = body.trim()
  const name = title.trim()
  const invalid = Array.from(draft).length > 32000 ? t('Shorten the text to 32000 characters.', '请将内容缩短至 32000 字以内。') : undefined
  const mismatch = t('The result does not match this request.', '返回结果与本次请求不符。')
  const action = usePluginAction<DispatchIdentity>({ onSuccess: result => {
    if (result.scope?.pluginId !== expectedScope?.pluginId || result.scope?.id !== expectedScope?.id) {
      setProblem(t('Conversation membership changed. Review the source.', '会话归属已变更，请核对原会话。'))
      return
    }
    if (result.sourceConversationId !== conversationId || !isPosInt(result.targetConversationId) || result.targetConversationId === conversationId) {
      setProblem(mismatch)
      return
    }
    setTarget(result.targetConversationId)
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
    // Retries of a lost response must address the original peer. Edited instructions are a new request.
    if (request.current?.text !== draft || request.current.title !== name) {
      const nonce = crypto.getRandomValues(new Uint32Array(4)).join('-')
      request.current = { title: name, text: draft, requestId: `selection-${nonce}` }
    }
    void action.run('dispatch', { sourceConversationId: conversationId, expectedScope, placement: 'inline', ...anchor, ...request.current })
  }
  return <ModalDialog open fullscreenOnMobile title={heading} initialFocus="first-field" onClose={() => close()}
    closeDisabled={action.pending} onSubmit={canSubmit ? submit : undefined}
    description={t('A new conversation will receive only these instructions. Your draft stays here.', '新会话只会收到这份工作要求。原草稿会保留。')}
    footer={<>
      <Button size="sm" variant="ghost" disabled={action.pending} onClick={() => close()}>{t('Cancel', '取消')}</Button>
      <Button size="sm" variant="primary" pending={action.pending} disabled={!canSubmit} onClick={submit}>
        {t('Confirm delegation', '确认委托')}
      </Button>
    </>}>
    <Stack gap="md">
      <Field label={t('Topic name', '话题名称')} required>
        <Input value={title} maxLength={120} disabled={action.pending} onChange={e => setTitle(e.target.value)} />
      </Field>
      <Field label={t('Instructions', '工作要求')} required error={invalid}>
        <Textarea rows={6} value={body} disabled={action.pending} onChange={e => setBody(e.target.value)} />
      </Field>
      {(sourceIssue || problem || action.error) && <Callout tone="err">{sourceIssue || problem || action.error}</Callout>}
    </Stack>
  </ModalDialog>
}
