/**
 * 通用插件屏 / 侧栏徽标状态灯纯函数层（零 React / DOM 依赖，零插件 ID 特判）。
 *
 * 单一职责：
 * - 将 `SidebarBadgeTone` 映射到共享 `@helmx/ui` `StatusLightTone`（`SIDEBAR_BADGE_STATUS_TONE`）；
 * - 解析声明式 `SidebarItemBadgeSpec`（供侧栏徽标、单页插件 Tab 与移动端汉堡按钮共用）；
 * - 解析并按 `STATUS_LIGHT_PRIORITY` 聚合 `ScreenSpec.workspaceTabs.itemStatus`（供多文档 Tab、
 *   目录根页 Tab 与移动端汉堡按钮的成员级视野外排除共用）。
 */
import {
  WORKSPACE_TAB_STATUS_TONES,
  parseLocalizedText,
  resolveLocalizedText,
  type HelmxLocale,
  type LocalizedText,
  type ScreenActivityMarkReadSpec,
  type ScreenSpec,
  type ScreenWorkspaceTabsSpec,
  type SidebarBadgeTone,
  type SidebarItemBadgeSpec,
} from '@helmx/protocol/browser'
import { STATUS_LIGHT_PRIORITY, type StatusLightTone } from '@helmx/ui'
import { activeRightStageFrame, type RightStageState } from '../lib/right-stage-model.js'
import { isPrototypeParamKey, type QualifiedUiSpec, type ResolvedTarget } from '../lib/types.js'

/** 归一化的插件屏离散活动源（同时覆盖 `ScreenSpec.activity` 与 `ScreenSpec.workspaceTabs.itemStatus`）。 */
export interface ResolvedScreenActivitySource {
  readonly kind: 'activity' | 'itemStatus'
  readonly doc: string
  readonly itemsField: string
  readonly itemParam?: string
  readonly defaultParams?: Readonly<Record<string, string>>
  readonly quietNotify: boolean
  readonly markRead?: ScreenActivityMarkReadSpec
}

/** 需订阅的插件屏活动 public doc 引用。 */
export interface ScreenActivityDocRef {
  readonly pluginId: string
  readonly doc: string
}

/** 经安全校验与本地化解析的活跃插件屏条目（静息态已剔除）。 */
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

/** 将 sidebar.item 徽标语义 tone 映射为共享 StatusLightTone（零手写圆点样式）。 */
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

/** 徽标解析结果：count > 0 为计数徽标；dot 为静默灯点（无计数）；两者皆无即 null（零视觉噪音）。 */
export interface ResolvedSidebarBadge {
  count: number
  tone: SidebarBadgeTone
  dot: boolean
  summary: string
  /** Optional exact StatusLightTone when derived/escalated from ScreenSpec.activity (e.g. 'background'). */
  statusTone?: StatusLightTone
}

/** 将已解析徽标归一为共享 `StatusLightTone`（保留 `background` 等精确灯色）。 */
export function resolveSidebarBadgeStatusTone(badge: ResolvedSidebarBadge): StatusLightTone {
  return badge.statusTone ?? SIDEBAR_BADGE_STATUS_TONE[badge.tone]
}

/** 声明式插件屏状态灯解析结果（供工作区 Tab 与移动端导航聚合共用）。 */
export interface ResolvedScreenDocStatus {
  hasDoc: boolean
  statusTone?: StatusLightTone
  statusLabel?: string
  /** 可选的离散条目展示标题（来自 `WorkspaceTabStatusItem.title`）。 */
  itemTitle?: string
  /** 参与聚合的活跃/待处理条目数（仅聚合态产出）。 */
  activeCount?: number
}

const SIDEBAR_BADGE_TONES: ReadonlySet<string> = new Set(['error', 'warn', 'accent', 'ok', 'neutral'])

const VALID_WORKSPACE_TAB_STATUS_TONES: ReadonlySet<string> = new Set<string>(
  WORKSPACE_TAB_STATUS_TONES,
)

