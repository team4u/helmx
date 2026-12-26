import type { ConversationSelectionSlotProps as SelectionProps } from '@helmx/protocol/browser'
import { useLayoutEffect, useRef, useState } from 'react'
import { ConversationPreview, PluginQueryState, isPosInt, type ConversationDraftAction, usePluginClientHost, usePluginContext, usePluginDocState, usePluginQuery } from '@helmx/plugin-client'
import { Badge, Callout, IconButton, Stack } from '@helmx/ui'
import type { CollaborationRevision } from '../../collaboration.ts'
import { ProjectDiscussion } from './project-discussion.tsx'
import type { DiscussionSource, ScopeDirectory } from '../discussion.ts'
import type { DispatchIdentity } from '../dispatch-actions.ts'
import { Artifacts } from './topic-card.tsx'
import { conversationStatus } from './topic-model.ts'
import { useConversationLink, useEnvironmentCheck, usePeerSummary, useText } from './model.ts'

type Mode = 'discuss' | 'dispatch' | 'project'

export function SelectionActions({ registerActions, ...source }: SelectionProps) {
  const t = useText()
  const [mode, setMode] = useState<Mode>()
  const binding = usePluginDocState<ScopeDirectory | null>('scope-directory')
  const project = binding.status === 'ready' && binding.data
  const continueLabel = t('Continue in a project', '到项目中继续讨论')
  const discuss = t('Discuss separately', '单独讨论')
  const dispatch = t('Delegate to AI', '交给 AI')
  useLayoutEffect(() => registerActions([
    { id: 'discuss', label: discuss, icon: 'git-branch', onSelect: () => setMode('discuss') },
    ...(project ? [{ id: 'project-discussion', label: continueLabel, icon: 'message-square', onSelect: () => setMode('project') }] : []),
    { id: 'dispatch', label: dispatch, icon: 'arrow-up-right', onSelect: () => setMode('dispatch') },
  ]), [registerActions, discuss, dispatch, project, continueLabel])
  const close = (navigate = false) => { setMode(undefined); source.dismiss(navigate) }
  if (mode === 'project') return project && <ProjectDiscussion {...source} binding={project} close={close} />
  return mode && <SelectionDraft {...source} delegate={mode === 'dispatch'} heading={mode === 'dispatch' ? dispatch : discuss} close={close} />
}

type DialogProps = Omit<SelectionProps, 'registerActions'> & { delegate: boolean; heading: string; close: (navigate?: boolean) => void }

function SelectionDraft({ delegate, heading, conversationId, entryId, text, mobile, expectedScope, sourceIssue, close }: DialogProps) {
  const t = useText()
  const ctx = usePluginContext()
  const Draft = usePluginClientHost().conversationDraft
  const check = useEnvironmentCheck()
  const open = useConversationLink()
  const request = useRef<{ fingerprint: string; files: readonly File[]; requestId: string } | undefined>(undefined)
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
  const valid = result && !!result.profileId && !result.targetScope && result.scope !== undefined && result.scope?.pluginId === expectedScope?.pluginId && result.scope?.id === expectedScope?.id
    && result.conversationId === conversationId && result.reference.provider === ctx.pluginId && result.reference.target === expected
  if (query.ready && valid && !source) setSource(result)
  const problem = sourceIssue || (result && !valid ? t('Could not verify the discussion source.', '无法核实讨论来源。') : undefined)
  const issue = problem || (source && check(source.profileId, source.nodeId))
  const action: ConversationDraftAction | undefined = delegate ? {
    sourceConversationId: conversationId,
    label: t('Confirm delegation', '确认委托'),
    confirm: true,
    async submit(draft, files) {
      // Retry a lost response against the same peer, including the selected model, environment and files.
      const fingerprint = JSON.stringify(draft)
      if (request.current?.fingerprint !== fingerprint || request.current.files.length !== files.length || files.some((file, i) => file !== request.current?.files[i])) {
        const nonce = crypto.getRandomValues(new Uint32Array(4)).join('-')
        request.current = { fingerprint, files, requestId: `selection-${nonce}` }
      }
      const result = await ctx.callAction('dispatch', {
        sourceConversationId: conversationId, expectedScope, placement: 'inline', ...(entryId && { sourceEntryId: entryId }),
        ...draft, requestId: request.current.requestId,
      }, { files }) as DispatchIdentity
      if (result.scope?.pluginId !== expectedScope?.pluginId || result.scope?.id !== expectedScope?.id) {
        throw new Error(t('Conversation membership changed. Review the source.', '会话归属已变更，请核对原会话。'))
      }
      if (result.sourceConversationId !== conversationId || !isPosInt(result.targetConversationId) || result.targetConversationId === conversationId) {
        throw new Error(t('The result does not match this request.', '返回结果与本次请求不符。'))
      }
      return result.targetConversationId
    },
  } : undefined
  return <Draft action={action} initial={source?.profileId ? {
    profileId: source.profileId, nodeId: source.nodeId, cwd: source.cwd, draftScope: source.scope ?? undefined,
    text: !delegate && text.trimStart().startsWith('/') ? `> ${text}` : text, references: delegate ? [] : [source.reference],
  } : undefined} onAccepted={setTarget}>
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
