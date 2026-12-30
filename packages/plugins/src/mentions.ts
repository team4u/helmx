/** builtin:mentions: unified `@` completion (roles, workspace files, conversations & artifacts) and context-reference resolution plugin. */
import {
  CORE_CONVERSATION_REF_PROVIDER, boundWorkspaceFileRef, workspaceBinding, workspaceRootRef,
  CONVERSATION_TOOL_POLICY_CAPABILITY_ID, resolveConversationToolPolicy, type ConversationToolPolicyCapability,
  HELMX_CONTEXT_RESOLVER_CAPABILITY_ID,
  HelmxError,
  s,
  type DispatchToolsCapability,
  type HelmxPluginContext,
  type ComposerCompleterSpec, type ContextReference,
  type MaybePromise,
  type Schema,
  type PluginContextResolver,
  type PluginDefinition,
  type Profile,
} from '@helmx/protocol'
import { canAccess } from './resource-access.js'
import { isConsultation } from './projects/visibility.js'
import { managementActions, type ActionFields } from './tiers/actions.js'
import { DISPATCH_TOOLS_CAPABILITY_ID } from './contracts.js'
import {
  ARTIFACT_MENTIONS_MAX_RESULTS,
  assertArtifactSource, rankAndFilterArtifacts,
  resolveArtifactContextReference,
  toArtifactCompletionItem,
} from './mentions/artifacts.js'
import {
  activeOwners,
  describeProfile,
  isCollaborationCandidate,
  renderProfileCatalogSection,
  type ProfileCatalogEntry, type RoleDispatchTool,
} from './mentions/catalog.js'
import {
  parseProfileReferenceId, resolveProfileContextReference,
  toProfileCompletionItem,
} from './mentions/profiles.js'
import {
  WORKSPACE_FILES_MAX_RESULTS,
  createWorkspaceFileCache,
  rankWorkspaceFiles,
  scanWorkspaceFiles,
  toWorkspaceFileCompletionItem,
} from './mentions/workspace-files.js'

export const MENTIONS_PLUGIN_ID = 'builtin:mentions'
export const MENTIONS_CATALOG_SECTION_ID = 'mentions.catalog'
export const MENTIONS_COMPLETER_ID = 'role-mentions'
export const WORKSPACE_FILES_COMPLETER_ID = 'workspace-files'
export const ARTIFACT_MENTIONS_COMPLETER_ID = 'artifact-mentions'
export const CONVERSATION_AT_MENTIONS_COMPLETER_ID = 'conversation-at-mentions'
const CATALOG_HOOK_PRIORITY = -100

export * from './mentions/artifacts.js'
export * from './mentions/profiles.js'
export {
  PROFILE_SUMMARY_MAX_CODEPOINTS, extractSystemSummary, isCollaborationCandidate,
  renderProfileCatalogSection, toCatalogEntry, truncateCodePoints, type ProfileCatalogEntry, type RoleDispatchTool,
} from './mentions/catalog.js'
export * from './mentions/workspace-files.js'

function assertProfileRead(ctx: HelmxPluginContext, id: string, conversationId?: number) {
  ctx.host.assertResourceAccess([{ provider: 'core:profiles', kind: 'profile', id }], 'read', conversationId)
}

