/** Unified `@` Context References helpers (pure functions, zero React/DOM deps). */
import {
  contextReferenceKey, isContextReference, isAbsoluteTargetPath, workspaceFileAddress, workspaceBinding, CONTEXT_REF_MAX_TOTAL_BYTES,
  selectionSizeIssue,
  CORE_CONVERSATION_REF_PROVIDER, CORE_WORKSPACE_REF_PROVIDER, MAX_CONTEXT_REFERENCES_PER_INPUT,
  isPluginSummaryActive, parseNavigationTarget,
  type ContextReference, type ParsedNavigationTarget, type PluginSummary,
} from '@helmx/protocol/browser'
import { parsePluginWorkbenchTab } from '../lib/right-stage-model.js'
import { resolveTargetString, type GroupedUiSpecs } from '../lib/types.js'

export { CORE_WORKSPACE_REF_PROVIDER, MAX_CONTEXT_REFERENCES_PER_INPUT }
export type { ContextReference }
export interface ParsedWorkspaceReferenceTarget { readonly path: string; readonly binding: string; readonly startLine?: number; readonly endLine?: number; readonly expectedRevision?: string }

export { contextReferenceKey }

export function normalizeContextReference(raw: unknown): ContextReference | null {
  return isContextReference(raw) ? structuredClone(raw) : null
}

export function workspaceReferencesChanged(refs: readonly ContextReference[], environment: { nodeId: string; cwd?: string }): boolean {
  return refs.some(ref => {
    if (ref.provider !== CORE_WORKSPACE_REF_PROVIDER) return false
    const source = workspaceFileAddress(ref)
    if (!source || source.nodeId !== environment.nodeId) return true
    return !!environment.cwd && (!isAbsoluteTargetPath(environment.cwd) || source.binding !== workspaceBinding({ nodeId: environment.nodeId, cwd: environment.cwd }))
  })
}

export function quoteMergeIssue(merge: ReturnType<typeof mergeContextReferences>, locale: string): string | undefined {
  if (merge.invalid) return locale === 'zh-CN' ? '引用无效，请重新选择。' : 'Invalid reference. Reselect the source.'
  for (const ref of merge.references) {
    const issue = selectionSizeIssue(ref, locale)
    if (issue) return issue
  }
  if (merge.overflow) return locale === 'zh-CN' ? '引用过多，请先移除部分引用。' : 'Too many references. Remove some first.'
  const size = merge.references.reduce((bytes, ref) => bytes + (ref.quote ? new TextEncoder().encode(ref.quote.text).length : 0), 0)
  if (size > CONTEXT_REF_MAX_TOTAL_BYTES) return locale === 'zh-CN' ? '选区总计超过 64 KiB，请先移除部分引用。' : 'Selections exceed 64 KiB in total. Remove some first.'
}

export function mergeContextReferences(
  existing: ReadonlyArray<ContextReference>, incoming: ReadonlyArray<ContextReference>, max: number = MAX_CONTEXT_REFERENCES_PER_INPUT,
): { references: ContextReference[]; changed: boolean; overflow?: boolean; invalid?: boolean } {
  const cap = Math.max(0, Math.trunc(max))
  const next: ContextReference[] = [], seen = new Map<string, number>()
  let overflow = false, invalid = false
  const add = (list: ReadonlyArray<ContextReference>): boolean => {
    let added = false
    for (const raw of list) {
      const item = normalizeContextReference(raw)
      if (item === null) { invalid = true; continue }
      const key = contextReferenceKey(item)
      const index = seen.get(key)
      if (index !== undefined) {
        if (list === incoming && !item.quote && item.expectedRevision && item.expectedRevision !== next[index]!.expectedRevision) {
          next[index] = item
          added = true
        }
        continue
      }
      if (next.length >= cap) { overflow = true; break }
      seen.set(key, next.length); next.push(item); added = true
    }
    return added
  }
  add(existing)
  const changed = add(incoming)
  return { references: next, changed, ...(overflow ? { overflow } : {}), ...(invalid ? { invalid } : {}) }
}

export const removeContextReference = (existing: ReadonlyArray<ContextReference>, target: ContextReference): ContextReference[] => {
  const targetKey = contextReferenceKey(target)
  return existing.filter((item) => contextReferenceKey(item) !== targetKey)
}

export const contextReferenceTooltip = (ref: ContextReference): string =>
  ref.hint ? `${ref.label} — ${ref.hint}` : workspaceFileAddress(ref)?.path ?? ref.id

type TargetAvailability = 'available' | 'pending' | 'unavailable'
const pluginAvailability = (pluginId: string, plugins?: ReadonlyArray<PluginSummary>): TargetAvailability =>
  plugins === undefined ? 'pending' : plugins.some((p) => p.id === pluginId && isPluginSummaryActive(p)) ? 'available' : 'unavailable'

