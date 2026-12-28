import { useEffect, useMemo, useSyncExternalStore } from 'react'
import { resolveLocalizedText, type ConversationSummary } from '@helmx/protocol/browser'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useAuthenticated, useConversationArtifacts, useGroupedUi, useHelmxExternalStore, useHelmxSelector, useLoadError, usePluginDocsSubset, useStoreActions } from '../lib/store-context.js'
import { matchesUiScope, type GroupedUiSpecs } from '../lib/types.js'
import { buildWorkbenchTabs, countDeliverableArtifacts, workbenchVisibility } from './workbench-model.js'

function usePanelSessionDocs(panels: GroupedUiSpecs['workbenchPanels'], conversationId: number | undefined) {
  const store = useHelmxExternalStore()
  const { subscribeSessionDoc, getSessionDocState } = useStoreActions()
  const keys = JSON.stringify(conversationId === undefined ? [] : panels.flatMap(({ spec, pluginId }) =>
    spec.visibleFor && 'sessionDoc' in spec.visibleFor ? [{ pluginId, docName: spec.visibleFor.sessionDoc, conversationId }] : []))
  const entries = useMemo(() => JSON.parse(keys) as Parameters<typeof subscribeSessionDoc>[0][], [keys])
  const subscribe = useMemo(() => (notify: () => void) => {
    const release = store ? entries.map(key => subscribeSessionDoc(key, notify)) : []
    return () => release.forEach(off => off())
  }, [store, entries, subscribeSessionDoc])
  const read = () => JSON.stringify(entries.map(key => getSessionDocState(key)))
  return useSyncExternalStore(subscribe, read, read)
}

// Only a requested tab can wait for membership. Menus must never offer an unverified panel.
export function usePendingWorkbenchPanel(tab: string, conversation: ConversationSummary | undefined) {
  const { workbenchPanels } = useGroupedUi()
  const { locale } = useWebLocale()
  const { retryPluginDoc, getSessionDocState, retrySessionDoc } = useStoreActions()
  const panel = workbenchPanels.find(({ pluginId, spec }) => spec.visibleFor && `plugin:${pluginId}/${spec.id}` === tab && matchesUiScope(conversation, spec.scope))
  const selector = panel?.spec.visibleFor
  const key = panel && selector && 'doc' in selector ? `${panel.pluginId}/${selector.doc}` : undefined
  const error = useLoadError(key && `doc:${key}`)
  const doc = useHelmxSelector(({ live }) => key ? live.pluginDocs[key] : undefined)
  usePanelSessionDocs(panel ? [panel] : [], conversation?.id)
  if (!panel || !selector || !conversation) return
  const label = resolveLocalizedText(panel.spec.label, locale)
  if ('sessionDoc' in selector) {
    const target = { pluginId: panel.pluginId, docName: selector.sessionDoc, conversationId: conversation.id }
    if (workbenchVisibility(panel, conversation.id, {}, getSessionDocState) !== undefined) return
    const state = getSessionDocState(target)
    return { label, retry: state.error || (state.connected && state.hasValue) ? () => { retrySessionDoc(target) } : undefined }
  }
  if (workbenchVisibility(panel, conversation.id, { [key!]: doc }) !== undefined) return
  return { label, retry: doc !== undefined || error !== undefined ? () => { void retryPluginDoc(panel.pluginId, selector.doc) } : undefined }
}

export function useVisibleWorkbenchPanels(panels: GroupedUiSpecs['workbenchPanels'], conversationId: number | undefined) {
  const authenticated = useAuthenticated()
  const { ensurePluginDoc, getSessionDocState } = useStoreActions()
  const selectors = useMemo(() => panels.flatMap(({ spec, pluginId }) => spec.visibleFor && 'doc' in spec.visibleFor ? [{ pluginId, doc: spec.visibleFor.doc }] : []), [panels])
  const keys = useMemo(() => selectors.map(({ pluginId, doc }) => `${pluginId}/${doc}`), [selectors])
  const docs = usePluginDocsSubset(keys)
  useEffect(() => {
    if (!authenticated || conversationId === undefined) return
    for (const { pluginId, doc } of selectors) if (!Object.hasOwn(docs, `${pluginId}/${doc}`)) void ensurePluginDoc(pluginId, doc)
  }, [authenticated, conversationId, selectors, docs, ensurePluginDoc])
  const membership = usePanelSessionDocs(panels, conversationId)
  return useMemo(() => panels.filter(panel => workbenchVisibility(panel, conversationId, docs, getSessionDocState)),
    [docs, panels, conversationId, getSessionDocState, membership])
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
