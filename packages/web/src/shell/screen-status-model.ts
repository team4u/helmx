import {
  WORKSPACE_TAB_STATUS_TONES,
  parseLocalizedText,
  resolveLocalizedText,
  type HelmxLocale,
  type LocalizedText,
  type ScreenActivityMarkReadSpec,
  type WorkspaceTabStatusTone,
  type ScreenSpec,
  type ScreenWorkspaceTabsSpec,
  type SidebarBadgeTone,
  type SidebarItemBadgeSpec,
} from '@helmx/protocol/browser'
import { STATUS_LIGHT_PRIORITY, type StatusLightTone } from '@helmx/ui'
import { activeRightStageFrame, type RightStageState } from '../lib/right-stage-model.js'
import { isPrototypeParamKey, type QualifiedUiSpec, type ResolvedTarget } from '../lib/types.js'

export interface ResolvedScreenActivitySource {
  readonly kind: 'activity' | 'itemStatus'
  readonly doc: string
  readonly itemsField: string
  readonly itemParam?: string
  readonly defaultParams?: Readonly<Record<string, string>>
  readonly quietNotify: boolean
  readonly markRead?: ScreenActivityMarkReadSpec
}

export interface ScreenActivityDocRef {
  readonly pluginId: string
  readonly doc: string
}

export interface ResolvedScreenActivityItem {
  readonly pluginId: string
  readonly screenId: string
  readonly screenLabel: string
  readonly docKey: string
  readonly source: ResolvedScreenActivitySource
  readonly itemId: string
  readonly title: string
  readonly subtitle?: string
  readonly icon?: string
  readonly statusTone: Exclude<StatusLightTone, 'aborted' | 'pending' | 'idle'>
  readonly statusLabel?: string
  readonly conversationId?: number
  readonly target: Extract<ResolvedTarget, { kind: 'screen' }>
}

export interface ResolvedSidebarBadge {
  count: number
  tone: SidebarBadgeTone
  dot: boolean
  summary: string
  statusTone?: StatusLightTone
}

export interface ResolvedScreenDocStatus {
  hasDoc: boolean
  statusTone?: StatusLightTone
  statusLabel?: string
  itemTitle?: string
  activeCount?: number
}

export const SIDEBAR_BADGE_STATUS_TONE: Readonly<Record<SidebarBadgeTone, StatusLightTone>> = {
  error: 'failed',
  warn: 'blocked',
  accent: 'working',
  ok: 'done',
  neutral: 'idle',
}

const STATUS_TONE_TO_SIDEBAR_BADGE_TONE: Readonly<Record<StatusLightTone, SidebarBadgeTone>> = {
  failed: 'error',
  blocked: 'warn',
  done: 'ok',
  working: 'accent',
  background: 'accent',
  aborted: 'neutral',
  pending: 'neutral',
  idle: 'neutral',
}

const SIDEBAR_BADGE_TONES: ReadonlySet<string> = new Set(['error', 'warn', 'accent', 'ok', 'neutral'])
const VALID_TONES: ReadonlySet<string> = new Set<string>(WORKSPACE_TAB_STATUS_TONES)

const isPlainObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)
const readField = (doc: unknown, field: string): unknown => (isPlainObject(doc) ? doc[field] : undefined)
export function screenItems(doc: unknown, field?: string): readonly unknown[] | undefined {
  const items = readField(doc, field ?? 'items')
  return Array.isArray(items) ? items : undefined
}

export const screenStatusTone = (tone: unknown): WorkspaceTabStatusTone | null =>
  typeof tone === 'string' && VALID_TONES.has(tone) ? tone as WorkspaceTabStatusTone : null

export const screenItemId = (rec: Record<string, unknown>, trim = false): string => {
  const raw = rec['id']
  return typeof raw === 'string' ? (trim ? raw.trim() : raw) : typeof raw === 'number' ? String(raw) : ''
}
const resolveOptLocalized = (raw: unknown, locale: HelmxLocale): string | undefined => {
  if (typeof raw === 'string') return raw.trim() || undefined
  if (parseLocalizedText(raw) !== undefined) return resolveLocalizedText(raw as LocalizedText, locale).trim() || undefined
  return undefined
}