/** 安全读取 doc 顶层字段（非普通对象一律视为缺省，绝不解析数组/标量）。 */
function readDocTopLevelField(docValue: unknown, field: string): unknown {
  if (docValue === null || typeof docValue !== 'object' || Array.isArray(docValue)) return undefined
  return (docValue as Record<string, unknown>)[field]
}

/** 安全解析 `LocalizedText | string` 为去首尾空白的展示文案。 */
function resolveOptionalLocalizedString(raw: unknown, locale: HelmxLocale): string | undefined {
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    return trimmed !== '' ? trimmed : undefined
  }
  if (parseLocalizedText(raw) !== undefined) {
    const resolved = resolveLocalizedText(raw as LocalizedText, locale).trim()
    return resolved !== '' ? resolved : undefined
  }
  return undefined
}

/** 归一化 `ScreenSpec.activity` 或 `ScreenSpec.workspaceTabs.itemStatus` 为统一活动源。 */
export function resolveScreenActivitySource(spec: ScreenSpec): ResolvedScreenActivitySource | null {
  if (spec.activity !== undefined && spec.activity.doc !== '') {
    const act = spec.activity
    return {
      kind: 'activity',
      doc: act.doc,
      itemsField: act.itemsField ?? 'items',
      ...(typeof act.itemParam === 'string' && act.itemParam !== '' ? { itemParam: act.itemParam } : {}),
      ...(act.defaultParams !== undefined ? { defaultParams: act.defaultParams } : {}),
      quietNotify: act.quietNotify === true,
      ...(act.markRead !== undefined ? { markRead: act.markRead } : {}),
    }
  }
  const ws = spec.workspaceTabs
  const is = ws?.itemStatus
  if (ws !== undefined && is !== undefined && is.doc !== '') {
    const itemParam = is.keyParam ?? ws.keyParams[0]
    return {
      kind: 'itemStatus',
      doc: is.doc,
      itemsField: is.itemsField ?? 'items',
      ...(typeof itemParam === 'string' && itemParam !== '' ? { itemParam } : {}),
      quietNotify: true,
      ...(is.markRead !== undefined ? { markRead: is.markRead } : {}),
    }
  }
  return null
}

function normalizeActivitySource(
  sourceOrWsSpec: ResolvedScreenActivitySource | ScreenWorkspaceTabsSpec | undefined,
): ResolvedScreenActivitySource | null {
  if (sourceOrWsSpec === undefined) return null
  if ('kind' in sourceOrWsSpec && 'doc' in sourceOrWsSpec) {
    return sourceOrWsSpec
  }
  const is = sourceOrWsSpec.itemStatus
  if (is === undefined || is.doc === '') return null
  const itemParam = is.keyParam ?? sourceOrWsSpec.keyParams[0]
  return {
    kind: 'itemStatus',
    doc: is.doc,
    itemsField: is.itemsField ?? 'items',
    ...(typeof itemParam === 'string' && itemParam !== '' ? { itemParam } : {}),
    quietNotify: true,
    ...(is.markRead !== undefined ? { markRead: is.markRead } : {}),
  }
}

/**
 * 安全构建声明式活动条目的深链 `sp.*` 参数：
 * 合并顺序 `defaultParams` -> `{ [itemParam]: itemId }` -> 校验后的 `item.params`，
 * 拒绝原型链污染键与空/非字符串值。
 */
