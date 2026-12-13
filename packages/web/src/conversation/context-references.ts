/**
 * Unified `@` Context References helpers shared across Composer drafting,
 * StandbyComposer drafting, completion validation, and Timeline capsule rendering
 * (pure functions, zero React/DOM deps).
 */
import {
  CORE_CONVERSATION_REF_PROVIDER,
  CORE_WORKSPACE_REF_PROVIDER,
  MAX_CONTEXT_REFERENCES_PER_INPUT,
  parseNavigationTarget,
  type ContextReference,
  type ParsedNavigationTarget,
  isPluginSummaryActive,
  type PluginSummary,
} from '@helmx/protocol/browser'
import { parsePluginWorkbenchTab } from '../lib/right-stage-model.js'
import { resolveTargetString, type GroupedUiSpecs } from '../lib/types.js'

export { CORE_WORKSPACE_REF_PROVIDER, MAX_CONTEXT_REFERENCES_PER_INPUT }
export type { ContextReference }

export interface ParsedWorkspaceReferenceTarget {
  readonly path: string
  readonly startLine?: number
  readonly endLine?: number
}

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/
const WORKSPACE_LINE_SUFFIX_RE = /#L(\d+)(?:-L?(\d+))?$/i

const MAX_PROVIDER_CHARS = 128
const MAX_ID_CHARS = 1024
const MAX_LABEL_CHARS = 256
const MAX_HINT_CHARS = 512
const MAX_ICON_CHARS = 64
const MAX_TARGET_CHARS = 512

/** Canonical deduplication key for a context reference (`${provider}\u0000${id}`). */
export function contextReferenceKey(ref: Pick<ContextReference, 'provider' | 'id'>): string {
  return `${ref.provider}\u0000${ref.id}`
}

function readRequiredField(value: unknown, maxLength: number): string | null {
  if (typeof value !== 'string') return null
  if (CONTROL_CHAR_RE.test(value)) return null
  const trimmed = value.trim()
  if (trimmed === '' || trimmed.length > maxLength) return null
  return trimmed
}

function readOptionalField(value: unknown, maxLength: number): { ok: true; value?: string } | { ok: false } {
  if (value === undefined) return { ok: true }
  if (typeof value !== 'string') return { ok: false }
  if (CONTROL_CHAR_RE.test(value)) return { ok: false }
  const trimmed = value.trim()
  if (trimmed.length > maxLength) return { ok: false }
  return trimmed === '' ? { ok: true } : { ok: true, value: trimmed }
}

/**
 * Validate and normalize an untrusted `ContextReference` object at UI/API boundaries.
 * Rejects control characters, empty required fields, wrong field types, and length overflows.
 */
export function normalizeContextReference(raw: unknown): ContextReference | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>

  const provider = readRequiredField(r['provider'], MAX_PROVIDER_CHARS)
  if (provider === null) return null
  const id = readRequiredField(r['id'], MAX_ID_CHARS)
  if (id === null) return null
  const label = readRequiredField(r['label'], MAX_LABEL_CHARS)
  if (label === null) return null

  const hint = readOptionalField(r['hint'], MAX_HINT_CHARS)
  if (!hint.ok) return null
  const icon = readOptionalField(r['icon'], MAX_ICON_CHARS)
  if (!icon.ok) return null
  const target = readOptionalField(r['target'], MAX_TARGET_CHARS)
  if (!target.ok) return null

  return {
    provider,
    id,
    label,
    ...(hint.value !== undefined ? { hint: hint.value } : {}),
    ...(icon.value !== undefined ? { icon: icon.value } : {}),
    ...(target.value !== undefined ? { target: target.value } : {}),
  }
}

/**
 * Merge incoming context references onto an existing list:
 * - validates each item via `normalizeContextReference`;
 * - deduplicates by `${provider}\u0000${id}` preserving first-seen order;
 * - enforces `max` cap (`MAX_CONTEXT_REFERENCES_PER_INPUT` by default).
 */