export const resolveSidebarBadgeStatusTone = (badge: ResolvedSidebarBadge): StatusLightTone =>
  badge.statusTone ?? SIDEBAR_BADGE_STATUS_TONE[badge.tone]

function fromWorkspaceTabsSpec(ws: ScreenWorkspaceTabsSpec | undefined): ResolvedScreenActivitySource | null {
  const is = ws?.itemStatus
  if (!ws || !is?.doc) return null
  const itemParam = is.keyParam ?? ws.keyParams[0]
  return {
    kind: 'itemStatus',
    doc: is.doc,
    itemsField: is.itemsField ?? 'items',
    ...(itemParam ? { itemParam } : {}),
    quietNotify: true,
    ...(is.markRead !== undefined ? { markRead: is.markRead } : {}),
  }
}

export function resolveScreenActivitySource(spec: ScreenSpec): ResolvedScreenActivitySource | null {
  if (spec.activity?.doc) {
    const act = spec.activity
    return {
      kind: 'activity',
      doc: act.doc,
      itemsField: act.itemsField ?? 'items',
      ...(act.itemParam ? { itemParam: act.itemParam } : {}),
      ...(act.defaultParams !== undefined ? { defaultParams: act.defaultParams } : {}),
      quietNotify: act.quietNotify === true,
      ...(act.markRead !== undefined ? { markRead: act.markRead } : {}),
    }
  }
  return fromWorkspaceTabsSpec(spec.workspaceTabs)
}

const normalizeActivitySource = (src: ResolvedScreenActivitySource | ScreenWorkspaceTabsSpec | undefined): ResolvedScreenActivitySource | null =>
  !src ? null : 'kind' in src && 'doc' in src ? src : fromWorkspaceTabsSpec(src)

export function buildScreenActivityTargetParams(
  source: ResolvedScreenActivitySource,
  itemId: string,
  rawItemParams: unknown,
): Record<string, string> | undefined {
  const params: Record<string, string> = {}
  const copy = (obj: Record<string, unknown>) => {
    for (const [k, v] of Object.entries(obj)) if (k && !isPrototypeParamKey(k) && typeof v === 'string' && v) params[k] = v
  }
  if (source.defaultParams) copy(source.defaultParams)
  if (source.itemParam && !isPrototypeParamKey(source.itemParam) && itemId) params[source.itemParam] = itemId
  if (isPlainObject(rawItemParams)) copy(rawItemParams)
  return Object.keys(params).length > 0 ? params : undefined
}

export function collectNavigationDocs(
  entries: ReadonlyArray<{ pluginId: string; target: ResolvedTarget; badge?: SidebarItemBadgeSpec }>,
  screens: ReadonlyArray<QualifiedUiSpec<ScreenSpec>>, badges: 'always' | 'fallback',
): ScreenActivityDocRef[] {
  const byCoord = new Map(screens.map((screen) => [`${screen.pluginId}/${screen.spec.id}`, screen.spec]))
  const refs = new Map<string, ScreenActivityDocRef>()
  const add = (pluginId: string, doc: string) => refs.set(`${pluginId}/${doc}`, { pluginId, doc })
  for (const { target, pluginId, badge } of entries) {
    const spec = target.kind === 'screen' && byCoord.get(`${target.pluginId}/${target.screenId}`)
    const source = spec && resolveScreenActivitySource(spec)
    if (badge && (badges === 'always' || !source)) add(pluginId, badge.doc)
    if (source && target.kind === 'screen') add(target.pluginId, source.doc)
  }
  return [...refs.values()]
}

export function collectScreenActivityDocs(
  screens: ReadonlyArray<QualifiedUiSpec<ScreenSpec>>,
  options?: { quietNotifyOnly?: boolean },
): ScreenActivityDocRef[] {
  const refs: ScreenActivityDocRef[] = []
  const seen = new Set<string>()
  for (const entry of screens) {
    const src = resolveScreenActivitySource(entry.spec)
    if (!src || (options?.quietNotifyOnly && !src.quietNotify)) continue
    const key = `${entry.pluginId}/${src.doc}`
    if (!seen.has(key)) {
      seen.add(key)
      refs.push({ pluginId: entry.pluginId, doc: src.doc })
    }
  }
  return refs
}