export function buildScreenActivityTargetParams(
  source: ResolvedScreenActivitySource,
  itemId: string,
  rawItemParams: unknown,
): Record<string, string> | undefined {
  const params: Record<string, string> = {}
  if (source.defaultParams !== undefined) {
    for (const [key, value] of Object.entries(source.defaultParams)) {
      if (key === '' || isPrototypeParamKey(key) || typeof value !== 'string' || value === '') continue
      params[key] = value
    }
  }
  if (
    source.itemParam !== undefined &&
    source.itemParam !== '' &&
    !isPrototypeParamKey(source.itemParam) &&
    itemId !== ''
  ) {
    params[source.itemParam] = itemId
  }
  if (rawItemParams !== null && typeof rawItemParams === 'object' && !Array.isArray(rawItemParams)) {
    for (const [key, value] of Object.entries(rawItemParams as Record<string, unknown>)) {
      if (key === '' || isPrototypeParamKey(key) || typeof value !== 'string' || value === '') continue
      params[key] = value
    }
  }
  return Object.keys(params).length > 0 ? params : undefined
}

/** 收集所有启用插件屏声明的活动 public doc（覆盖 `activity` 与 `workspaceTabs.itemStatus`，按 `${pluginId}/${doc}` 去重）。 */
export function collectScreenActivityDocs(
  screens: ReadonlyArray<QualifiedUiSpec<ScreenSpec>>,
  options?: { quietNotifyOnly?: boolean },
): ScreenActivityDocRef[] {
  const refs: ScreenActivityDocRef[] = []
  const seen = new Set<string>()
  for (const entry of screens) {
    const source = resolveScreenActivitySource(entry.spec)
    if (source === null) continue
    if (options?.quietNotifyOnly === true && !source.quietNotify) continue
    const key = `${entry.pluginId}/${source.doc}`
    if (seen.has(key)) continue
    seen.add(key)
    refs.push({ pluginId: entry.pluginId, doc: source.doc })
  }
  return refs
}

/**
 * 从全局 `pluginDocs` 提取所有启用插件屏的活跃条目（静息态 `STATUS_LIGHT_PRIORITY <= 0` 排除，
 * 按 `(pluginId, screenId, itemId)` 去重，安全构造深链 `target` 并本地化标题/副标题/状态标签）。
 */
export function resolveScreenActivityItems(input: {
  screens: ReadonlyArray<QualifiedUiSpec<ScreenSpec>>
  pluginDocs: Readonly<Record<string, unknown>> | undefined
  locale: HelmxLocale
}): ResolvedScreenActivityItem[] {
  if (input.pluginDocs === undefined) return []
  const items: ResolvedScreenActivityItem[] = []
  const seenKeys = new Set<string>()

  for (const screen of input.screens) {
    const source = resolveScreenActivitySource(screen.spec)
    if (source === null) continue
    const docKey = `${screen.pluginId}/${source.doc}`
    if (!Object.hasOwn(input.pluginDocs, docKey)) continue
    const rawDoc = input.pluginDocs[docKey]
    if (rawDoc === null || typeof rawDoc !== 'object' || Array.isArray(rawDoc)) continue
    const rawItems = (rawDoc as Record<string, unknown>)[source.itemsField]
    if (!Array.isArray(rawItems)) continue

    const screenLabel = resolveLocalizedText(screen.spec.label, input.locale).trim() || screen.spec.id

    for (const entry of rawItems) {
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue
      const record = entry as Record<string, unknown>
      const rawId = record['id']
      const itemId =
        typeof rawId === 'string' ? rawId.trim() : typeof rawId === 'number' ? String(rawId) : ''
      if (itemId === '') continue

      const dedupKey = `${screen.pluginId}/${screen.spec.id}:${itemId}`
      if (seenKeys.has(dedupKey)) continue

      const rawTone = record['statusTone']
      if (typeof rawTone !== 'string' || !VALID_WORKSPACE_TAB_STATUS_TONES.has(rawTone)) continue
      const tone = rawTone as StatusLightTone
      if ((STATUS_LIGHT_PRIORITY[tone] ?? 0) <= 0) continue

      seenKeys.add(dedupKey)
      const title = resolveOptionalLocalizedString(record['title'], input.locale) ?? itemId
      const subtitle = resolveOptionalLocalizedString(record['subtitle'], input.locale)
      const rawIcon = record['icon']
      const icon = typeof rawIcon === 'string' && rawIcon.trim() !== '' ? rawIcon.trim() : undefined
      const statusLabel = resolveOptionalLocalizedString(record['statusLabel'], input.locale)
      const rawConvId = record['conversationId']
      const conversationId =
        typeof rawConvId === 'number' && Number.isSafeInteger(rawConvId) && rawConvId > 0
          ? rawConvId
          : undefined
      const params = buildScreenActivityTargetParams(source, itemId, record['params'])
      const target: Extract<ResolvedTarget, { kind: 'screen' }> = {
        kind: 'screen',
        pluginId: screen.pluginId,
        screenId: screen.spec.id,
        ...(params !== undefined ? { params } : {}),
      }

      items.push({
        pluginId: screen.pluginId,
        screenId: screen.spec.id,
        screenLabel,
        docKey,
        source,
        itemId,
        title,
        ...(subtitle !== undefined ? { subtitle } : {}),
        ...(icon !== undefined ? { icon } : {}),
        statusTone: tone as Exclude<StatusLightTone, 'aborted' | 'pending' | 'idle'>,
        ...(statusLabel !== undefined ? { statusLabel } : {}),
        ...(conversationId !== undefined ? { conversationId } : {}),
        target,
      })
    }
  }

  return items
}

