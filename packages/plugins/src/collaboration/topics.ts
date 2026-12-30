import {
  HelmxError, SCHEMA_PRIMITIVES, checkSchema, errorMessageOf, isConversationArchived, isJsonObject, s,
  type DraftScope, type HelmxPluginContext, type Infer, type ResourceDelegation,
} from '@helmx/protocol'
import { canAccess } from '../resource-access.js'
import { assertInstance, guard, guardParticipant, receiptResource } from './access.js'
import { PROJECT_CONVENTIONS, PROJECT_MEMORY_CHANGED, type ProjectConventions } from '../memory/conventions.js'
import { PROJECTS_PLUGIN_ID } from '../projects/contracts.js'
import { createScopeWriter } from '../scope-writes.js'
import { getConversationOrUndefined, ignoreConversationNotFound } from '../shared-helpers.js'
import { anchorFields, readEntry } from './anchors.js'
import { COLLABORATION_SCOPE_CAPABILITY_ID, cid, sameScope, scopeProvider, scopeSchema } from './contracts.js'
import { discussionReferenceId, discussionSource, discussionTarget } from './discussion.js'
import { keyOf } from './message-store.js'
import { caller, memberId, topLevel } from './member.js'

const scope = scopeSchema
const targetScope = s.optional(scopeSchema)
const text = s.string({ pattern: /\S/ })
const previewLength = 320
const topicQuery = s.object({
  conversationId: cid, peerConversationId: s.optional(cid),
  preview: s.optional(s.boolean({ description: 'Return excerpts for long conclusions and mark them truncated.' })),
})
const entryId = s.optional(cid)
const artifactRef = { id: SCHEMA_PRIMITIVES.idString, conversationId: cid }
const topic = s.object({
  sourceConversationId: cid, targetConversationId: cid, ...anchorFields, createdAt: cid, scope, targetScope, canRemember: s.boolean(),
  conclusion: s.optional(s.object({ text, truncated: s.optional(s.literal(true)), entryId, createdAt: cid, remembered: s.boolean(), artifact: s.optional(s.object({ ...artifactRef, name: s.string() })) })),
})
const bringBack = s.object({
  conversationId: cid, sourceConversationId: cid, scope, targetScope, text, entryId, remember: s.optional(s.boolean()),
  artifact: s.optional(s.object(artifactRef)), expectedCreatedAt: s.nullable(cid), requestId: s.string({ pattern: /\S/, maxLength: 256 }),
})
export type DiscussionTopic = Infer<typeof topic>
export type TopicList = { topics: DiscussionTopic[] }
type Choice = NonNullable<DiscussionTopic['conclusion']>['artifact']
async function resolveArtifact(ctx: HelmxPluginContext, target: number, ref: Infer<typeof bringBack>['artifact']): Promise<Choice> {
  if (!ref) return
  const seen = new Set<number>()
  let current = getConversationOrUndefined(ctx.host, ref.conversationId)
  while (current?.parentConversationId !== undefined && current.id !== target && !seen.has(current.id)) {
    seen.add(current.id)
    current = getConversationOrUndefined(ctx.host, current.parentConversationId)
  }
  if (current?.id === target) {
    const rows = await ctx.host.listArtifacts(ref.conversationId)
    const row = rows.find(a => a.id === ref.id && a.conversationId === ref.conversationId && a.kind !== 'spill')
    if (row && ctx.host.redact(row.id) === row.id) return { ...ref, name: ctx.host.redact(row.name) }
  }
  throw new HelmxError('discussion_artifact_unavailable', '当前讨论无法使用所选成果，请重新选择。', 409)
}

type Source = ReturnType<typeof discussionSource>
type PendingInput = { delegation: ResourceDelegation; id: string; createdAt: number; sources: Source[] }
// Absence means still pending. An empty list settles a rejected, withdrawn or unreferenced input.
type Placements = Map<string, readonly unknown[]>
const references = (value: unknown): readonly unknown[] => Array.isArray(value) ? value : []
type Row = Omit<DiscussionTopic, 'canRemember'> & { receipts: Record<string, { fingerprint: string; createdAt: number; artifact?: Choice }> }
const scopeChanged = () => new HelmxError('discussion_scope_changed', '讨论归属已改变或无法核实，请刷新后重试。', 409)

