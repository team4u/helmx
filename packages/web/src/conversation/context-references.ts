/** Unified `@` Context References helpers (pure functions, zero React/DOM deps). */
import {
  CORE_CONVERSATION_REF_PROVIDER, CORE_WORKSPACE_REF_PROVIDER, MAX_CONTEXT_REFERENCES_PER_INPUT,
  isPluginSummaryActive, parseNavigationTarget,
  type ContextReference, type ParsedNavigationTarget, type PluginSummary,
} from '@helmx/protocol/browser'
import { parsePluginWorkbenchTab } from '../lib/right-stage-model.js'
import { resolveTargetString, type GroupedUiSpecs } from '../lib/types.js'

export { CORE_WORKSPACE_REF_PROVIDER, MAX_CONTEXT_REFERENCES_PER_INPUT }
export type { ContextReference }
export interface ParsedWorkspaceReferenceTarget { readonly path: string; readonly startLine?: number; readonly endLine?: number }

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/
const WORKSPACE_LINE_SUFFIX_RE = /#L(\d+)(?:-L?(\d+))?$/i

export const contextReferenceKey = (ref: Pick<ContextReference, 'provider' | 'id'>): string => `${ref.provider}\u0000${ref.id}`

function readField(v: unknown, maxLen: number, required: boolean): { ok: true; value?: string } | { ok: false } {
  if (v === undefined) return required ? { ok: false } : { ok: true }
  if (typeof v !== 'string' || CONTROL_CHAR_RE.test(v)) return { ok: false }
  const t = v.trim()
  if (t.length > maxLen) return { ok: false }
  if (t === '') return required ? { ok: false } : { ok: true }
  return { ok: true, value: t }
}

export function normalizeContextReference(raw: unknown): ContextReference | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const provider = readField(r['provider'], 128, true)
  const id = readField(r['id'], 1024, true)
  const label = readField(r['label'], 256, true)
  const hint = readField(r['hint'], 512, false)
  const icon = readField(r['icon'], 64, false)
  const target = readField(r['target'], 512, false)
  if (!provider.ok || !id.ok || !label.ok || !hint.ok || !icon.ok || !target.ok) return null
  return {
    provider: provider.value!, id: id.value!, label: label.value!,
    ...(hint.value !== undefined ? { hint: hint.value } : {}),
    ...(icon.value !== undefined ? { icon: icon.value } : {}),
    ...(target.value !== undefined ? { target: target.value } : {}),
  }
}

export function mergeContextReferences(
  existing: ReadonlyArray<ContextReference>, incoming: ReadonlyArray<ContextReference>, max: number = MAX_CONTEXT_REFERENCES_PER_INPUT,
): { references: ContextReference[]; changed: boolean } {
  const cap = Math.max(0, Math.trunc(max))
  const next: ContextReference[] = [], seen = new Set<string>()
  const add = (list: ReadonlyArray<ContextReference>): boolean => {
    let added = false
    for (const raw of list) {
      if (next.length >= cap) break
      const item = normalizeContextReference(raw)
      if (item === null) continue
      const key = contextReferenceKey(item)
      if (seen.has(key)) continue
      seen.add(key); next.push(item); added = true
    }
    return added
  }
  add(existing)
  return { references: next, changed: add(incoming) }
}

export const removeContextReference = (existing: ReadonlyArray<ContextReference>, target: Pick<ContextReference, 'provider' | 'id'>): ContextReference[] => {
  const targetKey = contextReferenceKey(target)
  return existing.filter((item) => contextReferenceKey(item) !== targetKey)
}

export const contextReferenceTooltip = (ref: Pick<ContextReference, 'id' | 'label' | 'hint'>): string =>
  ref.hint ? `${ref.label} — ${ref.hint}` : ref.id

export function parseWorkspaceReferenceTarget(refId: string): ParsedWorkspaceReferenceTarget | null {
  const trimmed = typeof refId === 'string' ? refId.trim() : ''
  if (trimmed === '' || CONTROL_CHAR_RE.test(trimmed)) return null
  const match = WORKSPACE_LINE_SUFFIX_RE.exec(trimmed)
  if (match === null) return { path: trimmed }
  const path = trimmed.slice(0, match.index).trim()
  if (path === '') return null
  const startLine = Number(match[1])
  if (!Number.isSafeInteger(startLine) || startLine <= 0) return { path }
  if (match[2] === undefined) return { path, startLine }
  const endLine = Number(match[2])
  return Number.isSafeInteger(endLine) && endLine >= startLine ? { path, startLine, endLine } : { path, startLine }
}

type TargetAvailability = 'available' | 'pending' | 'unavailable'
const pluginAvailability = (pluginId: string, plugins?: ReadonlyArray<PluginSummary>): TargetAvailability =>
  plugins === undefined ? 'pending' : plugins.some((p) => p.id === pluginId && isPluginSummaryActive(p)) ? 'available' : 'unavailable'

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
  ref: Pick<ContextReference, 'provider' | 'id' | 'target'>,
  plugins?: ReadonlyArray<PluginSummary>,
  groupedUi?: Pick<GroupedUiSpecs, 'screens' | 'sidebarItems' | 'workbenchPanels'>,
): ResolvedContextReferenceAction {
  if (ref.provider === CORE_WORKSPACE_REF_PROVIDER) {
    const file = parseWorkspaceReferenceTarget(ref.id)
    return file !== null ? { kind: 'workspace', file } : { kind: 'static' }
  }
  let targetStr = ref.target?.trim() || undefined
  if (targetStr === undefined && ref.provider === CORE_CONVERSATION_REF_PROVIDER && /^\d+$/.test(ref.id.trim())) targetStr = `conversation:${ref.id.trim()}`
  else if (targetStr === undefined && ref.provider === 'core:artifact' && ref.id.trim() !== '') targetStr = `artifact:${ref.id.trim()}`
  if (targetStr === undefined) return { kind: 'static' }

  const parsed = parseNavigationTarget(targetStr)
  if (parsed?.kind === 'artifact') return { kind: 'artifact', artifactId: parsed.artifactId }
  if (parsed === null && targetStr.startsWith('artifact:')) {
    const withLine = parseWorkspaceReferenceTarget(targetStr.slice('artifact:'.length))
    const reParsed = withLine !== null ? parseNavigationTarget(`artifact:${withLine.path}`) : null
    if (reParsed?.kind === 'artifact') return { kind: 'artifact', artifactId: reParsed.artifactId }
  }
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
