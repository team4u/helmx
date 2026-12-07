/**
 * 全局并发态势 Hook：把 attention-model 纯函数接进 store 现场。
 *
 * 单一职责：从 store 各切片（会话 / 插件 / Profile / workbench 面板 / 插件
 * doc / 当前导航目标）推导后台在途索引与态势指示，并自洽发现、按需加载
 * workbench badge doc——不依赖侧栏抽屉是否展开（移动端合着抽屉时后台
 * 任务也不失明；ensurePluginDoc 幂等，多处挂载不重复请求）。
 * Activity Rail 对话空间圆点、移动端汉堡按钮圆点、侧栏工作集与会话总览页共用本 Hook 的同源输出。
 */
import { useEffect, useMemo } from 'react'
import { useWebLocale } from '../i18n/use-web-locale.js'
import {
  useActiveModal,
  useAuthConnection,
  useConversationBackgroundSlice,
  useConversations,
  useGroupedUi,
  useLocationTargets,
  usePluginDocsSubset,
  usePlugins,
  useProfilesSlice,
  useRightStage,
  useStoreActions,
} from '../lib/store-context.js'
import type { ConversationBackgroundIndex } from './conversation-status-model.js'
import {
  buildAttentionModel,
  buildMobileNavAttention,
  collectMobileNavAttentionDocs,
  collectViewedConversationIds,
  type GlobalAttentionIndicator,
  type MobileNavAttentionIndicator,
  type MobileNavScreenEntry,
} from './attention-model.js'
import { collectViewedScreenTargets } from './screen-status-model.js'
import { extractRailQuickEntries, extractSidebarViews } from './sidebar-model.js'

export interface GlobalAttentionValue {
  /** 入口视野外态势指示（按成员级排除正在查看的会话；灯色按 `STATUS_LIGHT_PRIORITY`：需处理 failed > blocked > 有新结果 done > 运行中 working > background）。 */
  indicator: GlobalAttentionIndicator
  /** 当前可见的主屏/分屏/顶层抽屉/关联弹窗目标，用于成员级视野外排除与 `unread_done` 乐观已读。 */
  viewedConversationIds: ReadonlySet<number>
  /** 后台在途索引（与会话行单灯位、插件 SDK 快照共享同一事实源）。 */
  background: ConversationBackgroundIndex
}

export function useGlobalAttention(): GlobalAttentionValue {
  const { authenticated } = useAuthConnection()
  const { primaryTarget, rightTarget } = useLocationTargets()
  const rightStage = useRightStage()
  const activeModal = useActiveModal()
  const { badgeDocs, pendingBadgeDocs, snapshot: backgroundSnapshot } = useConversationBackgroundSlice()
  const conversations = useConversations()
  const plugins = usePlugins()
  const { profiles } = useProfilesSlice()
  const { ensurePluginDoc } = useStoreActions()

  const background = backgroundSnapshot.byConversation
  useEffect(() => {
    if (!authenticated) return
    for (const ref of badgeDocs) {
      if (pendingBadgeDocs.has(`${ref.pluginId}/${ref.doc}`)) {
        void ensurePluginDoc(ref.pluginId, ref.doc)
      }
    }
  }, [badgeDocs, pendingBadgeDocs, authenticated, ensurePluginDoc])

  const viewedConversationIds = useMemo(
    () => collectViewedConversationIds({ primaryTarget, rightTarget, rightStage, activeModal }),
    [primaryTarget, rightTarget, rightStage, activeModal],
  )
  const indicator = useMemo(
    () => buildAttentionModel({ conversations, background, profiles, plugins, viewedConversationIds }),
    [conversations, background, profiles, plugins, viewedConversationIds],
  )
  return { indicator, background, viewedConversationIds }
}

/**
 * 移动端折叠汉堡按钮全态势 Hook：
 * 在 `useGlobalAttention()`（会话视野外态势）之上，叠加所有声明了 `workspaceTabs.itemStatus`
 * 或 `sidebar.item` `badge` 的插件侧栏入口视野外状态，并自洽按需加载对应 public doc
 * （不依赖移动端侧栏抽屉展开；Activity Rail 对话空间按钮仍继续消费纯粹的 `useGlobalAttention()`）。
 */
export function useMobileNavAttention(): MobileNavAttentionIndicator {
  const { authenticated } = useAuthConnection()
  const { primaryTarget, rightTarget } = useLocationTargets()
  const rightStage = useRightStage()
  const groupedUi = useGroupedUi()
  const conversations = useConversations()
  const { ensurePluginDoc } = useStoreActions()
  const { locale, t } = useWebLocale()
  const { indicator: conversationIndicator } = useGlobalAttention()

  const entries = useMemo<MobileNavScreenEntry[]>(() => {
    const quickEntries = extractRailQuickEntries(
      groupedUi.sidebarItems,
      groupedUi.screens,
      conversations,
      locale,
    )
    const viewEntries = extractSidebarViews(
      groupedUi.sidebarItems,
      conversations,
      locale,
      groupedUi.screens,
    )
    const result: MobileNavScreenEntry[] = []
    for (const item of [...quickEntries, ...viewEntries]) {
      if (item.target.kind !== 'screen') continue
      result.push({
        pluginId: item.pluginId,
        label: item.label,
        target: item.target,
        ...(item.badge !== undefined ? { badge: item.badge } : {}),
      })
    }
    return result
  }, [groupedUi.sidebarItems, groupedUi.screens, conversations, locale])

  const docRefs = useMemo(
    () => collectMobileNavAttentionDocs(entries, groupedUi.screens),
    [entries, groupedUi.screens],
  )
  const docKeys = useMemo(
    () => docRefs.map((ref) => `${ref.pluginId}/${ref.doc}`),
    [docRefs],
  )
  const pluginDocs = usePluginDocsSubset(docKeys)

  useEffect(() => {
    if (!authenticated) return
    for (const ref of docRefs) {
      if (!Object.hasOwn(pluginDocs, `${ref.pluginId}/${ref.doc}`)) {
        void ensurePluginDoc(ref.pluginId, ref.doc)
      }
    }
  }, [docRefs, pluginDocs, authenticated, ensurePluginDoc])

  const viewedScreenTargets = useMemo(
    () => collectViewedScreenTargets({ primaryTarget, rightTarget, rightStage }),
    [primaryTarget, rightTarget, rightStage],
  )

  return useMemo(
    () =>
      buildMobileNavAttention({
        conversationIndicator,
        entries,
        screens: groupedUi.screens,
        pluginDocs,
        viewedScreenTargets,
        locale,
        t,
      }),
    [conversationIndicator, entries, groupedUi.screens, pluginDocs, viewedScreenTargets, locale, t],
  )
}