/**
 * 解析单个 sidebar.item 徽标（声明 + 该插件 doc 当前值 -> 渲染事实）：
 * - count > 0：`{ count, tone: 有效 tone ?? 'warn', dot: false, summary }`；
 * - count 为 0/缺省且 dotField 声明且 doc[dotField] === true：静默灯点
 *   `{ count: 0, tone: 有效 tone ?? 'accent', dot: true, summary }`；
 * - 其余一律 null——无信号即无视觉残留（含 doc 未加载/插件停用后贡献消失）。
 * - summary：doc[summaryField] 为 LocalizedText 或非空字符串时按 locale 解析。
 */
export function resolveSidebarItemBadge(
  badge: SidebarItemBadgeSpec,
  docValue: unknown,
  locale: HelmxLocale,
): ResolvedSidebarBadge | null {
  const rawCount = readDocTopLevelField(docValue, badge.countField)
  const count =
    typeof rawCount === 'number' && Number.isFinite(rawCount) && rawCount > 0 ? Math.floor(rawCount) : 0
  const rawTone = badge.toneField !== undefined ? readDocTopLevelField(docValue, badge.toneField) : undefined
  const tone =
    typeof rawTone === 'string' && SIDEBAR_BADGE_TONES.has(rawTone) ? (rawTone as SidebarBadgeTone) : undefined
  let summary = ''
  if (badge.summaryField !== undefined) {
    const rawSummary = readDocTopLevelField(docValue, badge.summaryField)
    if (typeof rawSummary === 'string' && rawSummary.trim() !== '') {
      summary = rawSummary.trim()
    } else if (parseLocalizedText(rawSummary) !== undefined) {
      summary = resolveLocalizedText(rawSummary as LocalizedText, locale).trim()
    }
  }
  if (count > 0) {
    return { count, tone: tone ?? 'warn', dot: false, summary }
  }
  if (badge.dotField !== undefined && readDocTopLevelField(docValue, badge.dotField) === true) {
    return { count: 0, tone: tone ?? 'accent', dot: true, summary }
  }
  return null
}

/** 按 `sidebar.item` badge 声明把插件 doc 解析为共享 `StatusLightTone`（静息态 neutral 不亮灯）。 */
export function resolveScreenBadgeDocStatus(
  pluginId: string,
  badge: SidebarItemBadgeSpec,
  pluginDocs: Readonly<Record<string, unknown>> | undefined,
  locale: HelmxLocale,
  options?: { suppressDone?: boolean },
): ResolvedScreenDocStatus {
  if (pluginDocs === undefined) return { hasDoc: false }
  const docKey = `${pluginId}/${badge.doc}`
  if (!Object.hasOwn(pluginDocs, docKey)) return { hasDoc: false }
  const resolved = resolveSidebarItemBadge(badge, pluginDocs[docKey], locale)
  if (resolved === null) return { hasDoc: true }
  const tone = SIDEBAR_BADGE_STATUS_TONE[resolved.tone]
  if ((STATUS_LIGHT_PRIORITY[tone] ?? 0) <= 0) return { hasDoc: true }
  if (options?.suppressDone === true && tone === 'done') return { hasDoc: true }
  return {
    hasDoc: true,
    statusTone: tone,
    ...(resolved.summary !== '' ? { statusLabel: resolved.summary } : {}),
  }
}

