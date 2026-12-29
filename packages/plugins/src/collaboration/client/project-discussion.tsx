import { useRef, useState, useSyncExternalStore } from 'react'
import type { ContextReference, ConversationSelectionSlotProps, ConversationSummary, DraftScope } from '@helmx/protocol/browser'
import {
  ConversationPreview, selectionReference, formatErrorMessage, isConversationArchived, isPosInt, PluginQueryState, useDirectoryMembership, useGroupMemberPage, useConversationAttention, useConversationSummaries,
  usePluginAction, usePluginClientHost, usePluginContext, usePluginDocState, usePluginQuery,
} from '@helmx/plugin-client'
import { Badge, Button, Callout, CopyButton, Select, Stack, ToolDetailText } from '@helmx/ui'
import type { CollaborationRevision } from '../../collaboration.ts'
import type { DiscussionSource, ScopeDirectory } from '../discussion.ts'
import { sameScope, useConversationLink, useRootSummary, useText } from './model.ts'
import { discussionStatus } from './discussion-status.ts'
import { Artifacts } from './topic-card.tsx'
import type { Directory } from './topic-model.ts'

type Props = {
  retained?: ConversationSelectionSlotProps['retained']
  mobile?: boolean
  conversationId: number
  expectedScope?: DraftScope | null
  sourceIssue?: string
  entryId?: number
  callId?: string
  text?: string
  quotes?: readonly ContextReference[]
  targetScope?: DraftScope
  targetConversationId?: number
  close: (navigate?: boolean) => void
}

type Choice = { scope: DraftScope | null; recipient?: number }
const noSubscription = () => () => {}
const emptyConversations: ConversationSummary[] = []
const noConversations = () => emptyConversations

const availableRoot = (c: ConversationSummary) => c.parentConversationId === undefined && !isConversationArchived(c)
  && (c.ownedBy !== 'helmx' || !c.tags.includes('consult'))