export function resolveScreenActivityItems(input: {
  screens: ReadonlyArray<QualifiedUiSpec<ScreenSpec>>
  pluginDocs: Readonly<Record<string, unknown>> | undefined
  locale: HelmxLocale
}): ResolvedScreenActivityItem[] {
  if (!input.pluginDocs) return []
  const items: ResolvedScreenActivityItem[] = []
  const seen = new Set<string>()
  for (const screen of input.screens) {
    const source = resolveScreenActivitySource(screen.spec)
    if (!source) continue
    const docKey = `${screen.pluginId}/${source.doc}`
    if (!Object.hasOwn(input.pluginDocs, docKey)) continue
    const rawItems = screenItems(input.pluginDocs[docKey], source.itemsField)
    if (!rawItems) continue
    const screenLabel = resolveLocalizedText(screen.spec.label, input.locale).trim() || screen.spec.id
    for (const entry of rawItems) {
      if (!isPlainObject(entry)) continue
      const itemId = screenItemId(entry, true)
      if (!itemId) continue
      const dedupKey = `${screen.pluginId}/${screen.spec.id}:${itemId}`
      if (seen.has(dedupKey)) continue
      const tone = screenStatusTone(entry['statusTone'])
      if (!tone) continue
      if ((STATUS_LIGHT_PRIORITY[tone] ?? 0) <= 0) continue
      seen.add(dedupKey)
      const subtitle = resolveOptLocalized(entry['subtitle'], input.locale)
      const icon = typeof entry['icon'] === 'string' && entry['icon'].trim() ? entry['icon'].trim() : undefined
      const statusLabel = resolveOptLocalized(entry['statusLabel'], input.locale)
      const rawConvId = entry['conversationId']
      const conversationId = typeof rawConvId === 'number' && Number.isSafeInteger(rawConvId) && rawConvId > 0 ? rawConvId : undefined
      const params = buildScreenActivityTargetParams(source, itemId, entry['params'])
      items.push({
        pluginId: screen.pluginId,
        screenId: screen.spec.id,
        screenLabel,
        docKey,
        source,
        itemId,
        title: resolveOptLocalized(entry['title'], input.locale) ?? itemId,
        ...(subtitle ? { subtitle } : {}),
        ...(icon ? { icon } : {}),
        statusTone: tone as Exclude<StatusLightTone, 'aborted' | 'pending' | 'idle'>,
        ...(statusLabel ? { statusLabel } : {}),
        ...(conversationId !== undefined ? { conversationId } : {}),
        target: { kind: 'screen', pluginId: screen.pluginId, screenId: screen.spec.id, ...(params ? { params } : {}) },
      })
    }
  }
  return items
}

export function resolveSidebarItemBadge(badge: SidebarItemBadgeSpec, docValue: unknown, locale: HelmxLocale): ResolvedSidebarBadge | null {
  const rawCount = readField(docValue, badge.countField)
  const count = typeof rawCount === 'number' && Number.isFinite(rawCount) && rawCount > 0 ? Math.floor(rawCount) : 0
  const rawTone = badge.toneField ? readField(docValue, badge.toneField) : undefined
  const tone = typeof rawTone === 'string' && SIDEBAR_BADGE_TONES.has(rawTone) ? (rawTone as SidebarBadgeTone) : undefined
  const summary = badge.summaryField ? (resolveOptLocalized(readField(docValue, badge.summaryField), locale) ?? '') : ''
  if (count > 0) return { count, tone: tone ?? 'warn', dot: false, summary }
  if (badge.dotField && readField(docValue, badge.dotField) === true) return { count: 0, tone: tone ?? 'accent', dot: true, summary }
  return null
}