/**
 * 解析侧栏/移动端应用菜单单个屏幕入口的最终徽标（与 `buildScreenEntriesAttention` 同源，零插件 ID 特判）：
 * - 先解析 `sidebar.item` `badge`（保留计数徽标语义）；
 * - 若目标屏声明了 `ScreenSpec.activity` / `workspaceTabs.itemStatus`，同步聚合其活跃状态灯：
 *   - `badge` 静默时以状态灯点（`dot: true`）补齐，确保「应用」/汉堡父入口亮灯时展开项与侧栏图标一致亮灯；
 *   - 两者并存且活动源优先级严格高于 `badge`（按 `STATUS_LIGHT_PRIORITY`）时，抬升灯色与空缺摘要。
 */
export function resolveSidebarViewBadge(input: {
  item: {
    pluginId: string
    badge?: SidebarItemBadgeSpec
  }
  screen?: QualifiedUiSpec<ScreenSpec>
  pluginDocs: Readonly<Record<string, unknown>> | undefined
  locale: HelmxLocale
}): ResolvedSidebarBadge | null {
  const { item, screen, pluginDocs, locale } = input
  const badgeResult =
    item.badge !== undefined && pluginDocs !== undefined
      ? resolveSidebarItemBadge(item.badge, pluginDocs[`${item.pluginId}/${item.badge.doc}`], locale)
      : null

  const activitySource = screen !== undefined ? resolveScreenActivitySource(screen.spec) : null
  const activityStatus =
    screen !== undefined && activitySource !== null
      ? resolveScreenAggregateDocStatus(screen.pluginId, activitySource, pluginDocs, locale)
      : undefined
  const activityTone = activityStatus?.statusTone
  const activityRank = activityTone !== undefined ? (STATUS_LIGHT_PRIORITY[activityTone] ?? 0) : 0

  if (badgeResult === null) {
    if (activityTone === undefined || activityRank <= 0) return null
    return {
      count: 0,
      tone: STATUS_TONE_TO_SIDEBAR_BADGE_TONE[activityTone],
      dot: true,
      summary: activityStatus?.statusLabel ?? '',
      ...(activityTone === 'background' ? { statusTone: 'background' as const } : {}),
    }
  }

  if (activityTone !== undefined && activityRank > 0) {
    const badgeRank = STATUS_LIGHT_PRIORITY[resolveSidebarBadgeStatusTone(badgeResult)] ?? 0
    if (activityRank > badgeRank) {
      return {
        ...badgeResult,
        tone: STATUS_TONE_TO_SIDEBAR_BADGE_TONE[activityTone],
        summary: badgeResult.summary !== '' ? badgeResult.summary : (activityStatus?.statusLabel ?? ''),
        ...(activityTone === 'background' ? { statusTone: 'background' as const } : {}),
      }
    }
  }

  return badgeResult
}

