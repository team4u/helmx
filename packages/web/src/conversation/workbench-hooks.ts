import { useEffect, useMemo } from 'react'
import type { ConversationSummary } from '@helmx/protocol/browser'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useAuthenticated, useConversationArtifacts, useGroupedUi, usePluginDocsSubset, useStoreActions } from '../lib/store-context.js'
import { matchesUiScope, type GroupedUiSpecs } from '../lib/types.js'
import { buildWorkbenchTabs, countDeliverableArtifacts } from './workbench-model.js'

export function useVisibleWorkbenchPanels(panels: GroupedUiSpecs['workbenchPanels'], conversationId: number | undefined) {
  const authenticated = useAuthenticated()
  const { ensurePluginDoc } = useStoreActions()
  const selectors = useMemo(() => panels.flatMap((p) => p.spec.visibleFor ? [{ pluginId: p.pluginId, doc: p.spec.visibleFor.doc }] : []), [panels])
  const keys = useMemo(() => selectors.map(({ pluginId, doc }) => `${pluginId}/${doc}`), [selectors])
  const docs = usePluginDocsSubset(keys)
  useEffect(() => {
    if (authenticated && conversationId !== undefined) for (const { pluginId, doc } of selectors) void ensurePluginDoc(pluginId, doc)
  }, [authenticated, conversationId, selectors, ensurePluginDoc])
  return useMemo(() => panels.filter(({ pluginId, spec }) => {
    if (!spec.visibleFor) return true
    const doc = docs[`${pluginId}/${spec.visibleFor.doc}`]
    if (!doc || typeof doc !== 'object' || conversationId === undefined) return false
    const map = (doc as Record<string, unknown>)[spec.visibleFor.byConversationField]
    return map !== null && typeof map === 'object' && Object.hasOwn(map, conversationId)
  }), [docs, panels, conversationId])
}

export function useWorkbenchTabs(conversationId: number | undefined, conversation: ConversationSummary | undefined) {
  const authenticated = useAuthenticated()
  const groupedUi = useGroupedUi()
  const artifacts = useConversationArtifacts(conversationId)
  const { ensurePluginDoc } = useStoreActions()
  const { locale, t } = useWebLocale()
  const scoped = useVisibleWorkbenchPanels(groupedUi.workbenchPanels, conversationId)
  const panels = useMemo(
    () => (conversation === undefined ? [] : scoped.filter((p) => matchesUiScope(conversation, p.spec.scope))),
    [conversation, scoped],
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
