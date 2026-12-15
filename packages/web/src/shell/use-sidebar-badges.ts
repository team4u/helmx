import { useEffect, useMemo } from 'react'
import { useAuthConnection, useGroupedUi, usePluginDocsSubset, useStoreActions } from '../lib/store-context.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import {
  collectSidebarBadgeDocs,
  resolveSidebarViewBadge,
  type ResolvedSidebarBadge,
  type SidebarViewItem,
} from './sidebar-model.js'

export function useSidebarBadges(items: ReadonlyArray<SidebarViewItem>): ReadonlyMap<string, ResolvedSidebarBadge> {
  const { authenticated } = useAuthConnection()
  const { locale } = useWebLocale()
  const groupedUi = useGroupedUi()
  const { ensurePluginDoc } = useStoreActions()

  const badgeDocs = useMemo(() => collectSidebarBadgeDocs(items, groupedUi.screens), [items, groupedUi.screens])
  const badgeDocKeys = useMemo(() => badgeDocs.map((r) => `${r.pluginId}/${r.doc}`), [badgeDocs])
  const pluginDocs = usePluginDocsSubset(badgeDocKeys)

  useEffect(() => {
    if (authenticated) for (const r of badgeDocs) void ensurePluginDoc(r.pluginId, r.doc)
  }, [badgeDocs, authenticated, ensurePluginDoc])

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
