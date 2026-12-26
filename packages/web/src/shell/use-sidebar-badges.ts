import { useMemo } from 'react'
import { useActivityDocs } from './use-attention-indicator.js'
import { useGroupedUi } from '../lib/store-context.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import {
  collectSidebarBadgeDocs,
  resolveSidebarViewBadge,
  type ResolvedSidebarBadge,
  type SidebarViewItem,
} from './sidebar-model.js'

export function useSidebarBadges(items: ReadonlyArray<SidebarViewItem>): ReadonlyMap<string, ResolvedSidebarBadge> {
  const { locale } = useWebLocale()
  const groupedUi = useGroupedUi()

  const badgeDocs = useMemo(() => collectSidebarBadgeDocs(items, groupedUi.screens), [items, groupedUi.screens])
  const pluginDocs = useActivityDocs(badgeDocs)

  return useMemo(() => {
    const byCoord = new Map(groupedUi.screens.map((s) => [`${s.pluginId}/${s.spec.id}`, s] as const))
    const map = new Map<string, ResolvedSidebarBadge>()
    for (const item of items) {
      const screen = item.target.kind === 'screen' ? byCoord.get(`${item.target.pluginId}/${item.target.screenId}`) : undefined
      const resolved = resolveSidebarViewBadge({ item, screen, pluginDocs, locale })
      if (resolved !== null) map.set(item.key, resolved)
    }
    return map
  }, [items, groupedUi.screens, pluginDocs, locale])
}
