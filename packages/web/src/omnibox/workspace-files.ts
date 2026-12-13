/**
 * Dynamic capability discovery (`purpose: 'workspace-files'`) and result mapping
 * for workspace file hits into unified `OmniboxItem` rows for joint search.
 */
import {
  isPluginSummaryActive,
  type ActionManifest,
  type ComposerCompleterSpec,
  type ConversationSummary,
  type PluginSummary,
} from '@helmx/protocol/browser'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { matchesUiScope, type QualifiedUiSpec } from '../lib/types.js'
import { dedupeStrings } from './item-helpers.js'
import type { OmniboxItem } from './types.js'

export interface OmniboxWorkspaceFileHit {
  readonly id: string
  readonly label: string
  readonly hint?: string
  readonly icon?: string
  readonly conversationId: number
  /** Query sent to the file provider. Empty for the unfiltered workspace snapshot. */
  readonly serverQuery: string
}

export type OmniboxWorkspaceFileItem = OmniboxItem & Pick<OmniboxWorkspaceFileHit, 'serverQuery'>

export interface ResolvedWorkspaceFileProvider {
  readonly pluginId: string
  readonly actionId: string
  readonly priority: number
}

function acceptsWorkspaceFileSearchInput(action: ActionManifest): boolean {
  if (action.idempotent !== true || action.visibility === 'internal') return false
  const schema = action.inputSchema as { properties?: Record<string, unknown> } | undefined
  const props = schema?.properties
  if (props === undefined || typeof props !== 'object') return false
  return Object.hasOwn(props, 'conversationId') && Object.hasOwn(props, 'query')
}

/**
 * Discovers active, in-scope `composer.completer` contributions explicitly declaring
 * `purpose: 'workspace-files'` and backed by a verified idempotent action accepting
 * `{ conversationId, query }`. Zero hardcoded plugin IDs and zero UI-appearance guesses.
 */
export function resolveWorkspaceFileSearchProviders({
  composerCompleters,
  plugins,
  actions,
  activeConversation,
}: {
  composerCompleters: ReadonlyArray<QualifiedUiSpec<ComposerCompleterSpec>>
  plugins: ReadonlyArray<PluginSummary>
  actions: ReadonlyArray<ActionManifest>
  activeConversation: ConversationSummary | undefined
}): ResolvedWorkspaceFileProvider[] {
  if (activeConversation === undefined) return []
  const pluginById = new Map(plugins.map((p) => [p.id, p] as const))
  const actionByKey = new Map<string, ActionManifest>(
    actions.map((a) => [`${a.pluginId}:${a.id}`, a]),
  )
  const seen = new Set<string>()
  const out: ResolvedWorkspaceFileProvider[] = []

  for (const completer of composerCompleters) {
    if (completer.spec.purpose !== 'workspace-files') continue
    if (completer.spec.source.kind !== 'action') continue
    const uiPlugin = pluginById.get(completer.pluginId)
    if (uiPlugin === undefined || !isPluginSummaryActive(uiPlugin)) continue
    if (!matchesUiScope(activeConversation, completer.spec.scope)) continue

    const actionPluginId = completer.spec.source.actionPluginId ?? completer.pluginId
    const actionPlugin = pluginById.get(actionPluginId)
    if (actionPlugin === undefined || !isPluginSummaryActive(actionPlugin)) continue

    const actionId = completer.spec.source.actionId
    const actionKey = `${actionPluginId}:${actionId}`
    const manifest = actionByKey.get(actionKey)
    if (manifest === undefined || !acceptsWorkspaceFileSearchInput(manifest)) continue
    if (seen.has(actionKey)) continue
    seen.add(actionKey)

    out.push({
      pluginId: actionPluginId,
      actionId,
      priority: completer.spec.priority ?? 0,
    })
  }

  out.sort((a, b) => b.priority - a.priority || a.pluginId.localeCompare(b.pluginId) || a.actionId.localeCompare(b.actionId))
  return out
}

export function buildAsyncWorkspaceFileItems(
  hits: ReadonlyArray<OmniboxWorkspaceFileHit>,
  activeConversation: ConversationSummary | undefined,
  t: WebMessageTranslator,
): OmniboxWorkspaceFileItem[] {
  const seen = new Set<string>()
  const out: OmniboxWorkspaceFileItem[] = []
  const groupCrumb = t('modals.omnibox.group.files')

  for (const hit of hits) {
    const relPath = (hit.id || '').trim()
    if (relPath === '') continue
    const dedupKey = `${hit.conversationId}:${relPath}`
    if (seen.has(dedupKey)) continue
    seen.add(dedupKey)

    const label = hit.label.trim() || relPath.split('/').pop() || relPath
    const subtitle = hit.hint?.trim() || relPath

    out.push({
      id: `workspace-file:${hit.conversationId}:${relPath}`,
      kind: 'resource',
      scope: 'pages',
      group: 'files',
      title: label,
      breadcrumb: [groupCrumb],
      subtitle,
      icon: hit.icon === 'file-text' ? 'file-text' : 'file-code',
      isAsync: true,
      serverQuery: hit.serverQuery,
      affinity: {
        surfaces: ['conversation'],
        conversationId: hit.conversationId,
        ...(activeConversation?.profileId !== undefined ? { profileId: activeConversation.profileId } : {}),
      },
      searchTerms: {
        primary: dedupeStrings([label, relPath]),
        breadcrumb: dedupeStrings([groupCrumb, 'Workspace files', '工作区文件']),
        aliases: dedupeStrings([relPath, subtitle, 'file', 'workspace', '文件', '工作区']),
        exactTokens: [relPath, label],
      },
      intent: {
        type: 'workspace-file',
        conversationId: hit.conversationId,
        path: relPath,
      },
    })
  }

  return out
}