export function resolveScreenBadgeDocStatus(
  pluginId: string,
  badge: SidebarItemBadgeSpec,
  pluginDocs: Readonly<Record<string, unknown>> | undefined,
  locale: HelmxLocale,
  options?: { suppressDone?: boolean },
): ResolvedScreenDocStatus {
  const docKey = `${pluginId}/${badge.doc}`
  if (!pluginDocs || !Object.hasOwn(pluginDocs, docKey)) return { hasDoc: false }
  const resolved = resolveSidebarItemBadge(badge, pluginDocs[docKey], locale)
  if (!resolved) return { hasDoc: true }
  const tone = SIDEBAR_BADGE_STATUS_TONE[resolved.tone]
  if ((STATUS_LIGHT_PRIORITY[tone] ?? 0) <= 0 || (options?.suppressDone && tone === 'done')) return { hasDoc: true }
  return { hasDoc: true, statusTone: tone, ...(resolved.summary ? { statusLabel: resolved.summary } : {}) }
}

export function resolveSidebarViewBadge(input: {
  item: { pluginId: string; badge?: SidebarItemBadgeSpec }
  screen?: QualifiedUiSpec<ScreenSpec>
  pluginDocs: Readonly<Record<string, unknown>> | undefined
  locale: HelmxLocale
}): ResolvedSidebarBadge | null {
  const { item, screen, pluginDocs, locale } = input
  const badgeResult = item.badge && pluginDocs ? resolveSidebarItemBadge(item.badge, pluginDocs[`${item.pluginId}/${item.badge.doc}`], locale) : null
  const src = screen ? resolveScreenActivitySource(screen.spec) : null
  const actStatus = screen && src ? resolveScreenAggregateDocStatus(screen.pluginId, src, pluginDocs, locale) : undefined
  const actTone = actStatus?.statusTone
  const actRank = actTone ? (STATUS_LIGHT_PRIORITY[actTone] ?? 0) : 0

  if (!badgeResult) {
    if (!actTone || actRank <= 0) return null
    return { count: 0, tone: STATUS_TONE_TO_SIDEBAR_BADGE_TONE[actTone], dot: true, summary: actStatus?.statusLabel ?? '', ...(actTone === 'background' ? { statusTone: 'background' as const } : {}) }
  }
  if (actTone && actRank > (STATUS_LIGHT_PRIORITY[resolveSidebarBadgeStatusTone(badgeResult)] ?? 0)) {
    return { ...badgeResult, tone: STATUS_TONE_TO_SIDEBAR_BADGE_TONE[actTone], summary: badgeResult.summary || actStatus?.statusLabel || '', ...(actTone === 'background' ? { statusTone: 'background' as const } : {}) }
  }
  return badgeResult
}

export function screenMarkReadAction(spec: ScreenActivityMarkReadSpec | undefined, tone: unknown) {
  return spec && (tone === 'done' || tone === 'failed') && (spec.tones ?? ['done']).includes(tone) ? spec : undefined
}

export function findScreenItem(doc: unknown, field: string, id: string, trim = false): Record<string, unknown> | undefined {
  for (const item of screenItems(doc, field) ?? []) {
    if (isPlainObject(item) && screenItemId(item, trim) === id) return item
  }
}

export function resolveScreenItemDocStatus(
  pluginId: string,
  wsSpec: ScreenWorkspaceTabsSpec | undefined,
  params: Readonly<Record<string, string>> | undefined,
  pluginDocs: Readonly<Record<string, unknown>> | undefined,
  locale: HelmxLocale,
  isActive: boolean,
): ResolvedScreenDocStatus {
  const is = wsSpec?.itemStatus
  if (!wsSpec || !is || !params || !pluginDocs) return { hasDoc: false }
  const docKey = `${pluginId}/${is.doc}`
  if (!Object.hasOwn(pluginDocs, docKey)) return { hasDoc: false }
  const matchKey = is.keyParam ?? wsSpec.keyParams[0]
  const matchValue = matchKey ? params[matchKey] : undefined
  const entry = matchValue && findScreenItem(pluginDocs[docKey], is.itemsField ?? 'items', matchValue)
  if (!entry) return { hasDoc: true }
  const itemTitle = resolveOptLocalized(entry['title'], locale)
  const status: ResolvedScreenDocStatus = { hasDoc: true, ...(itemTitle ? { itemTitle } : {}) }
  const tone = screenStatusTone(entry['statusTone'])
  if (!tone || (isActive && tone === 'done')) return status
  status.statusTone = tone
  const label = entry['statusLabel'] !== undefined ? resolveLocalizedText(entry['statusLabel'] as LocalizedText, locale).trim() : ''
  if (label) status.statusLabel = label
  return status
}

