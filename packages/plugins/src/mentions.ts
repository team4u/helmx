/**
 * builtin:mentions: cross-Profile `@` collaboration & workspace file `@` completion plugin (toggleable).
 *
 * Responsibilities:
 * - Low-priority `before_turn` (priority -100, running after default tool-stripping hooks) injects
 *   `mentions.catalog` (`<available_profiles>`) when active dispatch tools (`DISPATCH_TOOLS_CAPABILITY_ID`) survive;
 * - Exposes the idempotent `list_mentionable` action (the `@` role completion source, CLI `helmx mentions list_mentionable`);
 * - Exposes the idempotent `list_workspace_files` action (the `@` workspace file completion source, CLI `helmx mentions list_workspace_files`);
 * - Registers the composer `@` completion sources `role-mentions` (priority 100) and `workspace-files` (priority 60).
 */
import {
  HelmxError,
  isPluginSummaryActive,
  type DispatchToolsCapability,
  type HelmxPluginContext,
  type PluginDefinition,
  type Profile,
} from '@helmx/protocol'
import { DISPATCH_TOOLS_CAPABILITY_ID } from './contracts.js'
import {
  describeHint,
  extractSystemSummary,
  isCollaborationCandidate,
  renderProfileCatalogSection,
  toCatalogEntry,
  type ProfileCatalogEntry,
} from './mentions/catalog.js'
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

/** Catalog injection hook priority: below default 0 so it runs after tool-stripping hooks. */
const CATALOG_HOOK_PRIORITY = -100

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

  return { computeCatalog, dispatchToolNames }
}

export function createMentionsPlugin(): PluginDefinition {
  return {
    id: MENTIONS_PLUGIN_ID,
    name: { en: 'Role Mentions', 'zh-CN': '角色点名' },
    description: {
      en: 'Provides @ role mention and workspace file completion in the composer, and injects the cross-role collaboration catalog (<available_profiles>) when dispatch tools are active.',
      'zh-CN': '在输入框提供 @ 角色点名与工作区文件补全，并在存在派工工具时注入可协作角色目录（<available_profiles>）。',
    },
    icon: 'bot',
    version: '0.1.0',
    definePlugin(ctx) {
      const { profiles } = ctx.host
      const helpers = createMentionsRuntimeHelpers(ctx)
      const workspaceCache = createWorkspaceFileCache()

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

      ctx.action<
        { query?: string; conversationId?: number; profileId?: string },
        { items: Array<{ id: string; label: string; insertText: string; hint: string; icon: string }> }
      >({
        id: 'list_mentionable',
        description:
          'List Profile candidates that the current conversation or a standby role can @ mention for collaboration (the @ completion source; --current / --conversation-id / --profile-id pick the context)',
        inputSchema: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'Filter prefix (empty by default)' },
            conversationId: {
              type: 'number',
              description:
                'Explicit target conversation (used when the CLI has no calling context; Web conversation completion omits it and defers to the server context)',
            },
            profileId: {
              type: 'string',
              minLength: 1,
              description:
                "Explicit target role (used with no conversation context, e.g. standby draft mode; with conversation context, the server conversation's role wins)",
            },
          },
          additionalProperties: false,
        },
        outputSchema: {
          type: 'object',
          properties: {
            items: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'string' },
                  label: { type: 'string' },
                  insertText: { type: 'string' },
                  hint: { type: 'string' },
                  icon: { type: 'string' },
                },
                required: ['id', 'label', 'insertText', 'hint', 'icon'],
                additionalProperties: false,
              },
            },
          },
          required: ['items'],
          additionalProperties: false,
        },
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
          const query = (input.query ?? '').trim().toLowerCase()
          const entries = await helpers.computeCatalog(targetProfileId)
          const items = entries
            .filter((entry) => {
              if (query === '') return true
              const haystack = `${entry.id}\n${entry.name}\n${entry.summary ?? ''}`.toLowerCase()
              return haystack.includes(query)
            })
            .map((entry) => ({
              id: entry.id,
              label: `@${entry.id} · ${entry.name}`,
              insertText: `@${entry.id} `,
              hint: describeHint(entry),
              icon: 'bot',
            }))
          return { items }
        },
      })

      ctx.ui.composerCompleter({
        id: MENTIONS_COMPLETER_ID,
        label: { en: 'Mention roles', 'zh-CN': '点名角色' },
        trigger: '@',
        priority: 100,
        source: { kind: 'action', actionId: 'list_mentionable' },
      })

      ctx.action<
        { query?: string; conversationId?: number; profileId?: string },
        { items: WorkspaceFileCompletionItem[] }
      >({
        id: 'list_workspace_files',
        visibility: 'public',
        description:
          'List workspace files for the current conversation or a standby profile with an explicit cwd as @ context reference completion items (--current / --conversation-id / --profile-id pick the context)',
        inputSchema: {
          type: 'object',
          properties: {
            query: {
              type: 'string',
              description: 'Optional space-tokenized filter matched case-insensitively against file names and relative paths',
            },
            conversationId: {
              type: 'number',
              description:
                'Explicit target conversation (used when the CLI has no calling context; Web conversation completion omits it and defers to the server context)',
            },
            profileId: {
              type: 'string',
              minLength: 1,
              description:
                'Explicit target profile (used when no conversation context exists, e.g. standby draft mode; returns an empty list if the profile has no explicit cwd)',
            },
          },
          additionalProperties: false,
        },
        outputSchema: {
          type: 'object',
          properties: {
            items: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'string' },
                  label: { type: 'string' },
                  insertText: { type: 'string' },
                  hint: { type: 'string' },
                  icon: { type: 'string' },
                  reference: {
                    type: 'object',
                    properties: {
                      provider: { type: 'string' },
                      id: { type: 'string' },
                      label: { type: 'string' },
                      hint: { type: 'string' },
                      icon: { type: 'string' },
                    },
                    required: ['provider', 'id', 'label', 'hint', 'icon'],
                    additionalProperties: false,
                  },
                },
                required: ['id', 'label', 'insertText', 'hint', 'icon', 'reference'],
                additionalProperties: false,
              },
            },
          },
          required: ['items'],
          additionalProperties: false,
        },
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
        trigger: '@',
        priority: 60,
        source: { kind: 'action', actionId: 'list_workspace_files' },
      })
    },
  }
}