export function DiscussionDialog({ retained, mobile, conversationId, expectedScope, sourceIssue, entryId, callId, text = '', quotes = [],
  targetScope, targetConversationId, close }: Props) {
  const t = useText()
  const title = t('Discuss separately', '单独讨论')
  const registry = usePluginDocState<ScopeDirectory | null>('scope-directory')
  const binding = registry.data
  const ctx = usePluginContext()
  const host = usePluginClientHost(), Draft = host.conversationDraft
  const jump = useConversationLink()
  const directory = usePluginDocState<Directory | null>(binding?.doc ?? 'scope-directory', binding?.pluginId)
  const data = binding ? directory.data : null
  const sourceMembership = useDirectoryMembership(binding?.pluginId, binding?.doc, directory.status === 'ready' ? data ?? undefined : undefined, [conversationId])
  const sourceId = binding ? sourceMembership.get(conversationId) : null
  const ready = registry.status === 'ready' && (!binding || (directory.status === 'ready' && !!data && sourceId !== undefined))
  // The menu has no composer snapshot. Capture its source once the directory is ready.
  const [scope, freeze] = useState(expectedScope)
  if (ready && scope === undefined) freeze(sourceId && binding ? { pluginId: binding.pluginId, id: sourceId } : null)
  const [selection, select] = useState<Choice>()
  const choice = selection ?? { scope: targetScope ?? scope ?? null, recipient: targetConversationId }
  const { recipient } = choice
  const projects = data?.groups.filter(g => !g.archived) ?? []
  const project = projects.find(g => g.id === choice.scope?.id)
  const discoverIndependent = ready && scope !== undefined && !choice.scope && !targetConversationId
  const read = discoverIndependent ? host.getConversationWorkingSet : noConversations
  const independent = useSyncExternalStore(discoverIndependent ? host.subscribeConversationWorkingSet : noSubscription, read, read)
  const projectMatches = project && choice.scope?.pluginId === binding?.pluginId
  const page = useGroupMemberPage(binding?.pluginId, binding?.doc,
    ready && !targetConversationId && projectMatches && data?.membership === 'session' ? project.id : undefined, data?.revision)
  const candidateIds = !ready ? [] : targetConversationId ? [targetConversationId] : projectMatches
    ? page.rows?.map(row => row.root.id) ?? Object.entries(data?.byConversation ?? {}).flatMap(([id, group]) => group === project.id && isPosInt(Number(id)) ? [Number(id)] : []) : []
  const destinationMembership = useDirectoryMembership(binding?.pluginId, binding?.doc, data ?? undefined,
    [...candidateIds, ...(recipient ? [recipient] : [])])
  const summaries = useConversationSummaries([conversationId, ...candidateIds, ...(recipient ? [recipient] : [])])
  const sourceState = summaries.byId.get(conversationId)
  const source = sourceState?.summary && availableRoot(sourceState.summary) ? sourceState.summary : undefined
  const recipientState = recipient ? summaries.byId.get(recipient) : undefined
  const waiting = !sourceState?.summary && !sourceState?.missing || !!recipient && (!recipientState?.summary && !recipientState?.missing || destinationMembership.pending)
  const canVerify = ready && scope !== undefined && !waiting && !(recipient && destinationMembership.error)
  const candidates = new Map(independent.map(c => [c.id, c]))
  for (const id of [...candidateIds, ...(recipient ? [recipient] : [])]) {
    const summary = summaries.byId.get(id)?.summary
    if (summary) candidates.set(id, summary)
    else candidates.delete(id)
  }
  const peers = [...candidates.values()].filter(c => availableRoot(c) && (!choice.scope || projectMatches)
    && c.id !== conversationId && (!targetConversationId || c.id === targetConversationId)
    && (!binding || (choice.scope || targetConversationId || c.id === recipient ? destinationMembership.get(c.id) === (choice.scope?.id ?? null) : !c.hasGroupMembership)) && (choice.scope || !c.hasGroupMembership))
    .sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || b.updatedAt - a.updatedAt || b.id - a.id)
  const existing = peers.find(c => c.id === recipient)
  const stale = t('Destination changed. Choose again.', '目标会话已变更，请重新选择。')
  const invalidSource = !source || (scope?.id ?? null) !== sourceId || (!scope && source.hasGroupMembership)
    || (scope && (scope.pluginId !== binding?.pluginId || !projects.some(p => p.id === scope.id)))
  const issue = sourceIssue || (!canVerify ? undefined : invalidSource ? t('Source unavailable or moved.', '来源会话不可用或归属已变更。')
    : choice.scope && (!project || choice.scope.pluginId !== binding?.pluginId) ? t('Project unavailable.', '目标项目不可用。')
    : recipient && !existing ? stale : undefined)
  const [target, setTarget] = useState<number>()
  const [view, setView] = useState<'chat' | 'artifacts'>('chat')
  const peer = useRootSummary(target, summary => summary)
  const facts = useConversationAttention(peer && canVerify && !issue && sameScope(scope, choice.scope) ? peer.id : null)
  const status = peer && discussionStatus(facts, peer, t)
  const route = {
    ...(choice.scope && (targetScope || !sameScope(choice.scope, scope)) && { targetScope: choice.scope }),
    ...(recipient && { targetConversationId: recipient }),
  }
  const input = { conversationId, expectedScope: scope, ...route, ...(entryId && { sourceEntryId: entryId }), ...(callId && { sourceCallId: callId }) }
  const [result, verify] = useState<DiscussionSource>()
  const query = usePluginQuery<DiscussionSource>('discussion_source', input, {
    enabled: canVerify && !issue && !target && !result,
  })
  function valid(result: DiscussionSource) {
    const ref = result.reference
    const base = `conversation:${conversationId}`
    return result.conversationId === conversationId && result.scope !== undefined && sameScope(scope, result.scope)
      && sameScope(result.targetScope, route.targetScope) && result.targetConversationId === recipient && ref?.provider === ctx.pluginId
      && (!route.targetScope || (ref.label === `#${conversationId}` && ref.hint === undefined))
      && (entryId ? ref.target === `${base}?entry=${entryId}` : callId ? new RegExp(`^${base}(?:\\?entry=[1-9][0-9]*)?$`).test(ref.target ?? '') : ref.target === base)
  }
  const mismatch = t('Could not verify the discussion source.', '无法核实讨论来源。')
  if (query.ready && query.data && valid(query.data)) verify(query.data)
  const verified = result && valid(result)
  const defaultsChanged = result && !recipient && (result.profileId !== (project?.profileId ?? (route.targetScope ? undefined : source?.profileId))
    || result.nodeId !== project?.nodeId || result.cwd !== project?.cwd)
  const problem = issue || (!canVerify ? undefined : (query.ready || result) && !verified ? mismatch
    : defaultsChanged ? t('Defaults changed. Reopen the draft.', '默认设置已变更，请重新打开草稿。') : undefined)
  const [error, setError] = useState<string>()
  const handoff = useRef<{ text: string; references: readonly ContextReference[] } | undefined>(undefined)
  const open = usePluginAction<DiscussionSource>({ onSuccess: next => {
    if (!canVerify || problem || !valid(next) || next.reference.id !== result?.reference.id || !recipient || !handoff.current) {
      setError(stale)
      return
    }
    try {
      jump(`conversation:${recipient}`, { draft: { ...handoff.current, expectedScope: choice.scope } })
      close(true)
    } catch (e) { setError(formatErrorMessage(e)) }
  } })
  function change(next: Choice) {
    verify(undefined)
    select(next)
    setError(undefined)
    open.clearError()
  }
  const locations = projects.map(g => ({ value: g.id, label: g.label }))
  const current = t('Independent', '独立会话')
  const again = t('Choose again', '重新选择')
  const go = t('Open conversation', '打开会话')
  const summaryError = [...summaries.byId.values()].find(state => state.loadError)?.loadError
  const loading = registry.status !== 'ready' ? registry : directory.status !== 'ready' && binding ? directory
    : !ready ? sourceMembership : destinationMembership.error || destinationMembership.pending ? destinationMembership : page.error || page.pending ? page : waiting || summaryError ? { error: summaryError, retry: summaries.reload } : !result ? query : undefined
  const leftBehind = [retained?.attachments && t('attachments', '附件'), retained?.references && t('resource references', '资源引用'),
    retained?.model && t('model override', '临时模型设置')].filter(Boolean).join(t(', ', '、'))
  const excerpts = quotes.map((ref, i) => ref.quote && route.targetScope
    ? selectionReference(ref.quote.text, { id: `selection-${i + 1}`, label: t('Selected text', '选中原文') }) : ref)
  return <Draft onAccepted={setTarget} initial={verified && canVerify && !defaultsChanged ? {
    destinationKey: JSON.stringify(route), profileId: existing?.profileId ?? result.profileId, draftScope: choice.scope ?? undefined,
    nodeId: recipient ? undefined : result.nodeId, cwd: recipient ? undefined : result.cwd,
    // The source title can be the selected message itself. Keep the link independent of quote removal.
    text, references: [quotes.length ? { ...result.reference, label: `#${conversationId}` } : result.reference, ...excerpts],
  } : undefined}>
    {(editor, sending, draft) => {
      const locked = sending || draft.anchored || open.pending
      const transferIssue = draft.hasFiles ? t('Return to New conversation to remove files. Add them in the destination composer.', '请切回「新建会话」移除附件，打开目标会话后再添加。')
        : draft.hasInputMeta ? t('Return to New conversation to review the active draft options.', '请切回「新建会话」处理已开启的草稿选项。')
        : draft.hasTemplate ? t('Return to New conversation to finish the template and convert it to text.', '请切回「新建会话」填写模板并转成文本。')
        : draft.text.trimStart().startsWith('/') ? t('Enter plain text without a slash command.', '请勿以斜杠命令开头。') : undefined
      return <ConversationPreview mobile={mobile} title={peer?.title || title} conversationId={target}
        closeDisabled={sending || open.pending} onClose={close} view={view} onViewChange={setView}
        draft={<Stack gap="sm">
          {ready && <Stack direction="horizontal" gap="sm" wrap>
            {(locations.length > 0 || choice.scope) && <Select className="flex-1" searchable aria-label={t('Location', '位置')}
              value={choice.scope ? project?.id ?? '' : ''} placeholder={choice.scope ? again : current} disabled={locked || !!targetScope}
              options={scope ? locations : [{ value: '', label: current }, ...locations]}
              onChange={e => change({ scope: e.target.value && binding ? { pluginId: binding.pluginId, id: e.target.value } : null })} />}
            <Select className="flex-1" searchable aria-label={t('Conversation', '会话')} disabled={locked}
              value={recipient ? existing ? String(recipient) : '' : 'new'} placeholder={waiting ? t('Loading…', '加载中…') : again}
              options={[{ value: 'new', label: t('New conversation', '新建会话') }, ...peers.map(c => ({ value: String(c.id), label: `${c.title} #${c.id}` }))]}
              onChange={e => change({ scope: choice.scope, recipient: e.target.value === 'new' ? undefined : Number(e.target.value) })} />
          </Stack>}
          {(page.previous || page.next) && <Stack direction="horizontal" gap="sm">
            <Button size="sm" disabled={locked || !page.previous} onClick={page.previous}>{t('Previous page', '上一页')}</Button>
            <Button size="sm" disabled={locked || !page.next} onClick={page.next}>{t('Next page', '下一页')}</Button>
          </Stack>}
          {leftBehind && <Callout tone="warn">{t(`Kept in the original draft only: ${leftBehind}.`, `${leftBehind}仅保留在原草稿中。`)}</Callout>}
          {problem ? <Callout tone="err">{problem}</Callout> : loading && <PluginQueryState query={loading} />}
          {(!canVerify || problem) && draft.text && <CopyButton text={draft.text} label={t('Copy draft', '复制草稿')} />}
          {verified && (recipient ? <>
            {draft.text && <ToolDetailText text={draft.text} />}
            {!!draft.references.length && <span className="text-muted truncate">{t('References', '引用')} · {draft.references.map(r => r.label).join(' · ')}</span>}
            <span className="text-muted">{t('Prefill only. Existing drafts are preserved.', '只预填到目标会话，保留已有草稿。')}</span>
            {(transferIssue || error || open.error) && <Callout tone="warn">{transferIssue || error || open.error}</Callout>}
            <Stack direction="horizontal" justify="end"><Button size="sm" variant="primary" pending={open.pending}
              disabled={!!problem || !canVerify || !!transferIssue || (!draft.text.trim() && !draft.references.length)}
              onClick={() => {
                setError(undefined)
                handoff.current = { text: draft.text, references: draft.references }
                void open.run('discussion_source', input)
              }}>{go}</Button></Stack>
          </> : <div inert={!!problem || !canVerify}>{editor}</div>)}
        </Stack>}
        status={status && <Badge tone={status.tone}>{status.label}</Badge>}
        artifacts={target && <DiscussionFiles conversationId={target} close={close} />} />
    }}
  </Draft>
}

function DiscussionFiles({ conversationId, close }: { conversationId: number; close: () => void }) {
  const revision = usePluginDocState<CollaborationRevision>('revision')
  return revision.data ? <Artifacts conversationId={conversationId} revision={revision.data} close={close} /> : <PluginQueryState query={revision} />
}