export function resolveScreenAggregateDocStatus(
  pluginId: string,
  sourceOrWsSpec: ResolvedScreenActivitySource | ScreenWorkspaceTabsSpec | undefined,
  pluginDocs: Readonly<Record<string, unknown>> | undefined,
  locale: HelmxLocale,
  options?: { excludedItemIds?: ReadonlySet<string>; suppressDone?: boolean },
): ResolvedScreenDocStatus {
  const source = normalizeActivitySource(sourceOrWsSpec)
  if (!source || !pluginDocs) return { hasDoc: false }
  const docKey = `${pluginId}/${source.doc}`
  if (!Object.hasOwn(pluginDocs, docKey)) return { hasDoc: false }
  const rawItems = screenItems(pluginDocs[docKey], source.itemsField)
  if (!rawItems) return { hasDoc: true, activeCount: 0 }

  let bestRank = 0
  let bestTone: StatusLightTone | undefined
  let bestLabel: string | undefined
  let activeCount = 0
  for (const entry of rawItems) {
    if (!isPlainObject(entry)) continue
    const idStr = screenItemId(entry)
    if (idStr && options?.excludedItemIds?.has(idStr)) continue
    const tone = screenStatusTone(entry['statusTone'])
    if (!tone) continue
    if (options?.suppressDone && tone === 'done') continue
    const rank = STATUS_LIGHT_PRIORITY[tone] ?? 0
    if (rank <= 0) continue
    activeCount += 1
    if (rank > bestRank) {
      bestRank = rank
      bestTone = tone
      const lbl = entry['statusLabel'] !== undefined ? resolveLocalizedText(entry['statusLabel'] as LocalizedText, locale).trim() : ''
      bestLabel = lbl || undefined
    }
  }
  return { hasDoc: true, activeCount, ...(bestTone ? { statusTone: bestTone } : {}), ...(bestLabel ? { statusLabel: bestLabel } : {}) }
}

export function collectViewedScreenTargets(input: {
  primaryTarget: ResolvedTarget | null
  rightTarget?: ResolvedTarget | null
  rightStage?: RightStageState
}): Array<Extract<ResolvedTarget, { kind: 'screen' }>> {
  const viewed: Array<Extract<ResolvedTarget, { kind: 'screen' }>> = []
  for (const target of [input.primaryTarget, input.rightTarget ?? null]) if (target?.kind === 'screen') viewed.push(target)
  const activeRight = input.rightStage ? activeRightStageFrame(input.rightStage) : undefined
  if (activeRight?.kind === 'screen') viewed.push(activeRight)
  return viewed
}

export function collectExcludedScreenItemIds(
  pluginId: string,
  screenId: string,
  sourceOrWsSpec: ResolvedScreenActivitySource | ScreenWorkspaceTabsSpec,
  viewedScreenTargets: ReadonlyArray<Extract<ResolvedTarget, { kind: 'screen' }>>,
): { wholeScreenViewed: boolean; excludedItemIds: Set<string> } {
  const source = normalizeActivitySource(sourceOrWsSpec)
  const matchKey = source?.itemParam ?? ('keyParams' in sourceOrWsSpec ? sourceOrWsSpec.keyParams[0] : undefined)
  const excludedItemIds = new Set<string>()
  let wholeScreenViewed = false
  for (const t of viewedScreenTargets) {
    if (t.pluginId !== pluginId || t.screenId !== screenId) continue
    if (source?.kind === 'activity' && source.defaultParams && !Object.entries(source.defaultParams).every(([k, v]) => t.params?.[k] === v)) continue
    const val = matchKey ? t.params?.[matchKey] : undefined
    if (typeof val === 'string' && val) excludedItemIds.add(val)
    else wholeScreenViewed = true
  }
  return { wholeScreenViewed, excludedItemIds }
}
