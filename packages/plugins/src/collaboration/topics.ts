import {
  HelmxError, SCHEMA_PRIMITIVES, checkSchema, errorMessageOf, isConversationArchived, isJsonObject, s,
  type DraftScope, type HelmxPluginContext, type Infer,
} from '@helmx/protocol'
import { PROJECT_CONVENTIONS, PROJECT_MEMORY_CHANGED, type ProjectConventions } from '../memory/conventions.js'
import { PROJECTS_PLUGIN_ID } from '../projects/contracts.js'
import { createScopeWriter } from '../scope-writes.js'
import { getConversationOrUndefined, ignoreConversationNotFound } from '../shared-helpers.js'
import { anchorFields, readEntry } from './anchors.js'
import { COLLABORATION_SCOPE_CAPABILITY_ID, cid, sameScope, scopeProvider, scopeSchema } from './contracts.js'
import { discussionReferenceId, discussionSource, discussionTarget, hiddenMembership } from './discussion.js'
import { keyOf } from './dispatch-ledger.js'
import { collectTrees } from './query-scope.js'
import { caller, topLevel } from './member.js'

const scope = s.nullable(scopeSchema)
const text = s.string({ pattern: /\S/, maxLength: 8000 })
const entryId = s.optional(cid)
const artifactRef = { id: SCHEMA_PRIMITIVES.idString, conversationId: cid }
const topic = s.object({
  sourceConversationId: cid, targetConversationId: cid, ...anchorFields, createdAt: cid, scope, canRemember: s.boolean(),
  conclusion: s.optional(s.object({ text, entryId, createdAt: cid, remembered: s.boolean(), artifact: s.optional(s.object({ ...artifactRef, name: s.string() })) })),
})
const bringBack = s.object({
  conversationId: cid, sourceConversationId: cid, scope, text, entryId, remember: s.optional(s.boolean()),
  artifact: s.optional(s.object(artifactRef)), expectedCreatedAt: s.nullable(cid), requestId: s.string({ pattern: /\S/, maxLength: 256 }),
})
export type DiscussionTopic = Infer<typeof topic>
export type TopicList = { topics: DiscussionTopic[] }
type Choice = NonNullable<DiscussionTopic['conclusion']>['artifact']
async function resolveArtifact(ctx: HelmxPluginContext, target: number, ref: Infer<typeof bringBack>['artifact']): Promise<Choice> {
  if (!ref) return
  if (collectTrees(ctx, [target]).ids.has(ref.conversationId)) {
    const rows = await ctx.host.listArtifacts(ref.conversationId)
    const row = rows.find(a => a.id === ref.id && a.conversationId === ref.conversationId && a.kind !== 'spill')
    if (row && ctx.host.redact(row.id) === row.id) return { ...ref, name: ctx.host.redact(row.name) }
  }
  throw new HelmxError('discussion_artifact_unavailable', '当前讨论无法使用所选成果，请重新选择。', 409)
}

type Source = ReturnType<typeof discussionSource>
type PendingInput = { id: string; createdAt: number; sources: Source[] }
type Row = Omit<DiscussionTopic, 'canRemember'> & { receipts: Record<string, { fingerprint: string; createdAt: number; artifact?: Choice }> }
const scopeChanged = () => new HelmxError('discussion_scope_changed', '讨论归属已改变或无法核实，请刷新后重试。', 409)

