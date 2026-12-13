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
  useUiPreferences,
} from '../lib/store-context.js'
import type { ConversationBackgroundIndex } from './conversation-status-model.js'
import {
  buildAttentionModel,
  buildScreenEntriesAttention,
  collectMobileNavAttentionDocs,
  collectViewedConversationIds,
  mergeConversationAndScreenAttention,
  type GlobalAttentionIndicator,
  type MobileNavAttentionIndicator,
  type MobileNavScreenEntry,
  type ScreenEntriesAttentionIndicator,
} from './attention-model.js'
import { collectViewedScreenTargets } from './screen-status-model.js'
import { extractRailQuickEntries, extractSidebarViews, type SidebarViewItem } from './sidebar-model.js'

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

function toMobileNavScreenEntries(items: ReadonlyArray<SidebarViewItem>): MobileNavScreenEntry[] {
  const result: MobileNavScreenEntry[] = []
  for (const item of items) {
    if (item.target.kind !== 'screen') continue
    result.push({
      pluginId: item.pluginId,
      label: item.label,
      target: item.target,
      ...(item.badge !== undefined ? { badge: item.badge } : {}),
    })
  }
  return result
}

/** 内部共用 Hook：按需加载插件状态 doc，并按当前视野排除聚合一组插件屏入口的最高优先级状态灯。 */
function useScreenEntriesAttention(
  entries: ReadonlyArray<MobileNavScreenEntry>,
): ScreenEntriesAttentionIndicator {
  const { authenticated } = useAuthConnection()
  const { primaryTarget, rightTarget, rightOpen } = useLocationTargets()
  const rightStage = useRightStage()
  const groupedUi = useGroupedUi()
  const { ensurePluginDoc } = useStoreActions()
  const { locale } = useWebLocale()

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
    () =>
      collectViewedScreenTargets({
        primaryTarget,
        rightTarget,
        rightStage: rightOpen ? rightStage : undefined,
      }),
    [primaryTarget, rightTarget, rightOpen, rightStage],
  )

  return useMemo(
    () =>
      buildScreenEntriesAttention({
        entries,
        screens: groupedUi.screens,
        pluginDocs,
        viewedScreenTargets,
        locale,
      }),
    [entries, groupedUi.screens, pluginDocs, viewedScreenTargets, locale],
  )
}

/**
 * Activity Rail「视图空间」入口视野外态势 Hook：
 * 仅聚合归属视图空间（非 `quickEntry`）的插件侧栏入口，按需加载其 public doc 并按
 * `STATUS_LIGHT_PRIORITY` 裁决最高优先级状态灯；与 `quickEntry` 独立图标及对话空间互不串台。
 */
export function useViewsSpaceAttention(): ScreenEntriesAttentionIndicator {
  const groupedUi = useGroupedUi()
  const conversations = useConversations()
  const { locale } = useWebLocale()
  const { sidebarViews } = useUiPreferences()

  const entries = useMemo<MobileNavScreenEntry[]>(() => {
    const viewEntries = extractSidebarViews(
      groupedUi.sidebarItems,
      conversations,
      locale,
      groupedUi.screens,
      sidebarViews,
    )
    return toMobileNavScreenEntries(viewEntries)
  }, [groupedUi.sidebarItems, groupedUi.screens, conversations, locale, sidebarViews])

  return useScreenEntriesAttention(entries)
}

export function useAllScreenEntriesAttention(): ScreenEntriesAttentionIndicator {
  const groupedUi = useGroupedUi()
  const conversations = useConversations()
  const { locale } = useWebLocale()
  const { sidebarViews } = useUiPreferences()

  const entries = useMemo<MobileNavScreenEntry[]>(() => {
    const quickEntries = extractRailQuickEntries(
      groupedUi.sidebarItems,
      groupedUi.screens,
      conversations,
      locale,
      sidebarViews,
    )
    const viewEntries = extractSidebarViews(
      groupedUi.sidebarItems,
      conversations,
      locale,
      groupedUi.screens,
      sidebarViews,
    )
    return toMobileNavScreenEntries([...quickEntries, ...viewEntries])
  }, [groupedUi.sidebarItems, groupedUi.screens, conversations, locale, sidebarViews])

  return useScreenEntriesAttention(entries)
}

/**
 * 移动端折叠汉堡按钮全态势 Hook：
 * 在 `useGlobalAttention()`（会话视野外态势）之上，叠加所有声明了 `workspaceTabs.itemStatus`
 * 或 `sidebar.item` `badge` 的插件侧栏入口视野外状态，并自洽按需加载对应 public doc
 * （不依赖移动端侧栏抽屉展开；Activity Rail 对话空间按钮仍继续消费纯粹的 `useGlobalAttention()`）。
 */
export function useMobileNavAttention(): MobileNavAttentionIndicator {
  const { t } = useWebLocale()
  const { indicator: conversationIndicator } = useGlobalAttention()
  const screenAttention = useAllScreenEntriesAttention()

  return useMemo(
    () => mergeConversationAndScreenAttention(conversationIndicator, screenAttention, t),
    [conversationIndicator, screenAttention, t],
  )
}
