import { useEffect, useMemo } from 'react'
import { useWebLocale } from '../i18n/use-web-locale.js'
import {
  useActiveModal,
  useAuthConnection,
  useConversationBackgroundSlice,
  useConversations,
  useGroupedUi,
  useHelmxSelector,
  useLocationTargets,
  usePluginDocsSubset,
  usePlugins,
  useProfilesSlice,
  useRightStage,
  useStoreActions,
  useWorkspaceTabs,
} from '../lib/store-context.js'
import {
  buildGlobalActivitySummary,
  collectGlobalActivityDocRefs,
  type GlobalActivitySummary,
} from './activity-model.js'
import { collectViewedConversationIds } from './attention-model.js'
import { collectViewedScreenTargets } from './screen-status-model.js'
import { useAttentionTrees } from './use-attention-indicator.js'

/** 全局活动聚合（纯函数 `buildGlobalActivitySummary` 的订阅外壳），供顶栏/底栏状态灯与命令面板 `activity` Scope 共用。 */
export function useGlobalActivity(): GlobalActivitySummary {
  const { authenticated } = useAuthConnection()
  const conversations = useConversations()
  const attentionTrees = useAttentionTrees()
  const { badgeDocs, pendingBadgeDocs, snapshot } = useConversationBackgroundSlice()
  const { profiles } = useProfilesSlice()
  const plugins = usePlugins()
  const groupedUi = useGroupedUi()
  const location = useLocationTargets()
  const reading = useHelmxSelector((s) => s.readingPaneTarget)
  const primaryTarget = reading ?? location.primaryTarget
  const rightTarget = reading ? null : location.rightTarget
  const rightOpen = !reading && location.rightOpen
  const rightStage = useRightStage()
  const activeModal = useActiveModal()
  const workspaceTabs = useWorkspaceTabs()
  const { ensurePluginDoc } = useStoreActions()
  const { locale, t } = useWebLocale()

  const activityDocRefs = useMemo(() => collectGlobalActivityDocRefs(groupedUi.screens, plugins), [groupedUi.screens, plugins])
  const activityDocKeys = useMemo(() => activityDocRefs.map((r) => `${r.pluginId}/${r.doc}`), [activityDocRefs])
  const pluginDocs = usePluginDocsSubset(activityDocKeys)

  useEffect(() => {
    if (!authenticated) return
    for (const ref of activityDocRefs) if (!Object.hasOwn(pluginDocs, `${ref.pluginId}/${ref.doc}`)) void ensurePluginDoc(ref.pluginId, ref.doc)
    for (const ref of badgeDocs) if (pendingBadgeDocs.has(`${ref.pluginId}/${ref.doc}`)) void ensurePluginDoc(ref.pluginId, ref.doc)
  }, [authenticated, activityDocRefs, pluginDocs, badgeDocs, pendingBadgeDocs, ensurePluginDoc])

  const activeRightStage = rightOpen ? rightStage : undefined
  const viewedConversationIds = useMemo(
    () => collectViewedConversationIds({ primaryTarget, rightTarget, rightStage: activeRightStage, activeModal }),
    [primaryTarget, rightTarget, activeRightStage, activeModal],
  )
  const viewedScreenTargets = useMemo(
    () => collectViewedScreenTargets({ primaryTarget, rightTarget, rightStage: activeRightStage }),
    [primaryTarget, rightTarget, activeRightStage],
  )
  const openTabKeys = useMemo(() => new Set(workspaceTabs.strip.tabs.map((tab) => tab.key)), [workspaceTabs.strip.tabs])

  const summary = useMemo(
    () =>
      buildGlobalActivitySummary({
        conversations,
        background: snapshot.byConversation,
        profiles,
        plugins,
        screens: groupedUi.screens,
        pluginDocs,
        viewedConversationIds,
        viewedScreenTargets,
        openTabKeys,
        openTabTargetsByKey: workspaceTabs.targetByKey,
        locale,
        t,
      }, attentionTrees),
    [attentionTrees, conversations, snapshot.byConversation, profiles, plugins, groupedUi.screens, pluginDocs, viewedConversationIds, viewedScreenTargets, openTabKeys, workspaceTabs.targetByKey, locale, t],
  )

  return summary
}