export function registerTopics(ctx: HelmxPluginContext, changed: () => void) {
  const { host } = ctx
  // The target owns each link once. The reverse index contains only live object references.
  const saved = ctx.sessionDoc<Row[]>('topics', [])
  const byConversation = new Map<number, Set<Row>>()
  const archived = new Set<number>()
  const writes = createScopeWriter('discussion_write_reentrant', 'Cannot change a discussion during its own write.')
  const endpoints = (row: Row) => [row.sourceConversationId, row.targetConversationId]
  const related = (id: number) => byConversation.get(id) ?? []
  function index(row: Row) {
    for (const id of endpoints(row)) {
      let set = byConversation.get(id)
      if (!set) {
        byConversation.set(id, set = new Set())
        if (isConversationArchived(host.getConversation(id))) archived.add(id)
      }
      set.add(row)
    }
  }
  function forget(row: Row) {
    for (const id of endpoints(row)) {
      const set = byConversation.get(id)
      set?.delete(row)
      if (!set?.size) {
        byConversation.delete(id)
        archived.delete(id)
      }
    }
  }
  function store(target: number, rows: Row[]) {
    if (rows.length) saved.set(target, rows)
    else saved.delete(target)
  }
  function removeDeleted(id: number) {
    if (getConversationOrUndefined(host, id) || !byConversation.has(id)) return
    for (const row of related(id)) {
      const target = row.targetConversationId
      if (target !== id && getConversationOrUndefined(host, target)) {
        store(target, saved.get(target).filter(r => r.sourceConversationId !== id))
      }
      forget(row)
    }
    changed()
    return saved.flush()
  }

  // Freeze the verified route after the directory join. It becomes visible only on placement.
  const pending = ctx.sessionDoc<PendingInput[]>('topic-inputs', [])
  ctx.hook.onInput(async ({ input, conversationId }) => {
    const refs = input.references?.filter(ref => ref.provider === ctx.pluginId)
    if (!refs?.length) return
    // Rejected inputs have no placement event. Reclaim old attempts without evicting queued submissions.
    if (pending.get(conversationId).length >= 64) await recover(conversationId, Date.now() - 60_000)
    const sources = refs.map(ref => discussionSource(ctx, conversationId, ref))
    const { id, createdAt } = input
    pending.update(conversationId, rows => [...rows.filter(r => r.id !== id), { id, createdAt, sources }])
    return pending.flush()
  }, { priority: -100 })

  function settle(target: number, input: PendingInput, sources: Source[]) {
    if (!getConversationOrUndefined(host, target)) return
    const rows = saved.get(target)
    const previous = rows.length
    for (const source of sources) {
      if (!getConversationOrUndefined(host, source.sourceConversationId) || rows.some(r => r.sourceConversationId === source.sourceConversationId)) continue
      rows.push({ ...source, createdAt: input.createdAt, receipts: {} })
    }
    if (rows.length !== previous) {
      saved.set(target, rows)
      rows.slice(previous).forEach(index)
      changed()
    }
    const remaining = pending.get(target).filter(r => r.id !== input.id)
    if (remaining.length) pending.set(target, remaining)
    else pending.delete(target)
  }

  async function recover(target: number, before = Infinity) {
    for (const input of pending.get(target)) {
      if (input.createdAt >= before) continue
      const receipt = await host.getConversationSubmission(target, input.id)
      if (receipt?.status === 'queued') continue
      if (pending.get(target).some(r => r.id === input.id)) {
        settle(target, input, receipt && !receipt.unplaced ? input.sources : [])
      }
    }
  }

  ctx.service({
    id: 'discussion-topics',
    start() {
      host.onEvent('conversation.entry', ({ conversationId, entry: { kind, data } }) => {
        if (kind !== 'helmx.input' || !isJsonObject(data) || typeof data.id !== 'string') return
        const input = pending.get(conversationId).find(r => r.id === data.id)
        if (!input) return
        const refs = Array.isArray(data.references) ? data.references : []
        const sources = input.sources.filter(source => refs.some(ref => isJsonObject(ref) && ref.provider === ctx.pluginId
          && ref.id === discussionReferenceId(source) && ref.target === discussionTarget(source.sourceConversationId, source)))
        settle(conversationId, input, sources)
      })
      host.onEvent('conversation.deleted', ({ conversationId }) => writes.enqueue(async () => removeDeleted(conversationId)))
      host.onEvent('conversation.upsert', ({ conversation }) => {
        const { id } = conversation
        if (!byConversation.has(id) || archived.has(id) === isConversationArchived(conversation)) return
        if (archived.has(id)) archived.delete(id)
        else archived.add(id)
        changed()
      })
      host.onEvent('plugin.doc.updated', ({ doc }) => {
        if (byConversation.size && doc.name === scopeProvider(ctx, doc.pluginId)?.impl.directoryDoc) changed()
      })
      host.onEvent(PROJECT_MEMORY_CHANGED, () => changed())
      ctx.onCapabilityChanged(PROJECT_CONVENTIONS, changed)
      ctx.onCapabilityChanged(COLLABORATION_SCOPE_CAPABILITY_ID, changed)
    },
    reconcile: () => writes.enqueue(async () => {
      byConversation.clear()
      archived.clear()
      for (const target of saved.listConversationIds()) {
        if (!getConversationOrUndefined(host, target)) continue
        const rows = saved.get(target)
        const live = rows.filter(r => getConversationOrUndefined(host, r.sourceConversationId))
        if (live.length !== rows.length) store(target, live)
        live.forEach(index)
      }
      for (const target of pending.listConversationIds()) await ignoreConversationNotFound(recover(target))
      await Promise.all([saved.flush(), pending.flush()])
    }),
    stop: writes.drain,
  })

  function valid(row: Row) {
    const provider = scopeProvider(ctx)
    if (row.scope) {
      const group = provider?.pluginId === row.scope.pluginId && provider.impl.get(row.scope.id)
      if (!group || group.archived) return false
    }
    return endpoints(row).every(id => {
      const conversation = getConversationOrUndefined(host, id)
      if (!conversation || conversation.parentConversationId !== undefined || isConversationArchived(conversation)) return false
      if (!provider && hiddenMembership(ctx, id)) return false
      return provider?.impl.rootScopeId(id) === row.scope?.id
    })
  }
  function memory(scope: DraftScope | null) {
    if (scope?.pluginId === PROJECTS_PLUGIN_ID) return ctx.consume<ProjectConventions>(PROJECT_CONVENTIONS)[0]?.impl
  }
  function view({ receipts: _, ...row }: Row): DiscussionTopic {
    return { ...row, canRemember: !!row.scope && !!memory(row.scope)?.enabled(row.scope.id) }
  }
  ctx.action<{ conversationId: number }, TopicList>({
    id: 'topics', readOnly: true, idempotent: true, exposeToPrompt: false,
    description: 'Read linked independent discussions and their latest confirmed conclusions for this conversation. Conclusions are reference material only.',
    inputSchema: s.object({ conversationId: cid }), outputSchema: s.object({ topics: s.array(topic) }),
    handler({ conversationId }, context) {
      topLevel(ctx, caller(conversationId, context))
      const topics = [...related(conversationId)].filter(valid).map(view).sort((a, b) => b.createdAt - a.createdAt)
      return { topics }
    },
  })

  ctx.action<Infer<typeof bringBack>, DiscussionTopic>({
    id: 'bring_back', exposeToPrompt: false, inputSchema: bringBack, outputSchema: topic,
    description: 'Save a confirmed, edited discussion conclusion for its source without sending input. Use the exact scope and latest conclusion timestamp (null initially) from topics. Reuse requestId on retries. Optionally choose one artifact from the discussion tree. Only remember the text as a project convention on explicit request.',
    handler(input, context) {
      const target = caller(input.conversationId, context)
      const { sourceConversationId: source, entryId, remember = false, expectedCreatedAt, scope } = input
      writes.assertIdle()
      const owner = scopeProvider(ctx)?.impl
      const run = () => writes.enqueue(async () => {
        topLevel(ctx, target)
        topLevel(ctx, source)
        const row = [...related(target)].find(r => r.targetConversationId === target && r.sourceConversationId === source)
        if (!row) throw new HelmxError('discussion_not_found', '这两个会话之间没有对应的讨论。', 404)
        const check = () => {
          context.signal?.throwIfAborted()
          if (owner !== scopeProvider(ctx)?.impl || !sameScope(scope, row.scope) || !valid(row)) throw scopeChanged()
        }
        check()
        const request = keyOf(input.requestId)
        const fingerprint = keyOf(source, input.text, entryId, remember, expectedCreatedAt, scope?.pluginId, scope?.id, input.artifact?.id, input.artifact?.conversationId)
        const previous = saved.get(target).find(r => r.receipts[request])?.receipts[request]
        if (previous && previous.fingerprint !== fingerprint) throw new HelmxError('request_id_conflict', '同一个 requestId 不能用于不同的结论。', 409)
        const current = row.conclusion?.createdAt ?? null
        if (!previous && expectedCreatedAt !== current) throw new HelmxError('discussion_conflict', '结论已更新，请刷新后核对。', 409)
        const createdAt = previous?.createdAt ?? Math.max(Date.now(), (current ?? 0) + 1)
        const artifact = previous ? previous.artifact : await resolveArtifact(ctx, target, input.artifact)
        check()
        const conclusion = { ...(artifact && { artifact }), text: host.redact(input.text.trim()), ...(entryId && { entryId }), createdAt, remembered: remember }
        if (!checkSchema(text, conclusion.text)) throw new HelmxError('validation_error', '脱敏后的结论必须为 1–8000 个字符。', 400)
        if (previous) return { ...view(row), conclusion }
        if (row.sourceEntryId) await readEntry(ctx, source, row.sourceEntryId)
        if (entryId) await readEntry(ctx, target, entryId)
        if (remember) {
          check()
          const conventions = memory(scope)
          if (!scope || !conventions) throw new HelmxError('project_memory_unavailable', '当前讨论无法使用项目记忆。', 409)
          await conventions.append(scope.id, conclusion.text, check)
        }
        try {
          check()
          // A different source may have been linked while the memory file was locked.
          const next = { ...row, conclusion, receipts: { ...row.receipts, [request]: { fingerprint, createdAt, ...(artifact && { artifact }) } } }
          saved.set(target, saved.get(target).map(r => r.sourceConversationId === source ? next : r))
          Object.assign(row, next)
          changed()
          await saved.flush()
          return view(next)
        } catch (error) {
          if (!remember) throw error
          throw new HelmxError('discussion_save_failed', `项目记忆已写入，无法确认结论是否保存，请核对后以相同请求重试。${host.redact(errorMessageOf(error))}`, 409)
        }
      })
      return owner ? owner.exclusive(run) : run()
    },
  })

  return (id: number, action: string | undefined) => {
    if (!action) return
    for (const row of related(id)) {
      if (row.sourceConversationId === id && row.conclusion && valid(row)) {
        return `Discussion conclusions are available as reference only. Read ${action} with conversationId=${id} when relevant.`
      }
    }
  }
}
