import { useEffect, useMemo } from 'react'
import { isPlainObject, resolveLocalizedText, type ConversationSummary } from '@helmx/protocol/browser'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useAuthenticated, useConversationArtifacts, useGroupedUi, useHelmxSelector, useLoadError, usePluginDocsSubset, useStoreActions } from '../lib/store-context.js'
import { matchesUiScope, type GroupedUiSpecs } from '../lib/types.js'
import { buildWorkbenchTabs, countDeliverableArtifacts } from './workbench-model.js'

function conversationMap(doc: unknown, field: string) {
  const map = isPlainObject(doc) ? doc[field] : undefined
  return isPlainObject(map) ? map : undefined
}

// Only a requested tab can wait for membership. Menus must never offer an unverified panel.
export function usePendingWorkbenchPanel(tab: string, conversation: ConversationSummary | undefined) {
  const { workbenchPanels } = useGroupedUi()
  const { locale } = useWebLocale()
  const { retryPluginDoc } = useStoreActions()
  const panel = workbenchPanels.find(({ pluginId, spec }) => spec.visibleFor && `plugin:${pluginId}/${spec.id}` === tab && matchesUiScope(conversation, spec.scope))
  const selector = panel?.spec.visibleFor
  const key = panel && selector && `${panel.pluginId}/${selector.doc}`
  const error = useLoadError(key && `doc:${key}`)
  const status = useHelmxSelector(({ live }) => {
    if (!selector || !key) return
    if (!Object.hasOwn(live.pluginDocs, key)) return 'loading'
    if (!conversationMap(live.pluginDocs[key], selector.byConversationField)) return 'invalid'
  })
  if (!status || !panel || !selector) return
  return {
    label: resolveLocalizedText(panel.spec.label, locale),
    retry: status === 'invalid' || error !== undefined ? () => { void retryPluginDoc(panel.pluginId, selector.doc) } : undefined,
  }
}

export function useVisibleWorkbenchPanels(panels: GroupedUiSpecs['workbenchPanels'], conversationId: number | undefined) {
  const authenticated = useAuthenticated()
  const { ensurePluginDoc } = useStoreActions()
  const selectors = useMemo(() => panels.flatMap((p) => p.spec.visibleFor ? [{ pluginId: p.pluginId, doc: p.spec.visibleFor.doc }] : []), [panels])
  const keys = useMemo(() => selectors.map(({ pluginId, doc }) => `${pluginId}/${doc}`), [selectors])
  const docs = usePluginDocsSubset(keys)
  useEffect(() => {
    if (!authenticated || conversationId === undefined) return
    for (const { pluginId, doc } of selectors) if (!Object.hasOwn(docs, `${pluginId}/${doc}`)) void ensurePluginDoc(pluginId, doc)
  }, [authenticated, conversationId, selectors, docs, ensurePluginDoc])
  return useMemo(() => panels.filter(({ pluginId, spec }) => {
    if (!spec.visibleFor) return true
    const map = conversationMap(docs[`${pluginId}/${spec.visibleFor.doc}`], spec.visibleFor.byConversationField)
    return conversationId !== undefined && map !== undefined && Object.hasOwn(map, conversationId)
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
