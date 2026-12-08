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
  type ScreenWorkspaceTabsSpec,
  type SidebarBadgeTone,
  type SidebarItemBadgeSpec,
} from '@helmx/protocol/browser'
import { STATUS_LIGHT_PRIORITY, type StatusLightTone } from '@helmx/ui'
import { activeRightStageFrame, type RightStageState } from '../lib/right-stage-model.js'
import type { ResolvedTarget } from '../lib/types.js'

/** 将 sidebar.item 徽标语义 tone 映射为共享 StatusLightTone（零手写圆点样式）。 */
export const SIDEBAR_BADGE_STATUS_TONE: Readonly<Record<SidebarBadgeTone, StatusLightTone>> = {
  error: 'failed',
  warn: 'blocked',
  accent: 'working',
  ok: 'done',
  neutral: 'idle',
}

/** 徽标解析结果：count > 0 为计数徽标；dot 为静默灯点（无计数）；两者皆无即 null（零视觉噪音）。 */
export interface ResolvedSidebarBadge {
  count: number
  tone: SidebarBadgeTone
  dot: boolean
  summary: string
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
    const rawTitle = record['title']
    const itemTitle =
      typeof rawTitle === 'string' && rawTitle.trim() !== '' ? rawTitle.trim() : undefined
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
 * 按 `STATUS_LIGHT_PRIORITY` 聚合 `ScreenSpec.workspaceTabs.itemStatus` 列表中的最高优先级活跃灯色：
 * - 静息态（`idle` / `pending` / `aborted`，优先级 0）不参与聚合；
 * - 支持 `excludedItemIds` 成员级视野外排除（避免当前正在查看的条目反向点亮入口或后台目录 Tab）；
 * - 支持 `suppressDone`（目录根页自身处于前台激活态时抑制绿色 `done` 灯）。
 */
export function resolveScreenAggregateDocStatus(
  pluginId: string,
  wsSpec: ScreenWorkspaceTabsSpec | undefined,
  pluginDocs: Readonly<Record<string, unknown>> | undefined,
  locale: HelmxLocale,
  options?: {
    excludedItemIds?: ReadonlySet<string>
    suppressDone?: boolean
  },
): ResolvedScreenDocStatus {
  if (wsSpec === undefined) return { hasDoc: false }
  const itemStatus = wsSpec.itemStatus
  if (itemStatus === undefined || pluginDocs === undefined) {
    return { hasDoc: false }
  }
  const docKey = `${pluginId}/${itemStatus.doc}`
  if (!Object.hasOwn(pluginDocs, docKey)) {
    return { hasDoc: false }
  }
  const rawDoc = pluginDocs[docKey]
  if (rawDoc === null || typeof rawDoc !== 'object' || Array.isArray(rawDoc)) {
    return { hasDoc: true, activeCount: 0 }
  }
  const itemsField = itemStatus.itemsField ?? 'items'
  const rawItems = (rawDoc as Record<string, unknown>)[itemsField]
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
 * - 若有任意可见目标正停留在不带 `keyParam` 的目录/总览根页：`wholeScreenViewed = true`；
 * - 若可见目标指向具体文档条目：将其 `params[keyParam]` 收集进 `excludedItemIds`（成员级排除）。
 */
export function collectExcludedScreenItemIds(
  pluginId: string,
  screenId: string,
  wsSpec: ScreenWorkspaceTabsSpec,
  viewedScreenTargets: ReadonlyArray<Extract<ResolvedTarget, { kind: 'screen' }>>,
): { wholeScreenViewed: boolean; excludedItemIds: Set<string> } {
  const matchKey = wsSpec.itemStatus?.keyParam ?? wsSpec.keyParams[0]
  const excludedItemIds = new Set<string>()
  let wholeScreenViewed = false

  for (const target of viewedScreenTargets) {
    if (target.pluginId !== pluginId || target.screenId !== screenId) continue
    const val = matchKey !== undefined ? target.params?.[matchKey] : undefined
    if (typeof val === 'string' && val !== '') {
      excludedItemIds.add(val)
    } else {
      wholeScreenViewed = true
    }
  }

  return { wholeScreenViewed, excludedItemIds }
}
