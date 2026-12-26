import {
  CONVERSATION_DTO_SCHEMAS, HELMX_CONTEXT_RESOLVER_CAPABILITY_ID, HelmxError, isConversationArchived, isJsonObject, s,
  type ContextReference, type DraftScope, type HelmxPluginContext, type Infer, type PluginContextResolver,
} from '@helmx/protocol'
import { cid, COLLABORATION_PLUGIN_ID, COLLABORATION_SCOPE_CAPABILITY_ID, expectedScopeSchema, hiddenMembership, matchesSourceScope, sameScope, scopeProvider, scopeSchema } from './contracts.js'
import { DISCUSSION_ACTION, DISCUSSION_TOOL, anchorFields, readAnchor, referenceId, verifyAnchor } from './anchors.js'
import { caller, topLevel } from './member.js'

export { DISCUSSION_ACTION, DISCUSSION_TOOL, hiddenMembership }
const singleLine = { minLength: 1, pattern: /^[^\x00-\x1f\x7f]+$/ }
const target = { targetScope: s.optional(scopeSchema), targetConversationId: s.optional(cid) }
const item = {
  title: s.string({ ...singleLine, maxLength: 120 }),
  description: s.optional(s.string({ ...singleLine, maxLength: 240, description: 'One short sentence to help the user choose this topic. Shown below the title.' })),
  draft: s.string({ pattern: /\S/, maxLength: 2000 }), ...target,
}
const bounds = { minItems: 1, maxItems: 5 }
const fields = { conversationId: cid, suggestions: s.array(s.object(item), bounds) }
const offered = s.array(s.object({ ...item, mainConversationId: s.optional(cid) }), bounds)
const suggestion = s.object({ ...fields, ...anchorFields, expectedScope: expectedScopeSchema })
// An explicit null distinguishes a standalone proposal from a replay missing its original scope.
const proposal = { conversationId: cid, suggestions: offered, scope: s.nullable(scopeSchema) }
export type ScopeDirectory = { pluginId: string; doc: string }
const presentation = s.object(proposal)
const sourceInput = s.object({ conversationId: cid, ...anchorFields, expectedScope: expectedScopeSchema, ...target, targetMain: s.optional(s.literal(true)) })
const destination = {
  conversationId: cid, scope: s.nullable(scopeSchema), reference: CONVERSATION_DTO_SCHEMAS.contextReference,
  ...target, profileId: s.optional(s.string()), nodeId: s.optional(s.string()), cwd: s.optional(s.string()),
}
const sourceOutput = s.object(destination)
const output = s.object({ ...destination, suggestions: offered })
export type DiscussionSource = Infer<typeof sourceOutput>
export type DiscussionSuggestion = Infer<typeof suggestion>
export type DiscussionProposal = Infer<typeof presentation>
export type DiscussionDestination = Infer<typeof output>

function sourceScope(ctx: HelmxPluginContext, id: number) {
  const provider = scopeProvider(ctx)
  const group = provider?.impl.resolve(id)
  if (provider?.impl.rootScopeId(id) !== group?.id) throw new HelmxError('discussion_scope_unavailable', '无法核实会话归属。', 409)
  const scope = provider && group ? { pluginId: provider.pluginId, id: group.id } : null
  return { provider, group, scope }
}

function sourceId(id: number, scope: DraftScope | null) {
  return scope ? `${id}/${scope.pluginId}/${scope.id}` : String(id)
}

export function discussionTarget(id: number, { sourceEntryId }: { sourceEntryId?: number }) {
  return `conversation:${id}${sourceEntryId ? `?entry=${sourceEntryId}` : ''}`
}

export function discussionReferenceId(source: ReturnType<typeof discussionSource>) {
  return referenceId(sourceId(source.sourceConversationId, source.scope), source)
}

function available(ctx: HelmxPluginContext, id: number) {
  const conversation = topLevel(ctx, id)
  if (isConversationArchived(conversation)) throw new HelmxError('conversation_archived', `Restore conversation #${id} before discussing.`, 409)
  if (!scopeProvider(ctx) && hiddenMembership(ctx, id)) throw new HelmxError('discussion_scope_unavailable', '请启用项目插件后核实讨论归属。', 409)
  return conversation
}

function project(ctx: HelmxPluginContext, scope: DraftScope) {
  const provider = scopeProvider(ctx)
  const group = provider?.pluginId === scope.pluginId ? provider.impl.get(scope.id) : undefined
  if (!group || group.id !== scope.id) throw new HelmxError('discussion_scope_unavailable', '目标项目不可用，请重新选择。', 409)
  if (group.archived) throw new HelmxError('scope_archived', '目标项目已归档。', 409)
  return group
}