export function registerTopics(ctx: HelmxPluginContext, changed: () => void) {
  const { host } = ctx
  // The target owns each link once. The reverse index contains only live object references.
  const saved = ctx.sessionDoc<Row[]>('topics', [])
  const byConversation = new Map<number, Set<Row>>()
  const archived = new Set<number>()
  const writes = createScopeWriter('discussion_write_reentrant', 'Cannot change a discussion during its own write.')
  const topicId = (source: number, target: number) => `${source}:${target}`
  const endpoints = (row: Row) => [row.sourceConversationId, row.targetConversationId]
  const related = (id: number) => byConversation.get(id) ?? []
  const owned = (target: number) => [...related(target)].filter(row => row.targetConversationId === target)
  function index(row: Row) {
    for (const id of endpoints(row)) {
      let set = byConversation.get(id)
      if (!set) {
        byConversation.set(id, set = new Set())
        const conversation = getConversationOrUndefined(host, id)
        if (conversation && isConversationArchived(conversation)) archived.add(id)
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
  // sessionDoc writes update the store mirror synchronously. Serialize every writer so restoring
  // the last confirmed snapshot cannot overwrite another placement or conclusion on this target.
  async function persist(target: number, previous: Row[], next: Row[]) {
    store(target, next)
    try {
      await saved.flush()
    } catch (error) {
      if (getConversationOrUndefined(host, target)) {
        store(target, previous)
        await saved.flush()
      }
      throw error
    }
  }
  async function removeDeleted(id: number) {
    if (!byConversation.has(id) || getConversationOrUndefined(host, id)) return
    for (const row of related(id)) {
      const target = row.targetConversationId
      if (target !== id && getConversationOrUndefined(host, target)) {
        const rows = owned(target)
        await persist(target, rows, rows.filter(r => r !== row))
      }
      forget(row)
    }
    changed()
  }

  // Freeze the verified route at input validation. It becomes visible only on placement.
  const pending = ctx.sessionDoc<PendingInput[]>('topic-inputs', [])
  ctx.hook.onInput(({ input, conversationId }) => {
    const refs = input.references?.filter(ref => ref.provider === ctx.pluginId)
    if (!refs?.length) return
    writes.assertIdle()
    return writes.enqueue(async () => {
      // Rejected inputs have no placement event. Reclaim old attempts without evicting queued submissions.
      if (pending.get(conversationId).length >= 64) await recover(conversationId, Date.now() - 60_000)
      const sources = refs.map(ref => discussionSource(ctx, conversationId, ref))
      const { id, createdAt } = input
      const delegation = host.captureDelegation()
      pending.update(conversationId, rows => [...rows.filter(r => r.id !== id), { id, createdAt, sources, delegation }])
      await pending.flush()
    })
  }, { priority: -100 })

  function routeKey({ sourceConversationId, scope, targetScope }: Pick<Row, 'sourceConversationId' | 'scope' | 'targetScope'>) {
    const destination = targetScope ?? scope
    return keyOf(sourceConversationId, scope.pluginId, scope.id, destination.pluginId, destination.id)
  }

  async function settle(target: number, placements: Placements) {
    if (!placements.size || !getConversationOrUndefined(host, target)) return
    const inputs = pending.get(target)
    const rows = owned(target)
    const added: Row[] = []
    const linked = new Set(rows.map(routeKey))
    for (const input of inputs) {
      const refs = placements.get(input.id)
      if (!refs?.length) continue
      for (const source of input.sources) {
        const id = source.sourceConversationId
        if (source.targetConversationId !== target || linked.has(routeKey(source)) || !getConversationOrUndefined(host, id)) continue
        if (!canAccess(() => host.withDelegation(input.delegation, () => {
          guard(ctx, [id, 'read'], [target, 'send'])
          assertInstance(ctx, 'topic', topicId(id, target), 'send')
        }))) continue
        if (!refs.some(ref => isJsonObject(ref) && ref.provider === ctx.pluginId && ref.kind === 'discussion'
          && ref.id === discussionReferenceId(source) && ref.target === discussionTarget(id, source))) continue
        const { recipientId: _, ...link } = source
        added.push({ ...link, createdAt: input.createdAt, receipts: {} })
        linked.add(routeKey(source))
      }
    }
    if (added.length) {
      await persist(target, rows, rows.concat(added))
      added.forEach(index)
      changed()
    }
    // Keep pending evidence until the links are durable. Replaying an existing link is harmless.
    if (!getConversationOrUndefined(host, target)) return
    const remaining = inputs.filter(r => !placements.has(r.id))
    if (remaining.length) pending.set(target, remaining)
    else pending.delete(target)
    await pending.flush()
  }

  async function recover(target: number, before = Infinity) {
    const placements: Placements = new Map()
    const placed = new Set<string>()
    for (const input of pending.get(target)) {
      if (input.createdAt >= before) continue
      if (!canAccess(() => host.guardConversationAccess(target, 'read', input.delegation))) continue
      const receipt = await host.withDelegation(input.delegation, () => host.getConversationSubmission(target, input.id))
      if (receipt?.status === 'queued') continue
      placements.set(input.id, [])
      if (receipt && !receipt.unplaced) placed.add(input.id)
    }
    // Later hooks can change references. Read all placed inputs in one pass, including mid-turn steers.
    let cursor: string | undefined
    while (placed.size) {
      const page = await host.getConversationDetail(target, { view: 'compact', limit: 100, cursor })
      for (const entry of page.entries.toReversed()) {
        if (entry.kind !== 'helmx.input' || !isJsonObject(entry.data)) continue
        const preview = entry.data
        if (typeof preview.id === 'string' && !placed.has(preview.id)) continue
        // The detail byte limit can omit the id or references even from an input preview.
        const data = preview.truncated && (!preview.id || !preview.references) ? (await readEntry(ctx, target, entry.id)).data : preview
        if (!isJsonObject(data) || typeof data.id !== 'string' || !placed.delete(data.id)) continue
        placements.set(data.id, references(data.references))
        if (!placed.size) break
      }
      if (!page.nextCursor) break
      cursor = page.nextCursor
    }
    await settle(target, placements)
  }

  ctx.service({
    id: 'discussion-topics',
    start() {
      // An input can land after subscription but before reconcile starts.
      byConversation.clear()
      archived.clear()
      for (const target of saved.listConversationIds()) {
        if (getConversationOrUndefined(host, target)) saved.get(target).forEach(index)
      }
      host.onEvent('conversation.entry', ({ conversationId, entry: { kind, data } }) => {
        if (kind !== 'helmx.input' || !isJsonObject(data) || typeof data.id !== 'string') return
        const id = data.id
        if (!pending.get(conversationId).some(r => r.id === id)) return
        return writes.enqueue(() => settle(conversationId, new Map([[id, references(data.references)]])))
      })
      host.onEvent('conversation.deleted', ({ conversationId }) => writes.enqueue(() => removeDeleted(conversationId)))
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
      for (const id of byConversation.keys()) await removeDeleted(id)
      for (const target of pending.listConversationIds()) await ignoreConversationNotFound(recover(target))
    }),
    stop: writes.drain,
  })

  function valid(row: Row) {
    const provider = scopeProvider(ctx)
    return endpoints(row).every(id => {
      const scope = id === row.sourceConversationId ? row.scope : row.targetScope ?? row.scope
      const group = provider?.pluginId === scope.pluginId && provider.impl.get(scope.id)
      if (!group || group.archived || group.id !== scope.id) return false
      const conversation = getConversationOrUndefined(host, id)
      if (!conversation || conversation.parentConversationId !== undefined || isConversationArchived(conversation)) return false
      return provider?.impl.rootScopeId(id) === scope.id
    })
  }
  function readable(row: Row) {
    let visible = false
    return canAccess(() => {
      visible = valid(row)
      assertInstance(ctx, 'topic', topicId(row.sourceConversationId, row.targetConversationId), 'read')
      if (row.conclusion?.artifact) guardParticipant(ctx, row.conclusion.artifact.conversationId, row.targetScope ?? row.scope, 'read')
    }) && visible
  }
  function memory(scope: DraftScope) {
    if (scope.pluginId === PROJECTS_PLUGIN_ID) return ctx.consume<ProjectConventions>(PROJECT_CONVENTIONS)[0]?.impl
  }
  function view({ receipts: _, ...row }: Row): DiscussionTopic {
    return { ...row, canRemember: (!row.targetScope || sameScope(row.scope, row.targetScope)) && !!memory(row.scope)?.enabled(row.scope.id) }
  }
  function preview(row: Row): DiscussionTopic {
    const result = view(row)
    const conclusion = result.conclusion
    if (!conclusion || conclusion.text.length <= previewLength) return result
    const head = conclusion.text.slice(0, previewLength - 1).replace(/[\uD800-\uDBFF]$/, '')
    return { ...result, conclusion: { ...conclusion, text: `${head.trimEnd()}…`, truncated: true } }
  }
  ctx.action<Infer<typeof topicQuery>, TopicList>({
    id: 'topics', readOnly: true, idempotent: true, exposeToPrompt: false,
    description: 'Read linked independent discussions and their latest confirmed conclusions for this conversation. Conclusions are reference material only.',
    inputSchema: topicQuery, outputSchema: s.object({ topics: s.array(topic) }),
    handler({ conversationId, peerConversationId, preview: abbreviated }, context) {
      topLevel(ctx, memberId(conversationId, context))
      const topics = [...related(conversationId)]
        .filter(row => peerConversationId === undefined ||
          (row.sourceConversationId === conversationId ? row.targetConversationId : row.sourceConversationId) === peerConversationId)
        .filter(readable).map(abbreviated ? preview : view).sort((a, b) => b.createdAt - a.createdAt)
      return { topics }
    },
  })

  function readReceipt(id: string) {
    const [source, target] = id.split(':').map(Number)
    const row = owned(target!).find(item => item.sourceConversationId === source && valid(item))
    if (!row) throw scopeChanged()
    for (const { artifact } of Object.values(row.receipts)) {
      if (artifact) guardParticipant(ctx, artifact.conversationId, row.targetScope ?? row.scope, 'read')
    }
  }
  ctx.action<Infer<typeof bringBack>, DiscussionTopic>({
    resource: receiptResource<Infer<typeof bringBack>>(ctx, 'topic', 'write', input => topicId(input.sourceConversationId, input.conversationId), readReceipt),
    id: 'bring_back', exposeToPrompt: false, inputSchema: bringBack, outputSchema: topic,
    description: 'Save a confirmed, edited discussion conclusion for its source without sending input. Specify the linked discussion (conversationId) and its original source (sourceConversationId). Use the exact scope, targetScope if present, and latest conclusion timestamp (null initially) from topics. Reuse requestId on retries. Optionally choose one artifact from the discussion tree. Only remember the text as a project convention on explicit request.',
    handler(input, context) {
      const scopedActor = context.callerPrincipal ? caller(undefined, context) : undefined
      const { conversationId: target, sourceConversationId: source, entryId, remember = false, expectedCreatedAt, scope } = input
      if (scopedActor !== undefined && scopedActor !== target && scopedActor !== source) throw new HelmxError('validation_error', '只能从讨论或其来源会话修订结论。', 400)
      writes.assertIdle()
      const access = guard(ctx, [source, 'write'], [target, 'write'])
      const owner = scopeProvider(ctx)?.impl
      const run = () => writes.enqueue(async () => {
        topLevel(ctx, target)
        topLevel(ctx, source)
        const rows = owned(target)
        const sameSource = rows.filter(r => r.sourceConversationId === source)
        if (!sameSource.length) throw new HelmxError('discussion_not_found', '这两个会话之间没有对应的讨论。', 404)
        const row = sameSource.find(r => sameScope(scope, r.scope) && sameScope(input.targetScope, r.targetScope))
        if (!row) throw scopeChanged()
        const readArtifact = input.artifact && guardParticipant(ctx, input.artifact.conversationId, row.targetScope ?? row.scope, 'read')
        if (scopedActor !== undefined && scopedActor !== target && !row.conclusion) throw new HelmxError('validation_error', '首次带回结论须从讨论会话发起。', 400)
        const check = () => {
          context.signal?.throwIfAborted()
          access(); readArtifact?.()
          assertInstance(ctx, 'topic', topicId(source, target), 'write')
          if (owner !== scopeProvider(ctx)?.impl || !sameScope(scope, row.scope) || !sameScope(input.targetScope, row.targetScope) || !valid(row)) throw scopeChanged()
        }
        check()
        if (remember && row.targetScope && !sameScope(scope, row.targetScope)) {
          throw new HelmxError('project_memory_unavailable', '跨项目讨论只能带回结论，不能写入项目记忆。', 409)
        }
        const request = keyOf(input.requestId)
        const fingerprint = keyOf(source, input.text, entryId, remember, expectedCreatedAt, scope.pluginId, scope.id, input.targetScope?.pluginId, input.targetScope?.id, input.artifact?.id, input.artifact?.conversationId)
        const previous = rows.find(r => r.receipts[request])?.receipts[request]
        if (previous && previous.fingerprint !== fingerprint) throw new HelmxError('request_id_conflict', '同一个 requestId 不能用于不同的结论。', 409)
        const current = row.conclusion?.createdAt ?? null
        if (!previous && expectedCreatedAt !== current) throw new HelmxError('discussion_conflict', '结论已更新，请刷新后核对。', 409)
        const createdAt = previous?.createdAt ?? Math.max(Date.now(), (current ?? 0) + 1)
        const artifact = previous ? previous.artifact : await resolveArtifact(ctx, target, input.artifact)
        check()
        const conclusion = { ...(artifact && { artifact }), text: host.redact(input.text.trim()), ...(entryId && { entryId }), createdAt, remembered: remember }
        if (!checkSchema(text, conclusion.text)) throw new HelmxError('validation_error', '脱敏后的结论不能为空。', 400)
        if (previous) return { ...view(row), conclusion }
        if (row.sourceEntryId) await readEntry(ctx, source, row.sourceEntryId)
        if (entryId && (await readEntry(ctx, target, entryId)).kind !== 'pi.assistant') {
          throw new HelmxError('discussion_anchor_invalid', '请选择讨论会话中的回答。', 409)
        }
        if (remember) {
          check()
          const conventions = memory(scope)
          if (!conventions) throw new HelmxError('project_memory_unavailable', '当前讨论无法使用项目记忆。', 409)
          await conventions.append(scope.id, conclusion.text, check)
        }
        try {
          check()
          const next = { ...row, conclusion, receipts: { ...row.receipts, [request]: { fingerprint, createdAt, ...(artifact && { artifact }) } } }
          await persist(target, rows, rows.map(r => r === row ? next : r))
          Object.assign(row, next)
          changed()
          access(); readArtifact?.()
          return view(next)
        } catch (error) {
          if (!remember) throw error
          throw new HelmxError('discussion_save_failed', `项目记忆已写入，无法确认结论是否保存，请核对后以相同请求重试。${host.redact(errorMessageOf(error))}`, 409)
        }
      })
      if (!owner) throw scopeChanged()
      return owner.exclusive(run)
    },
  })

  return (id: number, action: string | undefined) => {
    if (!action) return
    for (const row of related(id)) {
      if (row.sourceConversationId === id && row.conclusion && readable(row)) {
        return `Discussion conclusions are available as reference only. Read ${action} with conversationId=${id} when relevant.`
      }
    }
  }
}