function createMentionsRuntimeHelpers(ctx: HelmxPluginContext) {
  const { profiles } = ctx.host
  const collectProvidedDispatchTools = (activePluginIds?: ReadonlySet<string>): RoleDispatchTool[] => {
    const tools = new Map<string, RoleDispatchTool>()
    for (const entry of ctx.consume<DispatchToolsCapability>(DISPATCH_TOOLS_CAPABILITY_ID)) {
      if (activePluginIds && !activePluginIds.has(entry.pluginId)) continue
      for (const name of entry.impl?.toolNames ?? []) {
        if (typeof name === 'string' && name.length > 0) tools.set(name, { name, target: entry.impl.roleTargets?.[name] })
      }
    }
    return [...tools.values()]
  }
  return {
    async computeCatalog(currentProfileId: string, conversationId?: number): Promise<ProfileCatalogEntry[]> {
      const [allProfiles, pluginSummaries] = await Promise.all([profiles.list(), ctx.host.listPlugins()])
      const activePluginIds = activeOwners(pluginSummaries)
      if (collectProvidedDispatchTools(activePluginIds).length === 0) return []
      const readable = ({ id }: { id: string }) => canAccess(() => assertProfileRead(ctx, id, conversationId))
      const entries = await Promise.all(allProfiles
        .filter(p => isCollaborationCandidate(p, currentProfileId, activePluginIds) && readable(p))
        .map(p => describeProfile(p, id => profiles.getSystem(id))))
      return entries.filter(readable)
    },
    collectProvidedDispatchTools,
    dispatchTools: (tools: readonly { name: string }[]) =>
      collectProvidedDispatchTools().filter(({ name }) => tools.some((t) => t.name === name)),
  }
}

const identity = { id: s.string(), label: s.string() }
const display = { hint: s.string(), icon: s.string() }
const plainRefSchema = s.object({ provider: s.string(), kind: s.string(), ...identity, ...display })
const targetedRefSchema = s.extend(plainRefSchema, { target: s.string() })
const output = <T>(reference: Schema<T>) => s.object({ items: s.array(s.object({
  ...identity, insertText: s.string(), ...display, reference,
})) })
const targeted = output(targetedRefSchema)
const limit = s.optional(s.integer({ minimum: 1, maximum: 50 }))

const CONV_ID_DESC = 'Explicit target conversation (used when the CLI has no calling context; Web conversation completion omits it and defers to the server context)'

const scopedFields = (query: string, profileId: string, conversationId = s.number({ description: CONV_ID_DESC })) => ({
  query: s.optional(s.string({ description: query })),
  conversationId: s.optional(conversationId),
  profileId: s.optional(s.string({ minLength: 1, description: profileId })),
})