export function mergeContextReferences(
  existing: ReadonlyArray<ContextReference>,
  incoming: ReadonlyArray<ContextReference>,
  max: number = MAX_CONTEXT_REFERENCES_PER_INPUT,
): { references: ContextReference[]; changed: boolean } {
  const cap = Math.max(0, Math.trunc(max))
  const next: ContextReference[] = []
  const seen = new Set<string>()

  for (const raw of existing) {
    if (next.length >= cap) break
    const item = normalizeContextReference(raw)
    if (item === null) continue
    const key = contextReferenceKey(item)
    if (seen.has(key)) continue
    seen.add(key)
    next.push(item)
  }

  let changed = false
  for (const raw of incoming) {
    if (next.length >= cap) break
    const item = normalizeContextReference(raw)
    if (item === null) continue
    const key = contextReferenceKey(item)
    if (seen.has(key)) continue
    seen.add(key)
    next.push(item)
    changed = true
  }

  return { references: next, changed }
}

/** Remove one reference matching `${provider}\u0000${id}` from a list. */
export function removeContextReference(
  existing: ReadonlyArray<ContextReference>,
  target: Pick<ContextReference, 'provider' | 'id'>,
): ContextReference[] {
  const targetKey = contextReferenceKey(target)
  return existing.filter((item) => contextReferenceKey(item) !== targetKey)
}

/** Build the hover tooltip for a rendered context reference capsule. */
export function contextReferenceTooltip(ref: Pick<ContextReference, 'id' | 'label' | 'hint'>): string {
  return ref.hint !== undefined && ref.hint !== '' ? `${ref.label} — ${ref.hint}` : ref.id
}

/**
 * Parse a `core:workspace` reference `id` with an optional trailing `#L<start>(-L?<end>)?` suffix
 * into `{ path, startLine?, endLine? }` for `openFilePreview`.
 */
export function parseWorkspaceReferenceTarget(refId: string): ParsedWorkspaceReferenceTarget | null {
  const trimmed = typeof refId === 'string' ? refId.trim() : ''
  if (trimmed === '' || CONTROL_CHAR_RE.test(trimmed)) return null

  const match = WORKSPACE_LINE_SUFFIX_RE.exec(trimmed)
  if (match === null) {
    return { path: trimmed }
  }

  const path = trimmed.slice(0, match.index).trim()
  if (path === '') return null

  const startLine = Number(match[1])
  if (!Number.isSafeInteger(startLine) || startLine <= 0) {
    return { path }
  }
  if (match[2] === undefined) {
    return { path, startLine }
  }
  const endLine = Number(match[2])
  if (!Number.isSafeInteger(endLine) || endLine < startLine) {
    return { path, startLine }
  }
  return { path, startLine, endLine }
}

type TargetAvailability = 'available' | 'pending' | 'unavailable'

function pluginAvailability(
  pluginId: string,
  plugins: ReadonlyArray<PluginSummary> | undefined,
): TargetAvailability {
  if (plugins === undefined) return 'pending'
  const plugin = plugins.find((entry) => entry.id === pluginId)
  return plugin !== undefined && isPluginSummaryActive(plugin) ? 'available' : 'unavailable'
}

/** Resolve an exact screen target against the loaded plugin and UI contribution catalogs. */
export function resolveScreenTargetMeta(
  target: Extract<ParsedNavigationTarget, { kind: 'screen' }>,
  plugins: ReadonlyArray<PluginSummary> | undefined,
  groupedUi: Pick<GroupedUiSpecs, 'screens' | 'sidebarItems'> | undefined,
): { iconName: string; availability: TargetAvailability } {
  const availability = pluginAvailability(target.pluginId, plugins)
  if (availability !== 'available') return { iconName: 'file-text', availability }
  const matchedScreen = groupedUi?.screens.find(
    (entry) => entry.pluginId === target.pluginId && entry.spec.id === target.screenId,
  )
  if (matchedScreen === undefined) {
    return { iconName: 'file-text', availability: 'unavailable' }
  }
  const wsTabs = matchedScreen.spec.workspaceTabs
  const requiredKeys = wsTabs?.requiredKeyParams ?? wsTabs?.keyParams
  const hasDocParams =
    target.params !== undefined &&
    (requiredKeys !== undefined && requiredKeys.length > 0
      ? requiredKeys.every((key) => typeof target.params?.[key] === 'string' && target.params[key] !== '')
      : Object.keys(target.params).length > 0)
  const baseScreenTarget = `screen:${target.pluginId}/${target.screenId}`
  const matchingSidebar = groupedUi?.sidebarItems.find(
    (item) => item.pluginId === target.pluginId && item.spec.target === baseScreenTarget,
  )
  const iconName =
    (hasDocParams ? wsTabs?.itemIcon : undefined) ??
    matchedScreen.spec.icon ??
    matchingSidebar?.spec.icon ??
    'file-text'
  return { iconName, availability: 'available' }
}

