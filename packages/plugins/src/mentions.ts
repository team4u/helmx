/**
 * builtin:mentions: unified `@` completion (roles, workspace files, conversations & artifacts) and
 * context-reference resolution plugin (toggleable).
 *
 * Responsibilities:
 * - Low-priority `before_turn` (priority -100, running after default tool-stripping hooks) injects
 *   `mentions.catalog` (`<available_profiles>`) when active dispatch tools (`DISPATCH_TOOLS_CAPABILITY_ID`) survive;
 * - Exposes idempotent completion actions returning structured `ContextReference` items:
 *   - `list_mentionable` (`@` roles, CLI `helmx mentions list_mentionable`);
 *   - `list_workspace_files` (`@` workspace files, CLI `helmx mentions list_workspace_files`);
 *   - `list_conversations` (`@` conversations, CLI `helmx mentions list_conversations`);
 *   - `list_artifacts` (`@` current-conversation artifacts, CLI `helmx mentions list_artifacts`);
 * - Registers composer completers on `@` (`role-mentions` 100, `workspace-files` 60, `artifact-mentions` 50,
 *   `conversation-at-mentions` 40);
 * - Provides `HELMX_CONTEXT_RESOLVER_CAPABILITY_ID` for `builtin:mentions`:
 *   - `profile:<profileId>` with existence/owner-active validation, redacted metadata, and explicit
 *     collaboration directives;
 *   - `artifact:<id>` with strict ID syntax validation, live conversation-lineage authorization
 *     (scope-bounded `not_found` without scanning unrelated conversations), secret redaction, bounded
 *     safe text decoding, and honest binary / oversized artifact metadata reporting.
 */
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

/** Catalog injection hook priority: below default 0 so it runs after tool-stripping hooks. */
const CATALOG_HOOK_PRIORITY = -100

export {
  ARTIFACT_MAX_RESOLVE_READ_BYTES,
  ARTIFACT_MENTIONS_MAX_RESULTS,
  artifactCompletionIcon,
  collectAccessibleArtifactLineageIds,
  formatArtifactByteSize,
  isArtifactTextMime,
  parseArtifactReferenceId,
  rankAndFilterArtifacts,
  resolveArtifactContextReference,
  toArtifactCompletionItem,
  type ArtifactCompletionIcon,
  type ArtifactCompletionItem,
  type ArtifactContextResolverHost,
  type ParsedArtifactReferenceId,
} from './mentions/artifacts.js'
export {
  PROFILE_REF_PREFIX,
  formatProfileMentionLabel,
  parseProfileReferenceId,
  resolveProfileContextReference,
  toProfileCompletionItem,
  type ProfileCompletionItem,
  type ProfileContextResolverHost,
} from './mentions/profiles.js'
export {
  PROFILE_SUMMARY_MAX_CODEPOINTS,
  describeHint,
  describePosition,
  extractSystemSummary,
  isCollaborationCandidate,
  renderProfileCatalogSection,
  toCatalogEntry,
  truncateCodePoints,
  type ProfileCatalogEntry,
} from './mentions/catalog.js'
export {
  IGNORED_WORKSPACE_DIRS,
  WORKSPACE_FILES_CACHE_TTL_MS,
  WORKSPACE_FILES_MAX_DEPTH,
  WORKSPACE_FILES_MAX_RESULTS,
  WORKSPACE_FILES_MAX_SCAN,
  createWorkspaceFileCache,
  isIgnoredWorkspaceDir,
  isValidWorkspaceRelPath,
  normalizeWorkspaceRelPath,
  posixBasename,
  rankWorkspaceFiles,
  scanWorkspaceFiles,
  toWorkspaceFileCompletionItem,
  workspaceFileIcon,
  type ScanWorkspaceFilesOptions,
  type WorkspaceFileCache,
  type WorkspaceFileCompletionItem,
  type WorkspaceTreeScanner,
} from './mentions/workspace-files.js'

interface MentionsRuntimeHelpers {
  computeCatalog(currentProfileId: string): Promise<ProfileCatalogEntry[]>
  collectProvidedDispatchTools(activePluginIds?: ReadonlySet<string>): string[]
  dispatchToolNames(tools: readonly { name: string }[]): string[]
}

