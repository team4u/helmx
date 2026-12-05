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
import {
  useActiveModal,
  useAuthConnection,
  useConversationBackgroundSlice,
  useConversations,
  useLocationTargets,
  usePlugins,
  useProfilesSlice,
  useRightStage,
  useStoreActions,
} from '../lib/store-context.js'
import type { ConversationBackgroundIndex } from './conversation-status-model.js'
import {
  buildAttentionModel,
  collectViewedConversationIds,
  type GlobalAttentionIndicator,
} from './attention-model.js'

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