/** Only opted-in screens receive the actual source, even if a copied link names an older conversation. */
export function conversationScreenRoute(route: string, conversationId: number | undefined, ui: Pick<GroupedUiSpecs, 'screens'> | undefined): string {
  if (!conversationId || !Number.isSafeInteger(conversationId) || conversationId < 1) return route
  const target = parseNavigationTarget(route)
  if (target?.kind !== 'screen' || !ui?.screens.some(({ pluginId, spec }) =>
    pluginId === target.pluginId && spec.id === target.screenId && spec.includeSourceConversationId)) return route
  const params = { ...target.params, sourceConversationId: String(conversationId) }
  return `screen:${target.pluginId}/${target.screenId}?${Object.entries(params).map(([key, value]) => `${key}=${encodeURIComponent(value)}`).join('&')}`
}

export function resolveScreenTargetMeta(
  target: Extract<ParsedNavigationTarget, { kind: 'screen' }>,
  plugins: ReadonlyArray<PluginSummary> | undefined,
  groupedUi: Pick<GroupedUiSpecs, 'screens' | 'sidebarItems'> | undefined,
): { iconName: string; availability: TargetAvailability } {
  const availability = pluginAvailability(target.pluginId, plugins)
  if (availability !== 'available') return { iconName: 'file-text', availability }
  const matched = groupedUi?.screens.find((e) => e.pluginId === target.pluginId && e.spec.id === target.screenId)
  if (matched === undefined) return { iconName: 'file-text', availability: 'unavailable' }
  const wsTabs = matched.spec.workspaceTabs
  const reqKeys = wsTabs?.requiredKeyParams ?? wsTabs?.keyParams
  const hasDocParams = target.params !== undefined && (reqKeys && reqKeys.length > 0
    ? reqKeys.every((k) => typeof target.params?.[k] === 'string' && target.params[k] !== '')
    : Object.keys(target.params).length > 0)
  const sidebar = groupedUi?.sidebarItems.find((i) => i.pluginId === target.pluginId && i.spec.target === `screen:${target.pluginId}/${target.screenId}`)
  return { iconName: (hasDocParams ? wsTabs?.itemIcon : undefined) ?? matched.spec.icon ?? sidebar?.spec.icon ?? 'file-text', availability: 'available' }
}

export type ResolvedContextReferenceAction =
  | { kind: 'workspace'; file: ParsedWorkspaceReferenceTarget }
  | { kind: 'artifact'; artifactId: string }
  | { kind: 'target' | 'workbench'; target: string; availability: TargetAvailability }
  | { kind: 'static' }

export function resolveContextReferenceAction(
  ref: Pick<ContextReference, 'provider' | 'kind' | 'id' | 'target' | 'range' | 'expectedRevision'>,
  plugins?: ReadonlyArray<PluginSummary>,
  groupedUi?: Pick<GroupedUiSpecs, 'screens' | 'sidebarItems' | 'workbenchPanels'>,
): ResolvedContextReferenceAction {
  if (ref.provider === CORE_WORKSPACE_REF_PROVIDER) {
    const address = workspaceFileAddress(ref)
    if (!address) return { kind: 'static' }
    return { kind: 'workspace', file: { path: address.path, binding: address.binding, ...ref.range,
      ...(ref.expectedRevision && { expectedRevision: ref.expectedRevision }) } }
  }
  let targetStr = ref.target?.trim() || undefined
  if (targetStr === undefined && ref.provider === CORE_CONVERSATION_REF_PROVIDER && /^\d+$/.test(ref.id.trim())) targetStr = `conversation:${ref.id.trim()}`
  else if (targetStr === undefined && ref.provider === 'core:artifact' && ref.id.trim() !== '') targetStr = `artifact:${ref.id.trim()}`
  if (targetStr === undefined) return { kind: 'static' }

  const parsed = parseNavigationTarget(targetStr)
  if (parsed?.kind === 'artifact') return { kind: 'artifact', artifactId: parsed.artifactId }
  if (parsed?.kind === 'screen') return { kind: 'target', target: targetStr, availability: resolveScreenTargetMeta(parsed, plugins, groupedUi).availability }
  if (targetStr.startsWith('screen:')) return { kind: 'static' }
  if (targetStr.startsWith('plugin:')) {
    const panel = parsePluginWorkbenchTab(targetStr)
    const avail: TargetAvailability = panel === null || /\s/.test(targetStr) ? 'unavailable'
      : pluginAvailability(panel.pluginId, plugins) !== 'available' ? pluginAvailability(panel.pluginId, plugins)
      : groupedUi?.workbenchPanels.some((e) => e.pluginId === panel.pluginId && e.spec.id === panel.panelId) ? 'available' : 'unavailable'
    return { kind: 'workbench', target: targetStr, availability: avail }
  }
  if (targetStr.startsWith('plugins:')) {
    const resolved = resolveTargetString(targetStr, [])
    if (resolved?.kind !== 'plugins') return { kind: 'static' }
    if (resolved.pluginId !== undefined) return { kind: 'target', target: targetStr, availability: pluginAvailability(resolved.pluginId, plugins) }
  }
  return { kind: 'target', target: targetStr, availability: 'available' }
}