function createMentionsRuntimeHelpers(ctx: HelmxPluginContext): MentionsRuntimeHelpers {
  const { profiles } = ctx.host

  const readCandidateSummary = async (profileId: string): Promise<string | undefined> => {
    try {
      return extractSystemSummary(await profiles.getSystem(profileId))
    } catch (err) {
      if (err instanceof HelmxError && err.code === 'not_found') return undefined
      throw err
    }
  }

  const collectProvidedDispatchTools = (activePluginIds?: ReadonlySet<string>): string[] => {
    const seen = new Set<string>()
    const names: string[] = []
    for (const entry of ctx.consume<DispatchToolsCapability>(DISPATCH_TOOLS_CAPABILITY_ID)) {
      if (activePluginIds !== undefined && !activePluginIds.has(entry.pluginId)) continue
      const toolNames = entry.impl?.toolNames
      if (!Array.isArray(toolNames)) continue
      for (const name of toolNames) {
        if (typeof name === 'string' && name.length > 0 && !seen.has(name)) {
          seen.add(name)
          names.push(name)
        }
      }
    }
    return names
  }

  const computeCatalog = async (currentProfileId: string): Promise<ProfileCatalogEntry[]> => {
    const [allProfiles, pluginSummaries] = await Promise.all([
      profiles.list(),
      ctx.host.listPlugins(),
    ])
    const activePluginIds = new Set(pluginSummaries.filter(isPluginSummaryActive).map((p) => p.id))
    if (collectProvidedDispatchTools(activePluginIds).length === 0) return []
    const candidates = allProfiles.filter((p) => isCollaborationCandidate(p, currentProfileId, activePluginIds))
    return Promise.all(
      candidates.map(async (profile) => ({
        ...toCatalogEntry(profile),
        summary: await readCandidateSummary(profile.id),
      })),
    )
  }

  const dispatchToolNames = (tools: readonly { name: string }[]): string[] =>
    collectProvidedDispatchTools().filter((name) => tools.some((t) => t.name === name))

  return { computeCatalog, collectProvidedDispatchTools, dispatchToolNames }
}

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
      const redact = (text: string): string =>
        typeof ctx.host.redact === 'function' ? ctx.host.redact(text) : text

      // Shared @-completion context for both actions: the host conversation wins, then the explicit
      // conversation id. Resolution stays synchronous at every call site (callers `await profiles.get`
      // themselves) so the read → list / scan order is unchanged from the pre-extraction handlers.
      const resolveMentionConversationId = (
        input: { conversationId?: number },
        context: { conversationId?: number },
      ): number | undefined => context.conversationId ?? input.conversationId
      const requireMentionProfile = (profile: Profile | undefined, profileId: string): Profile => {
        if (profile === undefined) {
          throw new HelmxError('not_found', `profile does not exist: ${profileId}`, 404, { profileId })
        }
        return profile
      }
      const rejectMissingMentionContext = (): never => {
        throw new HelmxError(
          'validation_error',
          'Missing conversation or role context: Web completion carries it automatically; in the CLI, use --current or specify --conversation-id / --profile-id explicitly',
          400,
        )
      }

      ctx.hook.onBeforeTurn(
        async (turn) => {
          const withoutMentions = turn.sections.filter((s) => s.id !== MENTIONS_CATALOG_SECTION_ID)
          const hadMentions = withoutMentions.length !== turn.sections.length
          const tools = helpers.dispatchToolNames(turn.tools)
          if (tools.length === 0) {
            return hadMentions ? { action: 'transform', value: { ...turn, sections: withoutMentions } } : { action: 'continue' }
          }
          const entries = await helpers.computeCatalog(turn.conversation.profileId)
          if (entries.length === 0) {
            return hadMentions ? { action: 'transform', value: { ...turn, sections: withoutMentions } } : { action: 'continue' }
          }
          const sections = [
            ...withoutMentions,
            { id: MENTIONS_CATALOG_SECTION_ID, text: renderProfileCatalogSection(entries, { dispatchToolNames: tools }) },
          ]
          return { action: 'transform', value: { ...turn, sections } }
        },
        { priority: CATALOG_HOOK_PRIORITY },
      )

      const listMentionableInputSchema = s.object({
        query: s.optional(s.string({ description: 'Filter prefix (empty by default)' })),
        conversationId: s.optional(
          s.number({
            description:
              'Explicit target conversation (used when the CLI has no calling context; Web conversation completion omits it and defers to the server context)',
          }),
        ),
        profileId: s.optional(
          s.string({
            minLength: 1,
            description:
              "Explicit target role (used with no conversation context, e.g. standby draft mode; with conversation context, the server conversation's role wins)",
          }),
        ),
      })

      const listMentionableOutputSchema = s.object({
        items: s.array(
          s.object({
            id: s.string(),
            label: s.string(),
            insertText: s.string(),
            hint: s.string(),
            icon: s.string(),
            reference: s.object({
              provider: s.string(),
              id: s.string(),
              label: s.string(),
              hint: s.string(),
              icon: s.string(),
              target: s.string(),
            }),
          }),
        ),
      })

      ctx.action<Infer<typeof listMentionableInputSchema>, { items: ProfileCompletionItem[] }>({
        id: 'list_mentionable',
        description:
          'List Profile candidates that the current conversation or a standby role can @ mention for collaboration as structured context reference items (--current / --conversation-id / --profile-id pick the context)',
        inputSchema: listMentionableInputSchema,
        outputSchema: listMentionableOutputSchema,
        exposeToPrompt: false,
        idempotent: true,
        async handler(input, context) {
          const conversationId = resolveMentionConversationId(input, context)
          let targetProfileId: string
          if (conversationId !== undefined) {
            targetProfileId = ctx.host.getConversation(conversationId).profileId
          } else if (input.profileId !== undefined) {
            targetProfileId = requireMentionProfile(await profiles.get(input.profileId), input.profileId).id
          } else {
            return rejectMissingMentionContext()
          }
          const query = (input.query ?? '').trim().replace(/^@+/, '').toLowerCase()
          const entries = await helpers.computeCatalog(targetProfileId)
          const items = entries
            .filter((entry) => {
              if (query === '') return true
              const safeId = redact(entry.id)
              const safeName = redact(entry.name)
              const safeSummary = entry.summary !== undefined ? redact(entry.summary) : ''
              const haystack = `${safeId}\n${safeName}\n${safeSummary}`.toLowerCase()
              return haystack.includes(query)
            })
            .map((entry) => toProfileCompletionItem(entry, MENTIONS_PLUGIN_ID, redact))
          return { items }
        },
      })

      ctx.ui.composerCompleter({
        id: MENTIONS_COMPLETER_ID,
        label: { en: 'Mention roles', 'zh-CN': '点名角色' },
        icon: 'bot',
        trigger: '@',
        priority: 100,
        source: { kind: 'action', actionId: 'list_mentionable' },
      })

      const listWorkspaceFilesInputSchema = s.object({
        query: s.optional(
          s.string({
            description: 'Optional space-tokenized filter matched case-insensitively against file names and relative paths',
          }),
        ),
        conversationId: s.optional(
          s.number({
            description:
              'Explicit target conversation (used when the CLI has no calling context; Web conversation completion omits it and defers to the server context)',
          }),
        ),
        profileId: s.optional(
          s.string({
            minLength: 1,
            description:
              'Explicit target profile (used when no conversation context exists, e.g. standby draft mode; returns an empty list if the profile has no explicit cwd)',
          }),
        ),
      })

      const listWorkspaceFilesOutputSchema = s.object({
        items: s.array(
          s.object({
            id: s.string(),
            label: s.string(),
            insertText: s.string(),
            hint: s.string(),
            icon: s.string(),
            reference: s.object({
              provider: s.string(),
              id: s.string(),
              label: s.string(),
              hint: s.string(),
              icon: s.string(),
            }),
          }),
        ),
      })

      ctx.action<Infer<typeof listWorkspaceFilesInputSchema>, { items: WorkspaceFileCompletionItem[] }>({
        id: 'list_workspace_files',
        visibility: 'public',
        description:
          'List workspace files for the current conversation or a standby profile with an explicit cwd as @ context reference completion items (--current / --conversation-id / --profile-id pick the context)',
        inputSchema: listWorkspaceFilesInputSchema,
        outputSchema: listWorkspaceFilesOutputSchema,
        exposeToPrompt: false,
        idempotent: true,
        async handler(input, context) {
          const conversationId = resolveMentionConversationId(input, context)
          let targetNodeId: string
          let targetCwd: string
          if (conversationId !== undefined) {
            const conv = ctx.host.getConversation(conversationId)
            targetNodeId = (conv.nodeId ?? '').trim() || 'local'
            targetCwd = conv.cwd.trim()
          } else if (input.profileId !== undefined) {
            const profile = requireMentionProfile(await profiles.get(input.profileId), input.profileId)
            targetNodeId = (profile.nodeId ?? '').trim() || 'local'
            targetCwd = (profile.cwd ?? '').trim()
          } else {
            return rejectMissingMentionContext()
          }
          // A standby role without an explicit cwd has nothing to list; conversations always carry one.
          if (targetCwd === '') {
            return { items: [] }
          }

          if (targetNodeId !== 'local' && !ctx.host.nodeIpc.isOnline(targetNodeId)) {
            throw new HelmxError(
              'node_offline',
              `Target node '${targetNodeId}' is offline; cannot list workspace files`,
              409,
              { nodeId: targetNodeId },
            )
          }

          let files = workspaceCache.get(targetNodeId, targetCwd)
          if (files === undefined) {
            files = await scanWorkspaceFiles(
              (nodeId, rootPath, opts, sig) => ctx.host.scanNodeTree(nodeId, rootPath, opts, sig),
              targetNodeId,
              targetCwd,
              {
                ...(context.signal !== undefined ? { signal: context.signal } : {}),
                ...(typeof ctx.host.redact === 'function' ? { redact: (text: string) => ctx.host.redact(text) } : {}),
              },
            )
            workspaceCache.set(targetNodeId, targetCwd, files)
          }

          const ranked = rankWorkspaceFiles(files, input.query ?? '', WORKSPACE_FILES_MAX_RESULTS)
          return {
            items: ranked.map(toWorkspaceFileCompletionItem),
          }
        },
      })

      ctx.ui.composerCompleter({
        id: WORKSPACE_FILES_COMPLETER_ID,
        label: { en: 'Workspace Files', 'zh-CN': '工作区文件' },
        icon: 'file-code',
        trigger: '@',
        priority: 60,
        purpose: 'workspace-files',
        source: { kind: 'action', actionId: 'list_workspace_files' },
      })

      const listConversationsInputSchema = s.object({
        query: s.optional(
          s.string({
            description: 'Optional filter matched case-insensitively against conversation id (#id), title, profileId, or tags',
          }),
        ),
        conversationId: s.optional(
          s.number({
            description: 'Optional calling conversation ID to exclude from completion candidates',
          }),
        ),
        limit: s.optional(s.integer({ minimum: 1, maximum: 50 })),
      })

      const listConversationsOutputSchema = s.object({
        items: s.array(
          s.object({
            id: s.string(),
            label: s.string(),
            insertText: s.string(),
            hint: s.string(),
            icon: s.string(),
            reference: s.object({
              provider: s.string(),
              id: s.string(),
              label: s.string(),
              hint: s.string(),
              icon: s.string(),
              target: s.string(),
            }),
          }),
        ),
      })

      ctx.action<
        Infer<typeof listConversationsInputSchema>,
        Infer<typeof listConversationsOutputSchema>
      >({
        id: 'list_conversations',
        visibility: 'public',
        description:
          'List recent conversations as @ context-reference completion items (lightweight pointers resolved via core:conversation without inlining full transcripts)',
        inputSchema: listConversationsInputSchema,
        outputSchema: listConversationsOutputSchema,
        exposeToPrompt: false,
        idempotent: true,
        handler(input, context) {
          const selfConvId = resolveMentionConversationId(input, context)
          const rawQuery = (input.query ?? '').trim().toLowerCase()
          const normalizedQuery = rawQuery.replace(/^[@#]+/, '')
          const maxItems = input.limit ?? 20
          const all = ctx.host.listConversations({ sort: 'updatedAt', limit: 200 })
          const items = []
          for (const conv of all) {
            if (selfConvId !== undefined && conv.id === selfConvId) continue
            const idStr = String(conv.id)
            const rawTitle = conv.title.trim()
            const title = rawTitle !== '' ? redact(rawTitle) : `Conversation #${conv.id}`
            const safeProfileId = redact(conv.profileId)
            if (normalizedQuery !== '') {
              const tags = Array.isArray(conv.tags) ? conv.tags.map((tag) => redact(tag)).join(' ') : ''
              const haystack = `${idStr} #${idStr} ${title} ${safeProfileId} ${tags}`.toLowerCase()
              if (!haystack.includes(normalizedQuery)) continue
            }
            const label = redact(`#${conv.id} ${title}`)
            const hint = redact(`@${safeProfileId}`)
            items.push({
              id: idStr,
              label,
              insertText: '',
              hint,
              icon: 'message-square',
              reference: {
                provider: CORE_CONVERSATION_REF_PROVIDER,
                id: idStr,
                label,
                hint,
                icon: 'message-square',
                target: `conversation:${conv.id}`,
              },
            })
            if (items.length >= maxItems) break
          }
          return { items }
        },
      })

      ctx.ui.composerCompleter({
        id: CONVERSATION_AT_MENTIONS_COMPLETER_ID,
        label: { en: 'Conversations', 'zh-CN': '引用会话' },
        icon: 'message-square',
        trigger: '@',
        priority: 40,
        source: { kind: 'action', actionId: 'list_conversations' },
      })

      const listArtifactsInputSchema = s.object({
        query: s.optional(
          s.string({
            description: 'Optional space-tokenized filter matched case-insensitively against artifact name, id, kind, or mimeType',
          }),
        ),
        conversationId: s.optional(
          s.integer({
            minimum: 1,
            description:
              'Explicit target conversation (used when the CLI has no calling context; Web conversation completion omits it and defers to the server context)',
          }),
        ),
        profileId: s.optional(
          s.string({
            minLength: 1,
            description:
              'Explicit target profile (used when no conversation context exists, e.g. standby draft mode; cleanly returns an empty list)',
          }),
        ),
        limit: s.optional(s.integer({ minimum: 1, maximum: 50 })),
      })

      const listArtifactsOutputSchema = s.object({
        items: s.array(
          s.object({
            id: s.string(),
            label: s.string(),
            insertText: s.string(),
            hint: s.string(),
            icon: s.string(),
            reference: s.object({
              provider: s.string(),
              id: s.string(),
              label: s.string(),
              hint: s.string(),
              icon: s.string(),
              target: s.string(),
            }),
          }),
        ),
      })

      ctx.action<
        Infer<typeof listArtifactsInputSchema>,
        { items: ArtifactCompletionItem[] }
      >({
        id: 'list_artifacts',
        visibility: 'public',
        description:
          'List artifacts belonging to the current conversation as @ context-reference completion items (--current / --conversation-id / --profile-id pick the context)',
        inputSchema: listArtifactsInputSchema,
        outputSchema: listArtifactsOutputSchema,
        exposeToPrompt: false,
        idempotent: true,
        async handler(input, context) {
          const conversationId = resolveMentionConversationId(input, context)
          if (conversationId !== undefined) {
            if (!Number.isSafeInteger(conversationId) || conversationId <= 0) {
              throw new HelmxError(
                'validation_error',
                `invalid conversationId: ${String(conversationId)}`,
                400,
                { conversationId },
              )
            }
            ctx.host.getConversation(conversationId)
            const artifacts = await ctx.host.listArtifacts(conversationId)
            const maxItems = input.limit ?? ARTIFACT_MENTIONS_MAX_RESULTS
            const matched = rankAndFilterArtifacts(
              artifacts,
              conversationId,
              input.query ?? '',
              maxItems,
              redact,
            )
            return {
              items: matched.map((artifact) => toArtifactCompletionItem(artifact, MENTIONS_PLUGIN_ID, redact)),
            }
          }
          if (input.profileId !== undefined) {
            requireMentionProfile(await profiles.get(input.profileId), input.profileId)
            return { items: [] }
          }
          return rejectMissingMentionContext()
        },
      })

      ctx.ui.composerCompleter({
        id: ARTIFACT_MENTIONS_COMPLETER_ID,
        label: { en: 'Artifacts', 'zh-CN': '当前会话产物' },
        icon: 'paperclip',
        trigger: '@',
        priority: 50,
        source: { kind: 'action', actionId: 'list_artifacts' },
      })

      ctx.provide<PluginContextResolver>(HELMX_CONTEXT_RESOLVER_CAPABILITY_ID, {
        resolve({ reference, conversation, maxBytes, signal }) {
          const refId = typeof reference.id === 'string' ? reference.id.trim() : ''
          if (refId.startsWith(PROFILE_REF_PREFIX)) {
            return resolveProfileContextReference({
              reference,
              conversation,
              maxBytes,
              signal,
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
            reference,
            conversation,
            maxBytes,
            signal,
            host: {
              getConversation: (id) => ctx.host.getConversation(id),
              listArtifacts: (conversationId) => ctx.host.listArtifacts(conversationId),
              readArtifact: (conversationId, artifactId, options) =>
                ctx.host.readArtifact(conversationId, artifactId, options),
              redact,
            },
          })
        },
      })
    },
  }
}
