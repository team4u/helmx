import { useMemo } from 'react'
import { useWebLocale } from '../i18n/use-web-locale.js'
import {
  useConversations,
  useGroupedUi,
  usePlugins,
  useProfilesSlice,
  useWorkspaceTabs,
} from '../lib/store-context.js'
import {
  buildGlobalActivitySummary,
  collectGlobalActivityDocRefs,
  type GlobalActivitySummary,
} from './activity-model.js'
import { collectViewedScreenTargets } from './screen-status-model.js'
import { useAttentionTrees, useActivityDocs, useActivityBackground, useReadingTargets, useViewedConversations } from './use-attention-indicator.js'

/** 全局活动聚合（纯函数 `buildGlobalActivitySummary` 的订阅外壳），供顶栏/底栏状态灯与命令面板 `activity` Scope 共用。 */
export function useGlobalActivity(): GlobalActivitySummary {
  const conversations = useConversations()
  const attentionTrees = useAttentionTrees()
  const { profiles } = useProfilesSlice()
  const plugins = usePlugins()
  const groupedUi = useGroupedUi()
  const workspaceTabs = useWorkspaceTabs()
  const { locale, t } = useWebLocale()
  const targets = useReadingTargets()
  const viewedConversationIds = useViewedConversations(targets)
  const viewedScreenTargets = useMemo(() => collectViewedScreenTargets(targets), [targets])
  const activityDocRefs = useMemo(() => collectGlobalActivityDocRefs(groupedUi.screens, plugins), [groupedUi.screens, plugins])
  const pluginDocs = useActivityDocs(activityDocRefs)
  const { background } = useActivityBackground()
  const openTabKeys = useMemo(() => new Set(workspaceTabs.strip.tabs.map((tab) => tab.key)), [workspaceTabs.strip.tabs])

  return useMemo(
    () =>
      buildGlobalActivitySummary({
        conversations,
        background,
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
    [attentionTrees, conversations, background, profiles, plugins, groupedUi.screens, pluginDocs, viewedConversationIds, viewedScreenTargets, openTabKeys, workspaceTabs.targetByKey, locale, t],
  )
}
