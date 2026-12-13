/**
 * 侧栏视图徽标 Hook：把 sidebar.item badge 声明接进 store 现场。
 *
 * 单一职责：为携带 badge 声明的视图项（Rail 快捷入口 / 左栏视图行 / 移动端
 * 快捷导航簇同源）按需发现并加载对应插件 public doc（ensurePluginDoc 幂等，
 * 多处挂载不重复请求），并从 pluginDocs 解析出「项 key -> 已解析徽标」映射。
 * 无信号（计数为 0 且无静默灯点）不进映射——消费方零视觉残留；插件停用后
 * 其 UI 贡献与 doc 均从 store 消失，徽标自然归零，无需特判插件 ID。
 */
import { useEffect, useMemo } from 'react'
import type { ScreenSpec } from '@helmx/protocol/browser'
import { useAuthConnection, useGroupedUi, usePluginDocsSubset, useStoreActions } from '../lib/store-context.js'
import type { QualifiedUiSpec } from '../lib/types.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import {
  collectSidebarBadgeDocs,
  resolveSidebarViewBadge,
  type ResolvedSidebarBadge,
  type SidebarViewItem,
} from './sidebar-model.js'

/** 返回「视图项 key（`${pluginId}/${spec.id}`）-> 已解析徽标」只读映射（无信号项缺省）。 */
export function useSidebarBadges(items: ReadonlyArray<SidebarViewItem>): ReadonlyMap<string, ResolvedSidebarBadge> {
  const { authenticated } = useAuthConnection()
  const { locale } = useWebLocale()
  const groupedUi = useGroupedUi()
  const { ensurePluginDoc } = useStoreActions()

  const badgeDocs = useMemo(() => collectSidebarBadgeDocs(items, groupedUi.screens), [items, groupedUi.screens])
  const badgeDocKeys = useMemo(
    () => badgeDocs.map((ref) => `${ref.pluginId}/${ref.doc}`),
    [badgeDocs],
  )
  const pluginDocs = usePluginDocsSubset(badgeDocKeys)
  useEffect(() => {
    if (!authenticated) return
    for (const ref of badgeDocs) void ensurePluginDoc(ref.pluginId, ref.doc)
  }, [badgeDocs, authenticated, ensurePluginDoc])

  return useMemo(() => {
    const screenByCoord = new Map<string, QualifiedUiSpec<ScreenSpec>>()
    for (const screen of groupedUi.screens) {
      screenByCoord.set(`${screen.pluginId}/${screen.spec.id}`, screen)
    }
    const map = new Map<string, ResolvedSidebarBadge>()
    for (const item of items) {
      const matchedScreen =
        item.target.kind === 'screen'
          ? screenByCoord.get(`${item.target.pluginId}/${item.target.screenId}`)
          : undefined
      const resolved = resolveSidebarViewBadge({
        item,
        screen: matchedScreen,
        pluginDocs,
        locale,
      })
      if (resolved !== null) map.set(item.key, resolved)
    }
    return map
  }, [items, groupedUi.screens, pluginDocs, locale])
}
