import { useLayoutEffect, useRef, useState } from 'react'
import type { ContextReference, DraftScope } from '@helmx/protocol/browser'
import {
  ConversationPreview, selectionReference, formatErrorMessage, isConversationArchived, isPosInt, PluginQueryState, useConversations,
  usePluginAction, usePluginClientHost, usePluginContext, usePluginDocState, usePluginQuery, type ConversationDraftAction,
} from '@helmx/plugin-client'
import { Badge, Button, Callout, CopyButton, Select, Stack, ToolDetailText } from '@helmx/ui'
import type { CollaborationRevision } from '../../collaboration.ts'
import type { DiscussionSource, ScopeDirectory } from '../discussion.ts'
import type { DispatchIdentity, DispatchInput } from '../dispatch-actions.ts'
import { sameScope, useConversationLink, usePeerSummary, useText } from './model.ts'
import { Artifacts } from './topic-card.tsx'
import { conversationStatus, type Directory } from './topic-model.ts'

type Props = {
  delegate?: boolean
  mobile?: boolean
  conversationId: number
  expectedScope?: DraftScope | null
  sourceIssue?: string
  entryId?: number
  callId?: string
  text?: string
  selection?: ContextReference
  targetScope?: DraftScope
  targetConversationId?: number
  close: (navigate?: boolean) => void
}

type Choice = { scope: DraftScope | null; recipient?: number }

export function DiscussionDialog({ delegate, mobile, conversationId, expectedScope, sourceIssue, entryId, callId, text = '', selection: selected,
  targetScope, targetConversationId, close }: Props) {
  const t = useText()
  const title = delegate ? t('Delegate to AI', '交给 AI') : t('Discuss separately', '单独讨论')
  const registry = usePluginDocState<ScopeDirectory | null>('scope-directory')
  const binding = registry.data
  const ctx = usePluginContext()
  const Draft = usePluginClientHost().conversationDraft
  const jump = useConversationLink()
  const conversations = useConversations()
  const directory = usePluginDocState<Directory | null>(binding?.doc ?? 'scope-directory', binding?.pluginId)
  const data = binding ? directory.data : null
  const ready = registry.status === 'ready' && (!binding || (directory.status === 'ready' && !!data))
  const sourceId = data?.byConversation[conversationId]
  // The menu has no composer snapshot. Capture its source once the directory is ready.
  const [scope, freeze] = useState(expectedScope)
  if (ready && scope === undefined) freeze(sourceId && binding ? { pluginId: binding.pluginId, id: sourceId } : null)
  const [selection, select] = useState<Choice>()
  const choice = selection ?? { scope: targetScope ?? scope ?? null, recipient: targetConversationId }
  const { recipient } = choice
  const projects = data?.groups.filter(g => !g.archived) ?? []
  const project = projects.find(g => g.id === choice.scope?.id)
  const available = conversations.filter(c => c.parentConversationId === undefined && !isConversationArchived(c) && (c.ownedBy !== 'helmx' || !c.tags.includes('consult')))
  const source = available.find(c => c.id === conversationId)
  const peers = available.filter(c => (!choice.scope || (project && choice.scope.pluginId === binding?.pluginId))
    && c.id !== conversationId && (!targetConversationId || c.id === targetConversationId)
    && data?.byConversation[c.id] === choice.scope?.id && (choice.scope || !c.hasGroupMembership))
  const existing = peers.find(c => c.id === recipient)
  const stale = t('Destination changed. Choose again.', '目标会话已变更，请重新选择。')
  const invalidSource = !source || scope?.id !== sourceId || (!scope && source.hasGroupMembership)
    || (scope && (scope.pluginId !== binding?.pluginId || !projects.some(p => p.id === scope.id)))
  const issue = sourceIssue || (!ready ? undefined : invalidSource ? t('Source unavailable or moved.', '来源会话不可用或归属已变更。')
    : choice.scope && (!project || choice.scope.pluginId !== binding?.pluginId) ? t('Project unavailable.', '目标项目不可用。')
    : recipient && !existing ? stale : undefined)
  const [target, setTarget] = useState<number>()
  const [view, setView] = useState<'chat' | 'artifacts'>('chat')
  const peer = usePeerSummary(target)
  const status = peer && conversationStatus(peer, t)
  const route = {
    ...(choice.scope && (targetScope || !sameScope(choice.scope, scope)) && { targetScope: choice.scope }),
    ...(recipient && { targetConversationId: recipient }),
  }
  const placement = { expectedScope: scope, ...route, ...(entryId && { sourceEntryId: entryId }) }
  const input = { conversationId, ...placement, ...(callId && { sourceCallId: callId }) }
  const [result, verify] = useState<DiscussionSource>()
  const query = usePluginQuery<DiscussionSource>('discussion_source', input, {
    enabled: ready && scope !== undefined && !issue && !target && !result,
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
  const problem = issue || (!ready ? undefined : (query.ready || result) && !verified ? mismatch
    : defaultsChanged ? t('Defaults changed. Reopen the draft.', '默认设置已变更，请重新打开草稿。') : undefined)
  const [error, setError] = useState<string>()
  const handoff = useRef<{ text: string; references: readonly ContextReference[] } | undefined>(undefined)
  const open = usePluginAction<DiscussionSource>({ onSuccess: next => {
    if (!ready || problem || !valid(next) || next.reference.id !== result?.reference.id || !recipient || !handoff.current) {
      setError(stale)
      return
    }
    try {
      jump(`conversation:${recipient}`, { draft: handoff.current })
      close(true)
    } catch (e) { setError(formatErrorMessage(e)) }
  } })
  const action = useDelegation({ sourceConversationId: conversationId, ...placement }, problem || (!verified || !ready ? stale : undefined))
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
  const loading = registry.status !== 'ready' ? registry : !ready ? directory : !result ? query : undefined
  const quote = selected?.quote && route.targetScope
    ? selectionReference(selected.quote.text, { id: 'selection', label: t('Selected text', '选中原文') }) : selected
  return <Draft action={delegate ? action : undefined} onAccepted={setTarget} initial={verified && !defaultsChanged ? {
    destinationKey: JSON.stringify(route), profileId: existing?.profileId ?? result.profileId, draftScope: choice.scope ?? undefined,
    nodeId: recipient ? undefined : result.nodeId, cwd: recipient ? undefined : result.cwd,
    text: !delegate && quote ? '' : text, references: delegate ? [] : quote ? [result.reference, quote] : [result.reference],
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
              value={recipient ? existing ? String(recipient) : '' : 'new'} placeholder={again}
              options={[{ value: 'new', label: t('New conversation', '新建会话') }, ...peers.map(c => ({ value: String(c.id), label: `${c.title} #${c.id}` }))]}
              onChange={e => change({ scope: choice.scope, recipient: e.target.value === 'new' ? undefined : Number(e.target.value) })} />
          </Stack>}
          {problem ? <Callout tone="err">{problem}</Callout> : loading && <PluginQueryState query={loading} />}
          {(!ready || problem) && draft.text && <CopyButton text={draft.text} label={t('Copy draft', '复制草稿')} />}
          {verified && (recipient && !delegate ? <>
            {draft.text && <ToolDetailText text={draft.text} />}
            {!!draft.references.length && <span className="text-muted truncate">{t('References', '引用')} · {draft.references.map(r => r.label).join(' · ')}</span>}
            <span className="text-muted">{t('Prefill only. Existing drafts are preserved.', '只预填到目标会话，保留已有草稿。')}</span>
            {(transferIssue || error || open.error) && <Callout tone="warn">{transferIssue || error || open.error}</Callout>}
            <Stack direction="horizontal" justify="end"><Button size="sm" variant="primary" pending={open.pending}
              disabled={!!problem || !ready || !!transferIssue || (!draft.text.trim() && !draft.references.length)}
              onClick={() => {
                setError(undefined)
                handoff.current = { text: draft.text, references: draft.references }
                void open.run('discussion_source', input)
              }}>{go}</Button></Stack>
          </> : <div inert={!!problem || !ready}>{editor}</div>)}
        </Stack>}
        status={status && <Badge tone={status.tone}>{status.label}</Badge>}
        artifacts={target && <DiscussionFiles conversationId={target} close={close} />} />
    }}
  </Draft>
}

