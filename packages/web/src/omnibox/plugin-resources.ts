import {
  resolveLocalizedText, type ConversationSummary, type HelmxLocale,
  type OmniboxPluginHit, type PluginSummary, type ScreenSpec,
} from '@helmx/protocol/browser'
import { resolveTargetString, type QualifiedUiSpec } from '../lib/types.js'
import { targetToWorkspaceTabKey } from '../shell/workspace-tabs-model.js'
import { dedupeStrings, extractLocalizedStrings, resolveOptionalLocalizedText } from './item-helpers.js'
import type { OmniboxActionConfirm, OmniboxItem, OmniboxSecondaryAction } from './types.js'

function resolveSecondaryAction(
  hit: OmniboxPluginHit,
  conversations: ReadonlyArray<ConversationSummary>,
  locale: HelmxLocale,
): OmniboxSecondaryAction | undefined {
  const sec = hit.secondaryAction
  if (sec === undefined) return undefined
  const label = resolveLocalizedText(sec.label, locale).trim()
  if (label === '') return undefined
  const icon = sec.icon !== undefined ? { icon: sec.icon } : {}

  if ('actionId' in sec && typeof sec.actionId === 'string') {
    const actionId = sec.actionId.trim()
    if (actionId === '') return undefined
    let confirm: OmniboxActionConfirm | undefined
    if (sec.confirm !== undefined) {
      const title = resolveLocalizedText(sec.confirm.title, locale).trim()
      if (title !== '') {
        const description = resolveOptionalLocalizedText(sec.confirm.description, locale)
        const confirmText = resolveOptionalLocalizedText(sec.confirm.confirmText, locale)
        confirm = {
          title,
          ...(description !== undefined ? { description } : {}),
          ...(confirmText !== undefined ? { confirmText } : {}),
          ...(sec.confirm.danger !== undefined ? { danger: sec.confirm.danger } : {}),
        }
      }
    }
    const successNotice = resolveOptionalLocalizedText(sec.successNotice, locale)
    return {
      label,
      ...icon,
      intent: {
        type: 'plugin-action',
        pluginId: hit.pluginId,
        actionId,
        ...(sec.input !== undefined ? { input: sec.input } : {}),
        ...(confirm !== undefined ? { confirm } : {}),
        ...(successNotice !== undefined ? { successNotice, noticeLevel: sec.noticeLevel } : {}),
      },
    }
  }
  if ('target' in sec && typeof sec.target === 'string') {
    const target = resolveTargetString(sec.target, [...conversations])
    if (target === null) return undefined
    const anchor = typeof sec.focusAnchor === 'string' && sec.focusAnchor.trim() !== '' ? { focusAnchor: sec.focusAnchor.trim() } : {}
    return { label, ...icon, intent: { type: 'navigate', target, ...anchor } }
  }
  return undefined
}

export function buildAsyncPluginResourceItems(
  hits: ReadonlyArray<OmniboxPluginHit>,
  conversations: ReadonlyArray<ConversationSummary>,
  plugins: ReadonlyArray<PluginSummary>,
  locale: HelmxLocale,
  screens?: ReadonlyArray<QualifiedUiSpec<ScreenSpec>>,
): OmniboxItem[] {
  const pluginById = new Map(plugins.map((p) => [p.id, p] as const))
  const out: OmniboxItem[] = []
  const seen = new Set<string>()

  for (const hit of hits) {
    if (seen.has(hit.id)) continue
    const plugin = pluginById.get(hit.pluginId)
    if (plugin !== undefined && !plugin.enabled) continue
    const target = resolveTargetString(hit.target, [...conversations])
    if (target === null) continue
    seen.add(hit.id)

    const title = resolveLocalizedText(hit.title, locale).trim()
    if (title === '') continue
    const subtitle = resolveOptionalLocalizedText(hit.subtitle, locale)
    const badgeLabel = resolveOptionalLocalizedText(hit.badge, locale)
    const pluginName = plugin !== undefined ? resolveLocalizedText(plugin.name, locale) || hit.pluginId : hit.pluginId
    const breadcrumb = Array.isArray(hit.breadcrumb) && hit.breadcrumb.length > 0
      ? hit.breadcrumb.map((p) => resolveLocalizedText(p, locale).trim()).filter(Boolean)
      : [pluginName]
    const kind = hit.kind ?? 'resource'
    const workspaceTabKey = target.kind === 'screen' || target.kind === 'conversation' ? targetToWorkspaceTabKey(target, screens) : undefined
    const secondaryAction = resolveSecondaryAction(hit, conversations, locale)
    const focusAnchor = typeof hit.focusAnchor === 'string' && hit.focusAnchor.trim() !== '' ? hit.focusAnchor.trim() : undefined

    out.push({
      id: `plugin-hit:${hit.id}`,
      kind,
      scope: kind === 'command' ? 'commands' : 'pages',
      group: 'resources',
      title,
      ...(breadcrumb.length > 0 ? { breadcrumb } : {}),
      ...(subtitle !== undefined ? { subtitle } : {}),
      icon: hit.icon ?? 'puzzle',
      ...(badgeLabel !== undefined ? { statusBadge: { label: badgeLabel, tone: 'neutral' as const } } : {}),
      isAsync: true,
      ...(typeof hit.score === 'number' && Number.isFinite(hit.score) ? { providerScore: hit.score } : {}),
      ...(hit.contextMatch !== undefined ? { contextMatch: hit.contextMatch } : {}),
      ...(workspaceTabKey !== undefined ? { workspaceTabKey } : {}),
      ...(secondaryAction !== undefined ? { secondaryAction } : {}),
      affinity: { pluginId: hit.pluginId },
      searchTerms: {
        primary: dedupeStrings([title, ...extractLocalizedStrings(hit.title)]),
        breadcrumb: dedupeStrings([...breadcrumb, ...(hit.breadcrumb ?? []).flatMap(extractLocalizedStrings), hit.pluginId]),
        aliases: dedupeStrings([...extractLocalizedStrings(hit.subtitle), hit.itemId, hit.id]),
      },
      intent: { type: 'navigate', target, ...(focusAnchor !== undefined ? { focusAnchor } : {}) },
    })
  }
  return out
}