function checkPeer(ctx: HelmxPluginContext, source: number, id: number, scope: DraftScope | null) {
  if (source === id) throw new HelmxError('validation_error', 'Choose a different conversation or continue here.', 400)
  available(ctx, id)
  if (!sameScope(sourceScope(ctx, id).scope, scope)) throw new HelmxError('conversation_scope_violation', '目标会话不属于所选项目。', 403)
}

// The first input precedes the provider's join. Resolution later requires actual membership on both sides.
export function discussionSource(ctx: HelmxPluginContext, receiver: number, ref: ContextReference, meta?: Record<string, unknown>) {
  const id = Number(ref.id.split('/', 1)[0])
  const invalid = () => new HelmxError('discussion_source_changed', '讨论来源已失效或归属已变更。请移除原会话引用，核对草稿后重新发送。', 409)
  if (!Number.isSafeInteger(id) || id <= 0 || id === receiver) throw invalid()
  available(ctx, id)
  available(ctx, receiver)
  const { provider, group, scope } = sourceScope(ctx, id)
  const base = sourceId(id, scope)
  if (group?.archived || (ref.id !== base && !ref.id.startsWith(`${base}/{`))) throw invalid()
  const anchor = readAnchor(base, ref.id)
  if (ref.target !== discussionTarget(id, anchor)) throw invalid()
  const destination = anchor.targetScope ?? scope
  if (anchor.targetScope) {
    const group = project(ctx, anchor.targetScope)
    if (anchor.targetMain && group.mainConversationId !== receiver) throw invalid()
    if (anchor.recipientId && receiver !== anchor.recipientId) throw invalid()
    if (ref.label !== `#${id}` || ref.hint !== undefined) throw invalid()
  }
  const existing = sourceScope(ctx, receiver).scope
  if ((existing || anchor.recipientId) && !sameScope(existing, destination)) throw invalid()
  const requested = provider && meta?.[provider.pluginId]
  if (requested === undefined) {
    if (!sameScope(existing, destination)) throw invalid()
  } else if (!isJsonObject(requested) || requested.scopeId !== (destination?.id ?? null)) throw invalid()
  return { sourceConversationId: id, targetConversationId: receiver, scope, ...anchor }
}

async function resolveSource(ctx: HelmxPluginContext, { conversationId: id, expectedScope, targetScope, targetConversationId, targetMain, ...anchor }: Infer<typeof sourceInput>) {
  if (anchor.sourceEntryId || anchor.sourceCallId) available(ctx, id)
  const verified = await verifyAnchor(ctx, id, anchor)
  const source = available(ctx, id)
  const { provider, group, scope } = sourceScope(ctx, id)
  if (!matchesSourceScope(ctx, id, expectedScope, provider, group)) {
    throw new HelmxError('discussion_source_changed', '会话归属已变更，请核对原会话后再讨论。', 409)
  }
  if (group?.archived) throw new HelmxError('scope_archived', 'Restore the archived group before suggesting a discussion.', 409)
  const selected = targetScope ? project(ctx, targetScope) : group
  if (targetMain && (!targetScope || !targetConversationId || selected?.mainConversationId !== targetConversationId)) {
    throw new HelmxError('discussion_target_changed', '项目主会话已变更，请重新选择。', 409)
  }
  if (targetConversationId) checkPeer(ctx, id, targetConversationId, targetScope ?? scope)
  const workspace = selected?.workspaces.find(w => w.id === selected.defaultWorkspaceId)
  if (!targetConversationId && selected?.defaultWorkspaceId && !workspace) throw new HelmxError('workspace_unavailable', 'Default workspace unavailable.', 409)
  const profileId = selected?.defaultProfileId ?? (targetScope ? undefined : source.profileId)
  const route = targetScope ? { targetScope, ...(targetConversationId && { recipientId: targetConversationId }), ...(targetMain && { targetMain }) } : {}
  return {
    conversationId: id, scope, ...(targetScope && { targetScope }), ...(targetConversationId && { targetConversationId }),
    ...(profileId && { profileId }), ...(workspace && { nodeId: workspace.nodeId, cwd: workspace.cwd }),
    reference: {
      provider: COLLABORATION_PLUGIN_ID, id: referenceId(sourceId(id, scope), { ...verified, ...route }), icon: 'message-square', target: discussionTarget(id, verified),
      label: targetScope ? `#${id}` : source.title.replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 180).trimEnd() || `#${id}`,
    },
  }
}

