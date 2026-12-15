/** builtin:mentions: unified `@` completion (roles, workspace files, conversations & artifacts) and context-reference resolution plugin. */
import {
  CORE_CONVERSATION_REF_PROVIDER,
  HELMX_CONTEXT_RESOLVER_CAPABILITY_ID,
  HelmxError,
  isPluginSummaryActive,
  s,
  type DispatchToolsCapability,
  type HelmxPluginContext,
  type Infer,
  type PluginContextResolver,
  type PluginDefinition,
  type Profile,
} from '@helmx/protocol'
import { DISPATCH_TOOLS_CAPABILITY_ID } from './contracts.js'
import {
  ARTIFACT_MENTIONS_MAX_RESULTS,
  rankAndFilterArtifacts,
  resolveArtifactContextReference,
  toArtifactCompletionItem,
  type ArtifactCompletionItem,
} from './mentions/artifacts.js'
import {
  extractSystemSummary,
  isCollaborationCandidate,
  renderProfileCatalogSection,
  toCatalogEntry,
  type ProfileCatalogEntry,
} from './mentions/catalog.js'
import {
  PROFILE_REF_PREFIX,
  resolveProfileContextReference,
  toProfileCompletionItem,
  type ProfileCompletionItem,
} from './mentions/profiles.js'
import {
  WORKSPACE_FILES_MAX_RESULTS,
  createWorkspaceFileCache,
  rankWorkspaceFiles,
  scanWorkspaceFiles,
  toWorkspaceFileCompletionItem,
  type WorkspaceFileCompletionItem,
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
export * from './mentions/catalog.js'
export * from './mentions/workspace-files.js'

function createMentionsRuntimeHelpers(ctx: HelmxPluginContext) {
  const { profiles } = ctx.host
  const readCandidateSummary = async (profileId: string): Promise<string | undefined> => {
    try { return extractSystemSummary(await profiles.getSystem(profileId)) } catch (err) {
      if (err instanceof HelmxError && err.code === 'not_found') return undefined
      throw err
    }
  }
  const collectProvidedDispatchTools = (activePluginIds?: ReadonlySet<string>): string[] => {
    const seen = new Set<string>()
    const names: string[] = []
    for (const entry of ctx.consume<DispatchToolsCapability>(DISPATCH_TOOLS_CAPABILITY_ID)) {
      if (activePluginIds && !activePluginIds.has(entry.pluginId)) continue
      for (const name of entry.impl?.toolNames ?? []) {
        if (typeof name === 'string' && name.length > 0 && !seen.has(name)) { seen.add(name); names.push(name) }
      }
    }
    return names
  }
  return {
    async computeCatalog(currentProfileId: string): Promise<ProfileCatalogEntry[]> {
      const [allProfiles, pluginSummaries] = await Promise.all([profiles.list(), ctx.host.listPlugins()])
      const activePluginIds = new Set(pluginSummaries.filter(isPluginSummaryActive).map((p) => p.id))
      if (collectProvidedDispatchTools(activePluginIds).length === 0) return []
      return Promise.all(
        allProfiles
          .filter((p) => isCollaborationCandidate(p, currentProfileId, activePluginIds))
          .map(async (p) => ({ ...toCatalogEntry(p), summary: await readCandidateSummary(p.id) })),
      )
    },
    collectProvidedDispatchTools,
    dispatchToolNames: (tools: readonly { name: string }[]): string[] =>
      collectProvidedDispatchTools().filter((name) => tools.some((t) => t.name === name)),
  }
}

const baseItemFields = { id: s.string(), label: s.string(), insertText: s.string(), hint: s.string(), icon: s.string() }
const plainRefSchema = s.object({ provider: s.string(), id: s.string(), label: s.string(), hint: s.string(), icon: s.string() })
const targetedRefSchema = s.object({ provider: s.string(), id: s.string(), label: s.string(), hint: s.string(), icon: s.string(), target: s.string() })

const listWorkspaceFilesOutputSchema = s.object({ items: s.array(s.object({ ...baseItemFields, reference: plainRefSchema })) })
const listTargetedRefOutputSchema = s.object({ items: s.array(s.object({ ...baseItemFields, reference: targetedRefSchema })) })

const CONV_ID_DESC = 'Explicit target conversation (used when the CLI has no calling context; Web conversation completion omits it and defers to the server context)'

export function createMentionsPlugin(): PluginDefinition {
  return {
    id: MENTIONS_PLUGIN_ID,
    name: { en: 'Mentions & References', 'zh-CN': '提及与引用' },
    description: {
      en: 'Provides unified @ completion (roles, workspace files, artifacts, conversations) in the composer, resolves role and artifact context references safely, and injects the cross-role collaboration catalog (<available_profiles>) when dispatch tools are active.',
      'zh-CN': '在输入框提供统一的 @ 补全（角色点名、工作区文件、当前会话产物、引用会话），安全解析角色与产物上下文引用，并在存在派工工具时注入可协作角色目录（<available_profiles>）。',
    },
    icon: 'bot',
    version: '0.1.0',
    definePlugin(ctx) {
      const { profiles } = ctx.host
      const helpers = createMentionsRuntimeHelpers(ctx)
      const workspaceCache = createWorkspaceFileCache()
      const redact = (text: string): string => (typeof ctx.host.redact === 'function' ? ctx.host.redact(text) : text)

      const resolveMentionConvId = (input: { conversationId?: number }, context: { conversationId?: number }) =>
        context.conversationId ?? input.conversationId
      const requireProfile = (profile: Profile | undefined, profileId: string): Profile => {
        if (!profile) throw new HelmxError('not_found', `profile does not exist: ${profileId}`, 404, { profileId })
        return profile
      }
      const rejectMissingContext = (): never => {
        throw new HelmxError(
          'validation_error',
          'Missing conversation or role context: Web completion carries it automatically; in the CLI, use --current or specify --conversation-id / --profile-id explicitly',
          400,
        )
      }

      ctx.hook.onBeforeTurn(async (turn) => {
        const withoutMentions = turn.sections.filter((sec) => sec.id !== MENTIONS_CATALOG_SECTION_ID)
        const fallback = () =>
          withoutMentions.length !== turn.sections.length
            ? ({ action: 'transform', value: { ...turn, sections: withoutMentions } } as const)
            : ({ action: 'continue' } as const)
        const tools = helpers.dispatchToolNames(turn.tools)
        if (tools.length === 0) return fallback()
        const entries = await helpers.computeCatalog(turn.conversation.profileId)
        if (entries.length === 0) return fallback()
        return {
          action: 'transform',
          value: { ...turn, sections: [...withoutMentions, { id: MENTIONS_CATALOG_SECTION_ID, text: renderProfileCatalogSection(entries, { dispatchToolNames: tools }) }] },
        }
      }, { priority: CATALOG_HOOK_PRIORITY })

      const listMentionableInputSchema = s.object({
        query: s.optional(s.string({ description: 'Filter prefix (empty by default)' })),
        conversationId: s.optional(s.number({ description: CONV_ID_DESC })),
        profileId: s.optional(s.string({ minLength: 1, description: "Explicit target role (used with no conversation context, e.g. standby draft mode; with conversation context, the server conversation's role wins)" })),
      })

      ctx.action<Infer<typeof listMentionableInputSchema>, { items: ProfileCompletionItem[] }>({
        id: 'list_mentionable',
        description: 'List Profile candidates that the current conversation or a standby role can @ mention for collaboration as structured context reference items (--current / --conversation-id / --profile-id pick the context)',
        inputSchema: listMentionableInputSchema,
        outputSchema: listTargetedRefOutputSchema,
        exposeToPrompt: false,
        idempotent: true,
        async handler(input, context) {
          const convId = resolveMentionConvId(input, context)
          const targetProfileId = convId !== undefined
            ? ctx.host.getConversation(convId).profileId
            : input.profileId !== undefined
              ? requireProfile(await profiles.get(input.profileId), input.profileId).id
              : rejectMissingContext()
          const query = (input.query ?? '').trim().replace(/^@+/, '').toLowerCase()
          const entries = await helpers.computeCatalog(targetProfileId)
          return {
            items: entries
              .filter((e) => {
                if (query === '') return true
                const haystack = `${redact(e.id)}\n${redact(e.name)}\n${e.summary !== undefined ? redact(e.summary) : ''}`.toLowerCase()
                return haystack.includes(query)
              })
              .map((e) => toProfileCompletionItem(e, MENTIONS_PLUGIN_ID, redact)),
          }
        },
      })

      const listWorkspaceFilesInputSchema = s.object({
        query: s.optional(s.string({ description: 'Optional space-tokenized filter matched case-insensitively against file names and relative paths' })),
        conversationId: s.optional(s.number({ description: CONV_ID_DESC })),
        profileId: s.optional(s.string({ minLength: 1, description: 'Explicit target profile (used when no conversation context exists, e.g. standby draft mode; returns an empty list if the profile has no explicit cwd)' })),
      })

      ctx.action<Infer<typeof listWorkspaceFilesInputSchema>, { items: WorkspaceFileCompletionItem[] }>({
        id: 'list_workspace_files',
        visibility: 'public',
        description: 'List workspace files for the current conversation or a standby profile with an explicit cwd as @ context reference completion items (--current / --conversation-id / --profile-id pick the context)',
        inputSchema: listWorkspaceFilesInputSchema,
        outputSchema: listWorkspaceFilesOutputSchema,
        exposeToPrompt: false,
        idempotent: true,
        async handler(input, context) {
          const convId = resolveMentionConvId(input, context)
          let targetNodeId: string
          let targetCwd: string
          if (convId !== undefined) {
            const conv = ctx.host.getConversation(convId)
            targetNodeId = (conv.nodeId ?? '').trim() || 'local'
            targetCwd = conv.cwd.trim()
          } else if (input.profileId !== undefined) {
            const profile = requireProfile(await profiles.get(input.profileId), input.profileId)
            targetNodeId = (profile.nodeId ?? '').trim() || 'local'
            targetCwd = (profile.cwd ?? '').trim()
          } else return rejectMissingContext()

          if (targetCwd === '') return { items: [] }
          if (targetNodeId !== 'local' && !ctx.host.nodeIpc.isOnline(targetNodeId)) {
            throw new HelmxError('node_offline', `Target node '${targetNodeId}' is offline; cannot list workspace files`, 409, { nodeId: targetNodeId })
          }

          let files = workspaceCache.get(targetNodeId, targetCwd)
          if (files === undefined) {
            files = await scanWorkspaceFiles(
              (nodeId, rootPath, opts, sig) => ctx.host.scanNodeTree(nodeId, rootPath, opts, sig),
              targetNodeId, targetCwd,
              { ...(context.signal ? { signal: context.signal } : {}), ...(typeof ctx.host.redact === 'function' ? { redact } : {}) },
            )
            workspaceCache.set(targetNodeId, targetCwd, files)
          }
          return { items: rankWorkspaceFiles(files, input.query ?? '', WORKSPACE_FILES_MAX_RESULTS).map(toWorkspaceFileCompletionItem) }
        },
      })

      const listConversationsInputSchema = s.object({
        query: s.optional(s.string({ description: 'Optional filter matched case-insensitively against conversation id (#id), title, profileId, or tags' })),
        conversationId: s.optional(s.number({ description: 'Optional calling conversation ID to exclude from completion candidates' })),
        limit: s.optional(s.integer({ minimum: 1, maximum: 50 })),
      })

      ctx.action<Infer<typeof listConversationsInputSchema>, Infer<typeof listTargetedRefOutputSchema>>({
        id: 'list_conversations',
        visibility: 'public',
        description: 'List recent conversations as @ context-reference completion items (lightweight pointers resolved via core:conversation without inlining full transcripts)',
        inputSchema: listConversationsInputSchema,
        outputSchema: listTargetedRefOutputSchema,
        exposeToPrompt: false,
        idempotent: true,
        handler(input, context) {
          const selfConvId = resolveMentionConvId(input, context)
          const normalizedQuery = (input.query ?? '').trim().toLowerCase().replace(/^[@#]+/, '')
          const maxItems = input.limit ?? 20
          const items = []
          for (const conv of ctx.host.listConversations({ sort: 'updatedAt', limit: 200 })) {
            if (selfConvId !== undefined && conv.id === selfConvId) continue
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
              reference: { provider: CORE_CONVERSATION_REF_PROVIDER, id: idStr, label, hint, icon: 'message-square', target: `conversation:${conv.id}` },
            })
            if (items.length >= maxItems) break
          }
          return { items }
        },
      })

      const listArtifactsInputSchema = s.object({
        query: s.optional(s.string({ description: 'Optional space-tokenized filter matched case-insensitively against artifact name, id, kind, or mimeType' })),
        conversationId: s.optional(s.integer({ minimum: 1, description: CONV_ID_DESC })),
        profileId: s.optional(s.string({ minLength: 1, description: 'Explicit target profile (used when no conversation context exists, e.g. standby draft mode; cleanly returns an empty list)' })),
        limit: s.optional(s.integer({ minimum: 1, maximum: 50 })),
      })

      ctx.action<Infer<typeof listArtifactsInputSchema>, { items: ArtifactCompletionItem[] }>({
        id: 'list_artifacts',
        visibility: 'public',
        description: 'List artifacts belonging to the current conversation as @ context-reference completion items (--current / --conversation-id / --profile-id pick the context)',
        inputSchema: listArtifactsInputSchema,
        outputSchema: listTargetedRefOutputSchema,
        exposeToPrompt: false,
        idempotent: true,
        async handler(input, context) {
          const convId = resolveMentionConvId(input, context)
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
          if (input.profileId !== undefined) {
            requireProfile(await profiles.get(input.profileId), input.profileId)
            return { items: [] }
          }
          return rejectMissingContext()
        },
      })

      ctx.ui.composerCompleter({ id: MENTIONS_COMPLETER_ID, label: { en: 'Mention roles', 'zh-CN': '点名角色' }, icon: 'bot', trigger: '@', priority: 100, source: { kind: 'action', actionId: 'list_mentionable' } })
      ctx.ui.composerCompleter({ id: WORKSPACE_FILES_COMPLETER_ID, label: { en: 'Workspace Files', 'zh-CN': '工作区文件' }, icon: 'file-code', trigger: '@', priority: 60, purpose: 'workspace-files', source: { kind: 'action', actionId: 'list_workspace_files' } })
      ctx.ui.composerCompleter({ id: CONVERSATION_AT_MENTIONS_COMPLETER_ID, label: { en: 'Conversations', 'zh-CN': '引用会话' }, icon: 'message-square', trigger: '@', priority: 40, source: { kind: 'action', actionId: 'list_conversations' } })
      ctx.ui.composerCompleter({ id: ARTIFACT_MENTIONS_COMPLETER_ID, label: { en: 'Artifacts', 'zh-CN': '当前会话产物' }, icon: 'paperclip', trigger: '@', priority: 50, source: { kind: 'action', actionId: 'list_artifacts' } })

      ctx.provide<PluginContextResolver>(HELMX_CONTEXT_RESOLVER_CAPABILITY_ID, {
        resolve({ reference, conversation, maxBytes, signal }) {
          const refId = typeof reference.id === 'string' ? reference.id.trim() : ''
          if (refId.startsWith(PROFILE_REF_PREFIX)) {
            return resolveProfileContextReference({
              reference, conversation, maxBytes, signal,
              host: {
                getProfile: (id) => profiles.get(id),
                getProfileSystem: (id) => profiles.getSystem(id),
                listPlugins: () => ctx.host.listPlugins(),
                collectDispatchToolNames: (activePluginIds) => helpers.collectProvidedDispatchTools(activePluginIds),
                redact,
              },
            })
          }
          return resolveArtifactContextReference({
            reference, conversation, maxBytes, signal,
            host: {
              getConversation: (id) => ctx.host.getConversation(id),
              listArtifacts: (cid) => ctx.host.listArtifacts(cid),
              readArtifact: (cid, aid, opts) => ctx.host.readArtifact(cid, aid, opts),
              redact,
            },
          })
        },
      })
    },
  }
}