/** 读取 `ScreenSpec.workspaceTabs.itemStatus` 单文档条目的实时状态灯。 */
export function resolveScreenItemDocStatus(
  pluginId: string,
  wsSpec: ScreenWorkspaceTabsSpec | undefined,
  params: Readonly<Record<string, string>> | undefined,
  pluginDocs: Readonly<Record<string, unknown>> | undefined,
  locale: HelmxLocale,
  isActive: boolean,
): ResolvedScreenDocStatus {
  if (wsSpec === undefined) return { hasDoc: false }
  const itemStatus = wsSpec.itemStatus
  if (itemStatus === undefined || params === undefined || pluginDocs === undefined) {
    return { hasDoc: false }
  }
  const docKey = `${pluginId}/${itemStatus.doc}`
  if (!Object.hasOwn(pluginDocs, docKey)) {
    return { hasDoc: false }
  }
  const rawDoc = pluginDocs[docKey]
  if (rawDoc === null || typeof rawDoc !== 'object' || Array.isArray(rawDoc)) {
    return { hasDoc: true }
  }
  const itemsField = itemStatus.itemsField ?? 'items'
  const rawItems = (rawDoc as Record<string, unknown>)[itemsField]
  if (!Array.isArray(rawItems)) {
    return { hasDoc: true }
  }
  const matchKey = itemStatus.keyParam ?? wsSpec.keyParams[0]
  const matchValue = matchKey !== undefined ? params[matchKey] : undefined
  if (matchValue === undefined || matchValue === '') {
    return { hasDoc: true }
  }
  for (const entry of rawItems) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue
    const record = entry as Record<string, unknown>
    const rawId = record['id']
    const idStr =
      typeof rawId === 'string' ? rawId : typeof rawId === 'number' ? String(rawId) : ''
    if (idStr !== matchValue) continue
    const itemTitle = resolveOptionalLocalizedString(record['title'], locale)
    const rawTone = record['statusTone']
    if (typeof rawTone !== 'string' || !VALID_WORKSPACE_TAB_STATUS_TONES.has(rawTone)) {
      return {
        hasDoc: true,
        ...(itemTitle !== undefined ? { itemTitle } : {}),
      }
    }
    const tone = rawTone as StatusLightTone
    // Align with Conversation tabs (`showDone: conv.unread && !isActive`):
    // suppress the green `done` dot while the user is actively viewing this tab.
    if (isActive && tone === 'done') {
      return {
        hasDoc: true,
        ...(itemTitle !== undefined ? { itemTitle } : {}),
      }
    }
    const rawLabel = record['statusLabel']
    const resolvedLabel =
      rawLabel !== undefined
        ? resolveLocalizedText(rawLabel as LocalizedText, locale).trim()
        : ''
    return {
      hasDoc: true,
      statusTone: tone,
      ...(resolvedLabel !== '' ? { statusLabel: resolvedLabel } : {}),
      ...(itemTitle !== undefined ? { itemTitle } : {}),
    }
  }
  return { hasDoc: true }
}

/**
 * 按 `STATUS_LIGHT_PRIORITY` 聚合 `ScreenSpec.activity` 或 `ScreenSpec.workspaceTabs.itemStatus` 列表中的最高优先级活跃灯色：
 * - 静息态（`idle` / `pending` / `aborted`，优先级 0）不参与聚合；
 * - 支持 `excludedItemIds` 成员级视野外排除（避免当前正在查看的条目反向点亮入口或后台目录 Tab）；
 * - 支持 `suppressDone`（目录根页自身处于前台激活态时抑制绿色 `done` 灯）。
 */