function panelAvailability(
  target: string,
  plugins: ReadonlyArray<PluginSummary> | undefined,
  groupedUi: Pick<GroupedUiSpecs, 'workbenchPanels'> | undefined,
): TargetAvailability {
  const panel = parsePluginWorkbenchTab(target)
  if (panel === null || /\s/.test(target)) return 'unavailable'
  const availability = pluginAvailability(panel.pluginId, plugins)
  if (availability !== 'available') return availability
  return groupedUi?.workbenchPanels.some(
    (entry) => entry.pluginId === panel.pluginId && entry.spec.id === panel.panelId,
  ) === true ? 'available' : 'unavailable'
}

export type ResolvedContextReferenceAction =
  | { kind: 'workspace'; file: ParsedWorkspaceReferenceTarget }
  | { kind: 'artifact'; artifactId: string }
  | { kind: 'target' | 'workbench'; target: string; availability: TargetAvailability }
  | { kind: 'static' }

/** Resolve a rendered `ContextReference` chip into a concrete click/navigation action. */
export function resolveContextReferenceAction(
  ref: Pick<ContextReference, 'provider' | 'id' | 'target'>,
  plugins?: ReadonlyArray<PluginSummary>,
  groupedUi?: Pick<GroupedUiSpecs, 'screens' | 'sidebarItems' | 'workbenchPanels'>,
): ResolvedContextReferenceAction {
  if (ref.provider === CORE_WORKSPACE_REF_PROVIDER) {
    const file = parseWorkspaceReferenceTarget(ref.id)
    return file !== null ? { kind: 'workspace', file } : { kind: 'static' }
  }

  let targetStr = ref.target !== undefined && ref.target.trim() !== '' ? ref.target.trim() : undefined
  if (targetStr === undefined && ref.provider === CORE_CONVERSATION_REF_PROVIDER && /^\d+$/.test(ref.id.trim())) {
    targetStr = `conversation:${ref.id.trim()}`
  } else if (targetStr === undefined && ref.provider === 'core:artifact' && ref.id.trim() !== '') {
    targetStr = `artifact:${ref.id.trim()}`
  }
  if (targetStr === undefined) return { kind: 'static' }

  const parsed = parseNavigationTarget(targetStr)
  if (parsed?.kind === 'artifact') {
    return { kind: 'artifact', artifactId: parsed.artifactId }
  }
  if (parsed === null && targetStr.startsWith('artifact:')) {
    const parsedWithLine = parseWorkspaceReferenceTarget(targetStr.slice('artifact:'.length))
    if (parsedWithLine !== null) {
      const reParsed = parseNavigationTarget(`artifact:${parsedWithLine.path}`)
      if (reParsed?.kind === 'artifact') {
        return { kind: 'artifact', artifactId: reParsed.artifactId }
      }
    }
  }
  if (parsed?.kind === 'screen') {
    return { kind: 'target', target: targetStr, availability: resolveScreenTargetMeta(parsed, plugins, groupedUi).availability }
  }
  if (targetStr.startsWith('screen:')) return { kind: 'static' }
  if (targetStr.startsWith('plugin:')) {
    return { kind: 'workbench', target: targetStr, availability: panelAvailability(targetStr, plugins, groupedUi) }
  }
  if (targetStr.startsWith('plugins:')) {
    const resolved = resolveTargetString(targetStr, [])
    if (resolved?.kind !== 'plugins') return { kind: 'static' }
    if (resolved.pluginId !== undefined) {
      return { kind: 'target', target: targetStr, availability: pluginAvailability(resolved.pluginId, plugins) }
    }
  }
  return { kind: 'target', target: targetStr, availability: 'available' }
}