/** A proposal is a read. Web revalidates only the chosen destination before opening it. */
export function registerDiscussion(ctx: HelmxPluginContext) {
  // The proposal freezes the membership, but the provider can be enabled long after the proposal was written.
  const directory = ctx.doc<ScopeDirectory | null>('scope-directory', null, { public: true, durable: false })
  function refreshDirectory() {
    if (ctx.host.isClosing) return
    const provider = scopeProvider(ctx)
    const prior = directory.get()
    if (prior?.pluginId !== provider?.pluginId || prior?.doc !== provider?.impl.directoryDoc) {
      directory.set(provider ? { pluginId: provider.pluginId, doc: provider.impl.directoryDoc } : null)
    }
  }
  ctx.service({ id: 'discussion-directory', start: refreshDirectory, stop() {} })
  ctx.onCapabilityChanged(COLLABORATION_SCOPE_CAPABILITY_ID, refreshDirectory)

  // Run before the scope provider's default-priority join, regardless of plugin order.
  ctx.hook.onInput(async ({ input, conversationId }) => {
    try {
      for (const ref of input.references ?? []) {
        if (ref.provider !== COLLABORATION_PLUGIN_ID) continue
        const source = discussionSource(ctx, conversationId, ref, input.meta)
        await verifyAnchor(ctx, source.sourceConversationId, source)
      }
    } catch (error) {
      if (error instanceof HelmxError && error.status < 500) return { action: 'block', reason: error.message }
      throw error
    }
  }, { priority: 100 })
  ctx.provide<PluginContextResolver>(HELMX_CONTEXT_RESOLVER_CAPABILITY_ID, {
    assertBeforeCommit({ reference, conversationId }) {
      discussionSource(ctx, conversationId, reference)
    },
    async resolve({ reference, conversation }) {
      const { sourceConversationId: source, targetScope } = discussionSource(ctx, conversation.id, reference)
      if (targetScope) return { content: 'Use only the background supplied by the user. Do not retrieve the original conversation history or the source project’s memory. This discussion does not authorize implementation.' }
      return { content: `Discussion source: conversation:${source}. Check current scope before reading earlier messages. Prior suggestions do not authorize implementation.` }
    },
  })
  // The user's selected text stays in the composer until the first send.
  ctx.action<Infer<typeof sourceInput>, DiscussionSource>({
    id: 'discussion_source', scope: { topLevelOnly: true }, readOnly: true, idempotent: true, exposeToPrompt: false,
    description: 'Verify the source and project destination of a discussion without sending. Pass targetScope for a project and targetConversationId for an existing member. With targetMain the member must still be its main conversation.',
    inputSchema: sourceInput, outputSchema: sourceOutput,
    handler: (input, context) => resolveSource(ctx, { ...input, conversationId: caller(input.conversationId, context) }),
  })
  ctx.action<DiscussionSuggestion, DiscussionDestination>({
    id: DISCUSSION_ACTION, scope: { topLevelOnly: true }, readOnly: true, idempotent: true, exposeToPrompt: false,
    description: 'Offer 1–5 optional discussions together. Pass the current conversationId and a suggestions array, even for one topic. Give each a short title, an optional description for the card and an editable draft covering the question, relevant decisions and open issues. The card never previews the draft. For a project discussion set targetScope to {pluginId,id}. Optionally set targetConversationId for a verified conversation in that project. Without targetScope the conversation must share the source scope. Never include private history or project memory. The user chooses each discussion. Creates no conversation, assignment or message.',
    inputSchema: suggestion, outputSchema: output, presentationMetaSchema: presentation,
    exposeAsTool: {
      name: DISCUSSION_TOOL, replay: 'safe',
      formatOutput: (_, result) => `Suggested discussions: ${result.suggestions.map(item => item.title).join(' · ')}. The user chooses which to open. Nothing was sent or started.`,
    },
    projectPresentationMeta: (_, { conversationId, suggestions, scope }) => ({ conversationId, suggestions, scope }),
    async handler({ conversationId, suggestions, expectedScope, ...anchor }, context) {
      const id = caller(conversationId, context)
      const single = suggestions.length === 1 && suggestions[0]?.targetScope ? suggestions[0] : undefined
      const destination = await resolveSource(ctx, { conversationId: id, expectedScope, ...anchor,
        targetScope: single?.targetScope, targetConversationId: single?.targetConversationId })
      const checked = suggestions.map(({ title, description, draft, targetConversationId, targetScope }) => {
        if (!title.trim() || draft.trimStart().startsWith('/')) throw new HelmxError('validation_error', 'Supply a title and a plain-text question or brief. Slash commands are not discussion drafts.', 400)
        if (description !== undefined && !description.trim()) throw new HelmxError('validation_error', 'Supply a non-blank description or omit it.', 400)
        const group = targetScope && project(ctx, targetScope)
        if (targetConversationId) checkPeer(ctx, id, targetConversationId, targetScope ?? destination.scope)
        // A saved card must never silently follow a replacement main conversation.
        const main = group?.mainConversationId
        return {
          title: title.trim(), ...(description !== undefined && { description: description.trim() }), draft: draft.trim(),
          ...(targetScope && { targetScope }),
          ...(targetConversationId ? { targetConversationId } : main && main !== id && { mainConversationId: main }),
        }
      })
      return { ...destination, suggestions: checked }
    },
  })
}
