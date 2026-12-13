/**
 * Maps workspace file hits (from `builtin:mentions.list_workspace_files`) into
 * unified `OmniboxItem` rows for joint search with messages and pages.
 */
import type { ConversationSummary } from '@helmx/protocol/browser'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { dedupeStrings } from './item-helpers.js'
import type { OmniboxItem } from './types.js'

export interface OmniboxWorkspaceFileHit {
  readonly id: string
  readonly label: string
  readonly hint?: string
  readonly icon?: string
  readonly conversationId: number
}

export function buildAsyncWorkspaceFileItems(
  hits: ReadonlyArray<OmniboxWorkspaceFileHit>,
  activeConversation: ConversationSummary | undefined,
  t: WebMessageTranslator,
): OmniboxItem[] {
  const seen = new Set<string>()
  const out: OmniboxItem[] = []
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