export function createMentionsPlugin(): PluginDefinition {
  return {
    id: MENTIONS_PLUGIN_ID,
    name: { en: 'Mentions & References', 'zh-CN': '提及与引用' },
    description: {
      en: 'Provides unified @ completion (roles, workspace files, artifacts, conversations) in the composer, resolves role and artifact context references safely, and injects the cross-role collaboration catalog (<available_profiles>) when dispatch tools are active.',
      'zh-CN': '在输入框提供统一的 @ 补全（角色、工作区文件、当前会话产物、引用会话），安全解析角色与产物上下文引用，并在存在派工工具时注入可协作角色目录（<available_profiles>）。',
    },
    icon: 'bot',
    version: '0.1.0',
    definePlugin(ctx) {
      const { profiles } = ctx.host
      const helpers = createMentionsRuntimeHelpers(ctx)
      const workspaceCache = createWorkspaceFileCache()
      const redact = (text: string) => ctx.host.redact(text)

      const requireProfile = async (profileId?: string): Promise<Profile> => {
        if (profileId === undefined) {
          throw new HelmxError(
            'validation_error',
            'Missing conversation or role context: Web completion carries it automatically; in the CLI, use --current or specify --conversation-id / --profile-id explicitly',
            400,
          )
        }
        assertProfileRead(ctx, profileId)
        const profile = await profiles.get(profileId)
        assertProfileRead(ctx, profileId)
        if (!profile) throw new HelmxError('not_found', `profile does not exist: ${profileId}`, 404, { profileId })
        return profile
      }

      ctx.hook.onBeforeTurn(async (turn) => {
        const withoutMentions = turn.sections.filter((sec) => sec.id !== MENTIONS_CATALOG_SECTION_ID)
        const fallback = () =>
          withoutMentions.length !== turn.sections.length
            ? ({ action: 'transform', value: { ...turn, sections: withoutMentions } } as const)
            : ({ action: 'continue' } as const)
        const tools = helpers.dispatchTools(turn.tools)
        if (tools.length === 0) return fallback()
        const entries = await helpers.computeCatalog(turn.conversation.profileId, turn.conversation.id)
        if (entries.length === 0) return fallback()
        return {
          action: 'transform',
          value: { ...turn, sections: [...withoutMentions, { id: MENTIONS_CATALOG_SECTION_ID, text: renderProfileCatalogSection(entries, tools) }] },
        }
      }, { priority: CATALOG_HOOK_PRIORITY })

      const action = managementActions(ctx)
      function completion<I extends { conversationId?: number }, O>(
        spec: ActionFields<I, O>,
        ui: Omit<ComposerCompleterSpec, 'source' | 'trigger'>,
        run: (input: I, conversationId: number | undefined, signal?: AbortSignal) => MaybePromise<O>,
      ) {
        action({
          ...spec, idempotent: true,
          async handler(input, context) {
            const id = context.conversationId ?? input.conversationId
            const assertRead = id === undefined ? undefined : ctx.host.guardConversationAccess(id, 'read')
            const result = await run(input, id, context.signal)
            assertRead?.()
            return result
          },
        })
        ctx.ui.composerCompleter({ ...ui, trigger: '@', source: { kind: 'action', actionId: spec.id } })
      }

      completion({
        id: 'list_mentionable',
        description: 'List Profile candidates that the current conversation or a standby role can @ mention for collaboration as structured context reference items (--current / --conversation-id / --profile-id pick the context)',
        inputSchema: s.object(scopedFields(
          'Filter prefix (empty by default)',
          "Explicit target role (used with no conversation context, e.g. standby draft mode; with conversation context, the server conversation's role wins)",
        )), outputSchema: targeted,
      },
      { id: MENTIONS_COMPLETER_ID, label: { en: 'Roles', 'zh-CN': '角色' }, icon: 'bot', priority: 100 },
      async (input, convId) => {
        const targetProfileId = convId !== undefined
          ? ctx.host.getConversation(convId).profileId
          : (await requireProfile(input.profileId)).id
        const query = (input.query ?? '').trim().replace(/^@+/, '').toLowerCase()
        const entries = await helpers.computeCatalog(targetProfileId, convId)
        return {
          items: entries
            .filter((e) => {
              if (query === '') return true
              const haystack = `${redact(e.id)}\n${redact(e.name)}\n${e.summary !== undefined ? redact(e.summary) : ''}`.toLowerCase()
              return haystack.includes(query)
            })
            .map((e) => toProfileCompletionItem(e, MENTIONS_PLUGIN_ID, redact)),
        }
      })

      completion({
        id: 'list_workspace_files',
        visibility: 'public',
        description: 'List @ completion items from the conversation working directory (--current or --conversation-id)',
        inputSchema: s.object(scopedFields(
          'Optional space-tokenized filter matched case-insensitively against file names and relative paths',
          'Standby profile. Returns no files until a conversation supplies the execution environment.',
        )), outputSchema: output(plainRefSchema),
      },
      { id: WORKSPACE_FILES_COMPLETER_ID, label: { en: 'Workspace Files', 'zh-CN': '工作区文件' }, icon: 'file-code', priority: 60, purpose: 'workspace-files' },
      async (input, convId, signal) => {
        if (convId === undefined) {
          await requireProfile(input.profileId)
          return { items: [] }
        }
        const target = ctx.host.getConversation(convId)
        const targetNodeId = target.nodeId ?? 'local'
        const targetCwd = target.cwd
        const binding = workspaceBinding(target)
        const root = workspaceRootRef(binding)
        const assertWorkspace = () => {
          ctx.host.assertResourceAccess([{ provider: 'core:nodes', kind: 'node', id: targetNodeId }], 'read', convId)
          ctx.host.assertResourceAccess([root], 'read', convId)
        }
        assertWorkspace()
        if (targetNodeId !== 'local' && !ctx.host.nodeIpc.isOnline(targetNodeId)) {
          throw new HelmxError('node_offline', `Target node '${targetNodeId}' is offline; cannot list workspace files`, 409, { nodeId: targetNodeId })
        }

        let files = workspaceCache.get(targetNodeId, targetCwd)
        if (files === undefined) {
          files = await scanWorkspaceFiles(
            (nodeId, rootPath, opts, sig) => ctx.host.scanNodeTree(nodeId, rootPath, opts, sig),
            targetNodeId, targetCwd,
            { signal, redact },
          )
          workspaceCache.set(targetNodeId, targetCwd, files)
        }
        if (binding !== workspaceBinding(ctx.host.getConversation(convId))) throw new HelmxError('workspace_changed', 'Workspace changed. Search again.', 409)
        assertWorkspace()
        const items = []
        for (const path of rankWorkspaceFiles(files, input.query ?? '', files.length)) {
          if (!canAccess(() => ctx.host.assertResourceAccess([boundWorkspaceFileRef(binding, path), root], 'read', convId))) continue
          items.push(toWorkspaceFileCompletionItem(path, target))
          if (items.length >= WORKSPACE_FILES_MAX_RESULTS) break
        }
        return { items }
      })

      completion({
        id: 'list_conversations',
        visibility: 'public',
        description: 'List recent conversations as @ context-reference completion items (lightweight pointers resolved via core:conversation without inlining full transcripts)',
        inputSchema: s.object({
          query: s.optional(s.string({ description: 'Optional filter matched case-insensitively against conversation id (#id), title, profileId, or tags' })),
          conversationId: s.optional(s.number({ description: 'Optional calling conversation ID to exclude from completion candidates' })),
          limit,
        }), outputSchema: targeted,
      },
      { id: CONVERSATION_AT_MENTIONS_COMPLETER_ID, label: { en: 'Conversations', 'zh-CN': '引用会话' }, icon: 'message-square', priority: 40 },
      (input, selfConvId) => {
        const normalizedQuery = (input.query ?? '').trim().toLowerCase().replace(/^[@#]+/, '')
        const maxItems = input.limit ?? 20
        const items = []
        for (const conv of ctx.host.listConversations({ sort: 'updatedAt', limit: 200 })) {
          if (conv.id === selfConvId || isConsultation(conv)) continue
          const idStr = String(conv.id)
          const title = conv.title.trim() ? redact(conv.title.trim()) : `Conversation #${conv.id}`
          const safeProfileId = redact(conv.profileId)
          if (normalizedQuery !== '') {
            const tags = Array.isArray(conv.tags) ? conv.tags.map(redact).join(' ') : ''
            if (!`${idStr} #${idStr} ${title} ${safeProfileId} ${tags}`.toLowerCase().includes(normalizedQuery)) continue
          }
          const label = redact(`#${conv.id} ${title}`)
          const hint = redact(`@${safeProfileId}`)
          items.push({
            id: idStr, label, insertText: '', hint, icon: 'message-square',
            reference: { provider: CORE_CONVERSATION_REF_PROVIDER, kind: 'conversation', id: idStr, label, hint, icon: 'message-square', target: `conversation:${conv.id}` },
          })
          if (items.length >= maxItems) break
        }
        return { items }
      })

      completion({
        id: 'list_artifacts',
        visibility: 'public',
        description: 'List artifacts belonging to the current conversation as @ context-reference completion items (--current / --conversation-id / --profile-id pick the context)',
        inputSchema: s.object({ ...scopedFields(
          'Optional space-tokenized filter matched case-insensitively against artifact name, id, kind, or mimeType',
          'Explicit target profile (used when no conversation context exists, e.g. standby draft mode; cleanly returns an empty list)',
          s.integer({ minimum: 1, description: CONV_ID_DESC }),
        ), limit }), outputSchema: targeted,
      },
      { id: ARTIFACT_MENTIONS_COMPLETER_ID, label: { en: 'Artifacts', 'zh-CN': '当前会话产物' }, icon: 'paperclip', priority: 50 },
      async (input, convId) => {
        if (convId !== undefined) {
          if (!Number.isSafeInteger(convId) || convId <= 0) {
            throw new HelmxError('validation_error', `invalid conversationId: ${String(convId)}`, 400, { conversationId: convId })
          }
          ctx.host.getConversation(convId)
          const matched = rankAndFilterArtifacts(
            await ctx.host.listArtifacts(convId), convId, input.query ?? '', input.limit ?? ARTIFACT_MENTIONS_MAX_RESULTS, redact,
          )
          return { items: matched.map((a) => toArtifactCompletionItem(a, MENTIONS_PLUGIN_ID, redact)) }
        }
        await requireProfile(input.profileId)
        return { items: [] }
      })

      // A resolver can run outside an action. Intersect the caller with the receiving agent even on a saved reference.
      function asReader<T>(id: number | undefined, run: () => T) {
        const caller = ctx.host.captureDelegation()
        const subjects = id === undefined ? caller.subjects : [...caller.subjects, `agent:${id}`]
        return ctx.host.withDelegation({ ...caller, subjects }, run)
      }
      function guardReference(reference: ContextReference, readerId?: number) {
        if (reference.provider !== MENTIONS_PLUGIN_ID || reference.expectedRevision || reference.quote) {
          throw new HelmxError('validation_error', 'Invalid mention reference', 400)
        }
        if (reference.kind === 'profile' && !reference.range) {
          const id = parseProfileReferenceId(reference.id)
          if (reference.target !== undefined && reference.target !== `agent:${id}`) throw new HelmxError('validation_error', 'Invalid profile target', 400)
          const check = () => assertProfileRead(ctx, id)
          check()
          return check
        }
        if (reference.kind !== 'artifact') throw new HelmxError('validation_error', 'Invalid mention reference', 400)
        const source = assertArtifactSource(reference, id => ctx.host.getConversation(id), readerId)
        return ctx.host.guardConversationAccess(source.conversationId, 'read')
      }
      ctx.provide<PluginContextResolver>(HELMX_CONTEXT_RESOLVER_CAPABILITY_ID, {
        assertBeforeCommit({ reference, conversationId }) {
          asReader(conversationId, () => {
            if (conversationId !== undefined) ctx.host.guardConversationAccess(conversationId, 'read')
            guardReference(reference, conversationId)
          })
        },
        async resolve(request) {
          const { reference, conversation } = request
          return asReader(conversation.id, async () => {
            const assertReader = ctx.host.guardConversationAccess(conversation.id, 'read')
            const assertSource = guardReference(reference, conversation.id)
            const recheck = () => { assertReader(); assertSource() }
            const result = await resolveMention(request, recheck)
            recheck()
            return result
          })
        },
      })

      function resolveMention(request: Parameters<PluginContextResolver['resolve']>[0], recheck: () => void) {
        if (request.reference.kind === 'profile') {
          const providers = ctx.consume<ConversationToolPolicyCapability>(CONVERSATION_TOOL_POLICY_CAPABILITY_ID)
          return resolveProfileContextReference({
            ...request, toolPolicy: resolveConversationToolPolicy(providers, request.conversation.id),
            host: {
              getProfile: id => profiles.get(id),
              getProfileSystem: id => { recheck(); return profiles.getSystem(id) },
              listPlugins: () => ctx.host.listPlugins(),
              collectDispatchTools: helpers.collectProvidedDispatchTools,
              redact,
            },
          })
        }
        return resolveArtifactContextReference({
          ...request,
          host: {
            getConversation: id => ctx.host.getConversation(id),
            listArtifacts: cid => ctx.host.listArtifacts(cid),
            readArtifact: (cid, aid, opts) => { recheck(); return ctx.host.readArtifact(cid, aid, opts) },
            redact,
          },
        })
      }
    },
  }
}