type Placement = Pick<DispatchInput, 'sourceEntryId' | 'expectedScope' | 'targetScope' | 'targetConversationId'> & { sourceConversationId: number }

function retryKey<K>(keys: { get(k: K): string | undefined; set(k: K, id: string): void }, value: K) {
  let key = keys.get(value)
  if (!key) {
    key = crypto.getRandomValues(new Uint32Array(4)).join('-')
    keys.set(value, key)
  }
  return key
}

function useDelegation(input: Placement, problem?: string): ConversationDraftAction {
  const ctx = usePluginContext()
  const t = useText()
  const { sourceConversationId: conversationId, expectedScope: scope, targetConversationId: recipient, targetScope } = input
  const shared = targetScope && !sameScope(targetScope, scope) ? undefined : scope
  const currentProblem = useRef(problem)
  useLayoutEffect(() => { currentProblem.current = problem }, [problem])
  // A lost response must retry the same destination, complete payload and local file selection.
  const requests = useRef(new Map<string, string>())
  const fileKeys = useRef(new WeakMap<File, string>())
  return {
    sourceConversationId: conversationId, label: t('Confirm delegation', '确认委托'), confirm: true, fixedConfiguration: !!recipient,
    async submit(draft, files) {
      if (currentProblem.current) throw new Error(currentProblem.current)
      const payload = recipient ? { text: draft.text, ...(draft.references && { references: draft.references }) } : draft
      const params = { ...input, placement: 'inline', ...payload }
      const fingerprint = JSON.stringify([params, files.map(file => retryKey(fileKeys.current, file))])
      const requestId = `selection-${retryKey(requests.current, fingerprint)}`
      const receipt = await ctx.callAction('dispatch', { ...params, requestId }, { files }) as DispatchIdentity
      if (!sameScope(receipt.scope, shared) || receipt.sourceConversationId !== conversationId
        || !isPosInt(receipt.targetConversationId) || receipt.targetConversationId === conversationId || (recipient && receipt.targetConversationId !== recipient)) {
        throw new Error(t('The result does not match this request.', '返回结果与本次请求不符。'))
      }
      if (currentProblem.current) {
        throw new Error(t('Delegation accepted, but the destination changed. Check work history.', '委托已受理，但归属已变更。请在工作记录中核对。'))
      }
      return receipt.targetConversationId
    },
  }
}

function DiscussionFiles({ conversationId, close }: { conversationId: number; close: () => void }) {
  const revision = usePluginDocState<CollaborationRevision>('revision')
  return revision.data ? <Artifacts conversationId={conversationId} revision={revision.data} close={close} /> : <PluginQueryState query={revision} />
}