export function resolveScreenAggregateDocStatus(
  pluginId: string,
  sourceOrWsSpec: ResolvedScreenActivitySource | ScreenWorkspaceTabsSpec | undefined,
  pluginDocs: Readonly<Record<string, unknown>> | undefined,
  locale: HelmxLocale,
  options?: {
    excludedItemIds?: ReadonlySet<string>
    suppressDone?: boolean
  },
): ResolvedScreenDocStatus {
  const source = normalizeActivitySource(sourceOrWsSpec)
  if (source === null || pluginDocs === undefined) {
    return { hasDoc: false }
  }
  const docKey = `${pluginId}/${source.doc}`
  if (!Object.hasOwn(pluginDocs, docKey)) {
    return { hasDoc: false }
  }
  const rawDoc = pluginDocs[docKey]
  if (rawDoc === null || typeof rawDoc !== 'object' || Array.isArray(rawDoc)) {
    return { hasDoc: true, activeCount: 0 }
  }
  const rawItems = (rawDoc as Record<string, unknown>)[source.itemsField]
  if (!Array.isArray(rawItems)) {
    return { hasDoc: true, activeCount: 0 }
  }

  let bestRank = 0
  let bestTone: StatusLightTone | undefined
  let bestLabel: string | undefined
  let activeCount = 0

  for (const entry of rawItems) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue
    const record = entry as Record<string, unknown>
    const rawId = record['id']
    const idStr =
      typeof rawId === 'string' ? rawId : typeof rawId === 'number' ? String(rawId) : ''
    if (idStr !== '' && options?.excludedItemIds?.has(idStr) === true) continue
    const rawTone = record['statusTone']
    if (typeof rawTone !== 'string' || !VALID_WORKSPACE_TAB_STATUS_TONES.has(rawTone)) continue
    const tone = rawTone as StatusLightTone
    if (options?.suppressDone === true && tone === 'done') continue
    const rank = STATUS_LIGHT_PRIORITY[tone] ?? 0
    if (rank <= 0) continue
    activeCount += 1
    if (rank > bestRank) {
      bestRank = rank
      bestTone = tone
      const rawLabel = record['statusLabel']
      const resolvedLabel =
        rawLabel !== undefined
          ? resolveLocalizedText(rawLabel as LocalizedText, locale).trim()
          : ''
      bestLabel = resolvedLabel !== '' ? resolvedLabel : undefined
    }
  }

  return {
    hasDoc: true,
    activeCount,
    ...(bestTone !== undefined ? { statusTone: bestTone } : {}),
    ...(bestLabel !== undefined ? { statusLabel: bestLabel } : {}),
  }
}

/** 收集当前主屏、分屏与右侧舞台可见帧中正在查看的所有插件 Screen 目标。 */
export function collectViewedScreenTargets(input: {
  primaryTarget: ResolvedTarget | null
  rightTarget?: ResolvedTarget | null
  rightStage?: RightStageState
}): Array<Extract<ResolvedTarget, { kind: 'screen' }>> {
  const viewed: Array<Extract<ResolvedTarget, { kind: 'screen' }>> = []
  for (const target of [input.primaryTarget, input.rightTarget ?? null]) {
    if (target?.kind === 'screen') viewed.push(target)
  }
  const activeRight =
    input.rightStage !== undefined ? activeRightStageFrame(input.rightStage) : undefined
  if (activeRight?.kind === 'screen') {
    viewed.push(activeRight)
  }
  return viewed
}

/**
 * 推导当前屏幕正在查看某插件屏的视野覆盖范围：
 * - 对于 `ScreenSpec.activity`：须全部 `defaultParams` 匹配才视为在视野内（如查看 Workflow Definitions 不会屏蔽 Runs 信号）；
 *   若 `itemParam` 存在值则加入 `excludedItemIds`（成员级排除），否则 `wholeScreenViewed = true`；
 * - 对于 `ScreenSpec.workspaceTabs.itemStatus`：不带 `keyParam` 的目录/总览根页为 `wholeScreenViewed = true`，
 *   指向具体文档条目时将 `params[keyParam]` 收集进 `excludedItemIds`。
 */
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

  for (const target of viewedScreenTargets) {
    if (target.pluginId !== pluginId || target.screenId !== screenId) continue
    if (
      source?.kind === 'activity' &&
      source.defaultParams !== undefined &&
      !Object.entries(source.defaultParams).every(([k, v]) => target.params?.[k] === v)
    ) {
      continue
    }
    const val = matchKey !== undefined ? target.params?.[matchKey] : undefined
    if (typeof val === 'string' && val !== '') {
      excludedItemIds.add(val)
    } else {
      wholeScreenViewed = true
    }
  }

  return { wholeScreenViewed, excludedItemIds }
}
