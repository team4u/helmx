import { useMemo } from 'react'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { conversationIndex } from '../lib/conversation-index.js'
import { useRetainedConversationSummaries } from '../lib/store/use-retained-conversation-summaries.js'
import {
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
import { collectEnabledPluginIds } from './conversation-status-model.js'
import { collectViewedScreenTargets, resolveScreenActivityItems } from './screen-status-model.js'
import { useActivityTrees, useActivityDocs, useActivityBackground, useReadingTargets, useViewedConversations } from './use-attention-indicator.js'

/** 全局活动聚合（纯函数 `buildGlobalActivitySummary` 的订阅外壳），供顶栏/底栏状态灯与命令面板 `activity` Scope 共用。 */
export function useGlobalActivity(): GlobalActivitySummary {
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
  const { trees: attentionTrees, conversations } = useActivityTrees(background)
  const screenItems = useMemo(() => {
    const enabled = collectEnabledPluginIds(plugins)
    const screens = groupedUi.screens.filter(screen => enabled.has(screen.pluginId))
    return resolveScreenActivityItems({ screens, pluginDocs, locale })
  }, [groupedUi.screens, plugins, pluginDocs, locale])
  const linkedConversationIds = useMemo(() => {
    const byId = conversationIndex(conversations)
    return new Set(screenItems.flatMap(({ conversationId }) => conversationId !== undefined && !byId.has(conversationId) ? [conversationId] : []))
  }, [screenItems, conversations])
  const { missing } = useRetainedConversationSummaries(linkedConversationIds)
  // An omitted summary may still own this activity. Show the plugin row when the lookup confirms it is standalone.
  const screenActivityItems = useMemo(() => screenItems.filter(({ conversationId }) => conversationId === undefined || missing.has(conversationId)),
    [screenItems, missing])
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
        screenActivityItems,
        viewedConversationIds,
        viewedScreenTargets,
        openTabKeys,
        openTabTargetsByKey: workspaceTabs.targetByKey,
        locale,
        t,
      }, attentionTrees),
    [attentionTrees, conversations, background, profiles, plugins, groupedUi.screens, pluginDocs, screenActivityItems, viewedConversationIds, viewedScreenTargets, openTabKeys, workspaceTabs.targetByKey, locale, t],
  )
}
