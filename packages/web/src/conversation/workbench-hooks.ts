import { useEffect, useMemo } from 'react'
import type { ConversationSummary } from '@helmx/protocol/browser'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useAuthenticated, useConversationArtifacts, useGroupedUi, usePluginDocsSubset, useStoreActions } from '../lib/store-context.js'
import { matchesUiScope } from '../lib/types.js'
import { buildWorkbenchTabs, countDeliverableArtifacts } from './workbench-model.js'

export function useWorkbenchTabs(conversationId: number | undefined, conversation: ConversationSummary | undefined) {
  const authenticated = useAuthenticated()
  const groupedUi = useGroupedUi()
  const artifacts = useConversationArtifacts(conversationId)
  const { ensurePluginDoc } = useStoreActions()
  const { locale, t } = useWebLocale()
  const panels = useMemo(
    () => (conversation === undefined ? [] : groupedUi.workbenchPanels.filter((p) => matchesUiScope(conversation, p.spec.scope))),
    [conversation, groupedUi.workbenchPanels],
  )
  const badgeDocKeys = useMemo(
    () => panels.flatMap((p) => (p.spec.badge !== undefined ? [`${p.pluginId}/${p.spec.badge.doc}`] : [])),
    [panels],
  )
  const pluginDocs = usePluginDocsSubset(badgeDocKeys)
  useEffect(() => {
    if (!authenticated) return
    for (const p of panels) if (p.spec.badge !== undefined) void ensurePluginDoc(p.pluginId, p.spec.badge.doc)
  }, [panels, authenticated, ensurePluginDoc])
  const artifactCount = conversationId === undefined ? 0 : countDeliverableArtifacts(artifacts)
  return useMemo(
    () => buildWorkbenchTabs({ groupedUi: { workbenchPanels: panels }, pluginDocs, artifactCount, conversationId, locale, t }),
    [panels, pluginDocs, artifactCount, conversationId, locale, t],
  )
}
