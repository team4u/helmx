/**
 * Narrow store hook powering Global Activity Overview across desktop
 * `<WorkspaceActivityButton>`, mobile `<MobileWorkspaceTabControls>` /
 * `<MobileBottomNav>`, and `<OmniboxModal>` (`use-omnibox-catalog.ts`).
 *
 * Subscribes strictly to narrow store slices (`usePluginDocsSubset`,
 * `useConversationBackgroundSlice`) so high-frequency `conversation.live`
 * updates or unrelated plugin docs cause zero re-renders. On-demand idempotent
 * `ensurePluginDoc` hydrates unopened plugin activity docs and pending
 * workbench badge docs while authenticated.
 */
import { useCallback, useEffect, useMemo } from 'react'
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
  useWorkspaceTabs,
} from '../lib/store-context.js'
import {
  buildGlobalActivitySummary,
  collectGlobalActivityDocRefs,
  resolveActivityItemNavigationAction,
  type GlobalActivityItem,
  type GlobalActivitySummary,
} from './activity-model.js'
import { collectViewedConversationIds } from './attention-model.js'
import { collectViewedScreenTargets } from './screen-status-model.js'

export interface UseGlobalActivityResult {
  readonly summary: GlobalActivitySummary
  readonly openActivityItem: (item: GlobalActivityItem, options?: { split?: boolean }) => void
}

export function useGlobalActivity(): UseGlobalActivityResult {
  const { authenticated } = useAuthConnection()
  const conversations = useConversations()
  const { badgeDocs, pendingBadgeDocs, snapshot: backgroundSnapshot } = useConversationBackgroundSlice()
  const { profiles } = useProfilesSlice()
  const plugins = usePlugins()
  const groupedUi = useGroupedUi()
  const { primaryTarget, rightTarget, rightOpen } = useLocationTargets()
  const rightStage = useRightStage()
  const activeModal = useActiveModal()
  const workspaceTabs = useWorkspaceTabs()
  const { ensurePluginDoc, activateWorkspaceTab, openTarget } = useStoreActions()
  const { locale, t } = useWebLocale()

  const activityDocRefs = useMemo(
    () => collectGlobalActivityDocRefs(groupedUi.screens, plugins),
    [groupedUi.screens, plugins],
  )
  const activityDocKeys = useMemo(
    () => activityDocRefs.map((ref) => `${ref.pluginId}/${ref.doc}`),
    [activityDocRefs],
  )
  const pluginDocs = usePluginDocsSubset(activityDocKeys)

  useEffect(() => {
    if (!authenticated) return
    for (const ref of activityDocRefs) {
      if (!Object.hasOwn(pluginDocs, `${ref.pluginId}/${ref.doc}`)) {
        void ensurePluginDoc(ref.pluginId, ref.doc)
      }
    }
    for (const ref of badgeDocs) {
      if (pendingBadgeDocs.has(`${ref.pluginId}/${ref.doc}`)) {
        void ensurePluginDoc(ref.pluginId, ref.doc)
      }
    }
  }, [
    authenticated,
    activityDocRefs,
    pluginDocs,
    badgeDocs,
    pendingBadgeDocs,
    ensurePluginDoc,
  ])

  const viewedConversationIds = useMemo(
    () =>
      collectViewedConversationIds({
        primaryTarget,
        rightTarget,
        rightStage: rightOpen ? rightStage : undefined,
        activeModal,
      }),
    [primaryTarget, rightTarget, rightOpen, rightStage, activeModal],
  )

  const viewedScreenTargets = useMemo(
    () =>
      collectViewedScreenTargets({
        primaryTarget,
        rightTarget,
        rightStage: rightOpen ? rightStage : undefined,
      }),
    [primaryTarget, rightTarget, rightOpen, rightStage],
  )

  const openTabKeys = useMemo(
    () => new Set(workspaceTabs.strip.tabs.map((tab) => tab.key)),
    [workspaceTabs.strip.tabs],
  )

  const summary = useMemo(
    () =>
      buildGlobalActivitySummary({
        conversations,
        background: backgroundSnapshot.byConversation,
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
      }),
    [
      conversations,
      backgroundSnapshot.byConversation,
      profiles,
      plugins,
      groupedUi.screens,
      pluginDocs,
      viewedConversationIds,
      viewedScreenTargets,
      openTabKeys,
      workspaceTabs.targetByKey,
      locale,
      t,
    ],
  )

  const openActivityItem = useCallback(
    (item: GlobalActivityItem, options?: { split?: boolean }) => {
      const action = resolveActivityItemNavigationAction(item, workspaceTabs, options)
      if (action.kind === 'open-split') {
        openTarget(action.target, { split: true, history: 'push' })
      } else if (action.kind === 'activate-tab') {
        activateWorkspaceTab(action.tabKey)
      } else {
        openTarget(action.target, { history: 'push' })
      }
    },
    [workspaceTabs, activateWorkspaceTab, openTarget],
  )

  return { summary, openActivityItem }
}
