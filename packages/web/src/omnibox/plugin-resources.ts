/**
 * Maps asynchronous `/api/omnibox/search` `pluginItems` and `/api/omnibox/suggest`
 * `items` (`OmniboxPluginHit[]`) into unified `OmniboxItem` rows with strict target
 * validation and preserved `contextMatch` affinity metadata.
 */
import {
  resolveLocalizedText,
  type ConversationSummary,
  type HelmxLocale,
  type OmniboxPluginHit,
  type PluginSummary,
  type ScreenSpec,
} from '@helmx/protocol/browser'
import { resolveTargetString, type QualifiedUiSpec } from '../lib/types.js'
import { targetToWorkspaceTabKey } from '../shell/workspace-tabs-model.js'
import { dedupeStrings, extractLocalizedStrings, resolveOptionalLocalizedText } from './item-helpers.js'
import type { DedicatedOmniboxScope, OmniboxItem, OmniboxKind, OmniboxSecondaryAction } from './types.js'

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
    // Plugin Iron Rule #1: never surface ghost hits from a plugin known to be disabled.
    if (plugin !== undefined && !plugin.enabled) continue
    const resolvedTarget = resolveTargetString(hit.target, [...conversations])
    if (resolvedTarget === null) continue
    seen.add(hit.id)

    const title = resolveLocalizedText(hit.title, locale).trim()
    if (title === '') continue
    const subtitle = resolveOptionalLocalizedText(hit.subtitle, locale)
    const badgeLabel = resolveOptionalLocalizedText(hit.badge, locale)
    const pluginName =
      plugin !== undefined ? resolveLocalizedText(plugin.name, locale) || hit.pluginId : hit.pluginId
    const breadcrumb =
      Array.isArray(hit.breadcrumb) && hit.breadcrumb.length > 0
        ? hit.breadcrumb
            .map((part) => resolveLocalizedText(part, locale).trim())
            .filter(Boolean)
        : [pluginName]

    const kind: OmniboxKind = hit.kind ?? 'resource'
    const scope: DedicatedOmniboxScope = kind === 'command' ? 'commands' : 'pages'
    const workspaceTabKey =
      resolvedTarget.kind === 'screen' || resolvedTarget.kind === 'conversation'
        ? targetToWorkspaceTabKey(resolvedTarget, screens)
        : undefined

    let secondaryAction: OmniboxSecondaryAction | undefined
    if (hit.secondaryAction !== undefined) {
      const secondaryLabel = resolveLocalizedText(hit.secondaryAction.label, locale).trim()
      const secondaryTarget = resolveTargetString(hit.secondaryAction.target, [...conversations])
      if (secondaryLabel !== '' && secondaryTarget !== null) {
        secondaryAction = {
          label: secondaryLabel,
          ...(hit.secondaryAction.icon !== undefined ? { icon: hit.secondaryAction.icon } : {}),
          intent: {
            type: 'navigate',
            target: secondaryTarget,
            ...(typeof hit.secondaryAction.focusAnchor === 'string' && hit.secondaryAction.focusAnchor.trim() !== ''
              ? { focusAnchor: hit.secondaryAction.focusAnchor.trim() }
              : {}),
          },
        }
      }
    }

    out.push({
      id: `plugin-hit:${hit.id}`,
      kind,
      scope,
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
      affinity: {
        pluginId: hit.pluginId,
      },
      searchTerms: {
        primary: dedupeStrings([title, ...extractLocalizedStrings(hit.title)]),
        breadcrumb: dedupeStrings([
          ...breadcrumb,
          ...(hit.breadcrumb ?? []).flatMap((b) => extractLocalizedStrings(b)),
          hit.pluginId,
        ]),
        aliases: dedupeStrings([
          ...extractLocalizedStrings(hit.subtitle),
          hit.itemId,
          hit.id,
        ]),
      },
      intent: {
        type: 'navigate',
        target: resolvedTarget,
        ...(typeof hit.focusAnchor === 'string' && hit.focusAnchor.trim() !== ''
          ? { focusAnchor: hit.focusAnchor.trim() }
          : {}),
      },
    })
  }

  return out
}
