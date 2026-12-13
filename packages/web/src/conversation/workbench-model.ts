/**
 * 工作台抽屉纯逻辑层（零 React/DOM 依赖，单测直测）：
 * - 合并插件 workbench.panel 贡献与内置「产物」页签，按 spec.order 升序排列；
 * - 解析 WorkbenchPanelSpec.badge：从插件 public doc 提取每面板（可按会话）的
 *   count / tone / footerText；
 * - 汇总顶栏「工作台」按钮总角标计数与最高优先级色调（warn > accent > neutral）；
 * - 解析当前有效激活页签（无效页签回退首个可用页签）。
 */
import {
  DEFAULT_HELMX_LOCALE,
  isPluginSummaryActive,
  parseLocalizedText,
  resolveLocalizedText,
  type ArtifactKind,
  type ArtifactMetadata,
  type ConversationEntry,
  type ConversationSummary,
  type HelmxLocale,
  type PluginSummary,
  type WorkbenchPanelBadgeSpec,
  type WorkbenchPanelSpec,
} from '@helmx/protocol/browser'
import { createWebTranslator, type WebMessageTranslator } from '../i18n/catalog.js'
import { matchesUiScope, type GroupedUiSpecs } from '../lib/types.js'
import { filterRewoundEntries, isStringRecord } from './timeline-helpers.js'

export type WorkbenchBadgeTone = 'warn' | 'accent' | 'neutral'

/** 单个工作台页签的渲染视图模型。 */
export interface WorkbenchTab {
  id: string
  label: string
  order: number
  /** 页签角标计数（0 表示无角标）。 */
  count: number
  /** 角标色调（顶栏汇总取最高优先级）。 */
  tone: WorkbenchBadgeTone
  /** 抽屉底部状态栏文案（空值不展示）。 */
  footerText?: string
  /** 插件面板贡献（内置产物页签为 undefined）。 */
  pluginId?: string
  spec?: WorkbenchPanelSpec
}

/** 顶栏「工作台」按钮汇总角标。 */
export interface WorkbenchSummaryBadge {
  totalCount: number
  tone: WorkbenchBadgeTone
}

/** 内置产物页签固定 ID。 */
export const WORKBENCH_ARTIFACTS_TAB_ID = 'artifacts'

function toneValue(tone: unknown): WorkbenchBadgeTone | undefined {
  return tone === 'warn' || tone === 'accent' || tone === 'neutral' ? tone : undefined
}

function safeCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function resolveBadgeFooterText(raw: unknown, locale: HelmxLocale): string | undefined {
  const parsed = parseLocalizedText(raw)
  if (parsed === undefined) return undefined
  const resolved = resolveLocalizedText(parsed, locale).trim()
  return resolved !== '' ? resolved : undefined
}

/** 从插件 public doc 提取面板角标数据（按会话索引优先，缺省回落全局字段）。 */
export function resolveWorkbenchPanelBadge(
  badge: WorkbenchPanelBadgeSpec | undefined,
  docValue: unknown,
  conversationId: number | undefined,
  locale: HelmxLocale = DEFAULT_HELMX_LOCALE,
): { count: number; tone: WorkbenchBadgeTone; footerText?: string } {
  if (badge === undefined) return { count: 0, tone: 'neutral' }
  if (docValue === null || typeof docValue !== 'object' || Array.isArray(docValue)) {
    return { count: 0, tone: 'neutral' }
  }
  const doc = docValue as Record<string, unknown>
  // 按会话索引：doc[byConversationField][String(conversationId)] = { count, tone?, footerText? }
  if (badge.byConversationField !== undefined && conversationId !== undefined) {
    const byConv = doc[badge.byConversationField]
    if (byConv !== null && typeof byConv === 'object' && !Array.isArray(byConv)) {
      const entry = (byConv as Record<string, unknown>)[String(conversationId)]
      if (entry !== null && typeof entry === 'object' && !Array.isArray(entry)) {
        const e = entry as Record<string, unknown>
        const count = safeCount(e['count'])
        if (count !== undefined) {
          const footerText = resolveBadgeFooterText(e['footerText'], locale)
          return {
            count,
            tone: toneValue(e['tone']) ?? 'neutral',
            ...(footerText !== undefined ? { footerText } : {}),
          }
        }
      }
    }
  }
  // 全局字段回落：docValue[countField] / docValue[toneField]
  const count = badge.countField !== undefined ? safeCount(doc[badge.countField]) : undefined
  if (count === undefined) return { count: 0, tone: 'neutral' }
  return {
    count,
    tone: (badge.toneField !== undefined ? toneValue(doc[badge.toneField]) : undefined) ?? 'neutral',
  }
}

/**
 * 计算当前会话可用的工作台页签列表：
 * - 内置「产物 (N)」页签固定 order 20；
 * - 插件 workbench.panel 按 spec.order ?? 50 升序合并，label 属
 *   LocalizedText 显示元数据，按传入 locale 解析（解析为空回退 spec.id）；
 * - 每面板角标经 resolveWorkbenchPanelBadge 从 pluginDocs 提取。
 */
export function buildWorkbenchTabs(input: {
  groupedUi: Pick<GroupedUiSpecs, 'workbenchPanels'>
  /** 各插件 public doc 映射（key: `${pluginId}/${docName}`）。 */
  pluginDocs: Record<string, unknown>
  /** 当前会话产物数量（内置产物页签计数）。 */
  artifactCount: number
  /** 当前会话 ID（badge 按会话索引时使用）。 */
  conversationId: number | undefined
  /** 面板 label（LocalizedText）的解析 locale。 */
  locale: HelmxLocale
  /** 可选 Web 翻译器（未传时按 input.locale 派生）。 */
  t?: WebMessageTranslator
}): WorkbenchTab[] {
  const t = input.t ?? createWebTranslator(input.locale)
  const tabs: WorkbenchTab[] = [
    {
      id: WORKBENCH_ARTIFACTS_TAB_ID,
      label: t('conv.workbench.artifactsTab'),
      order: 20,
      count: input.artifactCount,
      tone: 'neutral',
    },
  ]
  for (const panel of input.groupedUi.workbenchPanels) {
    const badge = panel.spec.badge
    const resolved =
      badge !== undefined
        ? resolveWorkbenchPanelBadge(
            badge,
            input.pluginDocs[`${panel.pluginId}/${badge.doc}`],
            input.conversationId,
            input.locale,
          )
        : { count: 0, tone: 'neutral' as const }
    tabs.push({
      id: `plugin:${panel.pluginId}/${panel.spec.id}`,
      label: resolveLocalizedText(panel.spec.label, input.locale) || panel.spec.id,
      order: panel.spec.order ?? 50,
      count: resolved.count,
      tone: resolved.tone,
      ...(resolved.footerText !== undefined ? { footerText: resolved.footerText } : {}),
      pluginId: panel.pluginId,
      spec: panel.spec,
    })
  }
  tabs.sort((a, b) => a.order - b.order)
  return tabs
}

/** 汇总顶栏「工作台」按钮角标：总数求和；色调取最高优先级（warn > accent > neutral）。 */
export function summarizeWorkbenchBadge(tabs: ReadonlyArray<WorkbenchTab>): WorkbenchSummaryBadge {
  let totalCount = 0
  let tone: WorkbenchBadgeTone = 'neutral'
  for (const tab of tabs) {
    totalCount += tab.count
    if (tab.tone === 'warn') tone = 'warn'
    else if (tab.tone === 'accent' && tone !== 'warn') tone = 'accent'
  }
  return { totalCount, tone }
}

/** 解析当前有效激活页签：requestedTab 在列表内取之，否则回退首个可用页签。 */
export function resolveActiveWorkbenchTab(
  requestedTab: string | undefined,
  tabs: ReadonlyArray<WorkbenchTab>,
): string {
  if (requestedTab !== undefined && tabs.some((tab) => tab.id === requestedTab)) return requestedTab
  return tabs[0]?.id ?? WORKBENCH_ARTIFACTS_TAB_ID
}

/** 抽屉底部状态栏文案：拼接各面板非空 footerText。 */
export function buildWorkbenchFooter(tabs: ReadonlyArray<WorkbenchTab>): string[] {
  const parts: string[] = []
  for (const tab of tabs) {
    if (tab.footerText !== undefined && tab.footerText !== '') parts.push(tab.footerText)
  }
  return parts
}

/** 按产物类型分离正式产物（registered / upload）与系统超长输出溢出快照（spill）。 */
export interface PartitionedArtifacts {
  readonly deliverables: ReadonlyArray<ArtifactMetadata>
  readonly spills: ReadonlyArray<ArtifactMetadata>
}

export function partitionArtifactsByKind(artifacts: ReadonlyArray<ArtifactMetadata> | undefined): PartitionedArtifacts {
  if (!Array.isArray(artifacts) || artifacts.length === 0) {
    return { deliverables: [], spills: [] }
  }
  const deliverables: ArtifactMetadata[] = []
  const spills: ArtifactMetadata[] = []
  for (const artifact of artifacts) {
    if (artifact.kind === 'spill') spills.push(artifact)
    else deliverables.push(artifact)
  }
  return { deliverables, spills }
}

/** 统计当前会话中的正式交付产物数量（排除 spill 输出快照）。 */
export function countDeliverableArtifacts(artifacts: ReadonlyArray<ArtifactMetadata> | undefined): number {
  if (!Array.isArray(artifacts) || artifacts.length === 0) return 0
  let count = 0
  for (const artifact of artifacts) {
    if (artifact.kind !== 'spill') count += 1
  }
  return count
}

export function artifactKindLabel(kind: ArtifactKind, t: WebMessageTranslator): string {
  if (kind === 'registered') return t('conv.workbench.kindRegistered')
  if (kind === 'upload') return t('conv.workbench.kindUpload')
  return t('conv.workbench.kindSpill')
}

export function isImageArtifact(mimeType: string): boolean {
  return mimeType.toLowerCase().startsWith('image/')
}

export function artifactFormatLabel(
  mimeType: string,
  filename: string,
  t: WebMessageTranslator,
): string {
  const mime = mimeType.toLowerCase()
  if (mime.startsWith('image/')) return t('conv.workbench.formatImage')
  if (mime === 'application/pdf') return 'PDF'
  if (mime.includes('markdown') || filename.toLowerCase().endsWith('.md')) return 'Markdown'
  if (mime.includes('json') || filename.toLowerCase().endsWith('.json')) return 'JSON'
  if (mime.includes('csv') || filename.toLowerCase().endsWith('.csv')) return 'CSV'
  if (mime.includes('html') || /\.(html?|xhtml)$/i.test(filename)) return 'HTML'
  if (mime.includes('yaml') || /\.(ya?ml)$/i.test(filename)) return 'YAML'
  if (mime.startsWith('text/')) return t('conv.workbench.formatText')
  const dot = filename.lastIndexOf('.')
  if (dot > 0 && dot < filename.length - 1) {
    const ext = filename.slice(dot + 1).trim()
    if (ext.length > 0 && ext.length <= 6) return ext.toUpperCase()
  }
  return t('conv.workbench.formatFile')
}

/**
 * Whether the visible format label already conveys the raw MIME type: when the
 * label was derived from the MIME itself (image/*, pdf, markdown, json, csv,
 * html, yaml, text/*) the monospace MIME string is redundant clutter and is
 * hidden (the full MIME stays available on the preview modal). Extension-only
 * labels keep the MIME for disambiguation.
 */
export function artifactMimeRedundant(mimeType: string, filename: string): boolean {
  const mime = mimeType.toLowerCase()
  if (mime === '') return false
  if (mime.startsWith('image/')) return true
  if (mime === 'application/pdf') return true
  const mimeDerived = ['markdown', 'json', 'csv', 'html', 'xhtml', 'yaml']
  if (mimeDerived.some((part) => mime.includes(part))) return true
  if (mime.startsWith('text/')) return true
  // text/* style labels derived from the filename only (e.g. .md without a
  // markdown MIME) still benefit from the raw MIME next to them.
  void filename
  return false
}

export function artifactIconName(mimeType: string, kind: ArtifactKind): 'file-code' | 'file-text' | 'file' {
  if (kind === 'spill') return 'file-text'
  const mime = mimeType.toLowerCase()
  if (
    mime.includes('json')
    || mime.includes('javascript')
    || mime.includes('typescript')
    || mime.includes('html')
    || mime.includes('xml')
    || mime.includes('yaml')
  ) {
    return 'file-code'
  }
  if (mime.startsWith('text/') || mime.includes('markdown')) return 'file-text'
  return 'file'
}

export interface ResolveWorkspaceChangesTabInput {
  readonly groupedUi: Pick<GroupedUiSpecs, 'workbenchPanels'> | undefined
  readonly plugins: ReadonlyArray<PluginSummary> | undefined
  /** Active conversation summary for scope & cross-conversation verification. */
  readonly conversation?: ConversationSummary | null
  /** Optional target conversation ID passed in deep-link params (must match `conversation.id` when provided). */
  readonly targetConversationId?: number
}

/**
 * 统一发现当前会话可用的工作区变更工作台面板 Tab ID（基于协议显式声明 `purpose: 'workspace-changes'`）：
 * - 零插件 ID 硬编码，严禁凭 `spec.id`、图标、布局/宽度外观或动作名猜测能力；
 * - 面板必须显式声明 `spec.purpose === 'workspace-changes'`，且所属插件在运行时 `plugins` 快照中处于 active 状态；
 * - 若传入 `targetConversationId`，必须存在同 ID 的活跃 `conversation` 上下文；若面板声明 `spec.scope`，必须通过 `matchesUiScope` 校验；
 * - 多候选重复声明时按确定性优先级择优：宿主内置未托管插件（`managed === undefined`）优先，其次按 `spec.order ?? 50` 升序，同序保留注册先后。
 */
export function findWorkspaceChangesWorkbenchTab(
  input: ResolveWorkspaceChangesTabInput,
): string | undefined {
  const { groupedUi, plugins, conversation, targetConversationId } = input
  if (groupedUi === undefined || !Array.isArray(plugins) || plugins.length === 0) return undefined
  if (
    targetConversationId !== undefined &&
    (conversation === undefined || conversation === null || conversation.id !== targetConversationId)
  ) {
    return undefined
  }

  const pluginById = new Map<string, PluginSummary>()
  for (const plugin of plugins) {
    pluginById.set(plugin.id, plugin)
  }

  const candidates: Array<{ tabId: string; builtIn: boolean; order: number; index: number }> = []
  for (let index = 0; index < groupedUi.workbenchPanels.length; index += 1) {
    const panel = groupedUi.workbenchPanels[index]!
    if (panel.spec.purpose !== 'workspace-changes') continue
    if (panel.spec.scope !== undefined) {
      if (conversation === undefined || conversation === null || !matchesUiScope(conversation, panel.spec.scope)) {
        continue
      }
    }
    const plugin = pluginById.get(panel.pluginId)
    if (plugin === undefined || !isPluginSummaryActive(plugin)) continue
    candidates.push({
      tabId: `plugin:${panel.pluginId}/${panel.spec.id}`,
      builtIn: plugin.managed === undefined,
      order: panel.spec.order ?? 50,
      index,
    })
  }

  candidates.sort((a, b) => {
    const builtInDiff = Number(b.builtIn) - Number(a.builtIn)
    if (builtInDiff !== 0) return builtInDiff
    const orderDiff = a.order - b.order
    if (orderDiff !== 0) return orderDiff
    return a.index - b.index
  })
  return candidates[0]?.tabId
}

export type WorkbenchArtifactFilter = 'all' | 'registered' | 'upload' | 'spill'

export interface ArtifactTurnCorrelation {
  readonly turnNumber: number
  readonly entryId: string
}

export interface CorrelatedArtifactItem {
  readonly artifact: ArtifactMetadata
  readonly turn?: ArtifactTurnCorrelation
}

export interface OrganizedArtifacts {
  readonly counts: {
    readonly all: number
    readonly registered: number
    readonly upload: number
    readonly spill: number
  }
  readonly deliverables: ReadonlyArray<CorrelatedArtifactItem>
  readonly registered: ReadonlyArray<CorrelatedArtifactItem>
  readonly uploads: ReadonlyArray<CorrelatedArtifactItem>
  readonly spills: ReadonlyArray<CorrelatedArtifactItem>
}

export interface SubtaskArtifactGroup {
  readonly conversation: ConversationSummary
  readonly artifacts: ReadonlyArray<ArtifactMetadata>
}

const ARTIFACT_ID_KEY_FIELDS = ['artifactId', 'artifactRef', 'spillArtifactId'] as const
const ARTIFACT_TEXT_PATTERNS = [
  /\[Artifact\]\s+id=([A-Za-z0-9][A-Za-z0-9._:-]{0,127})/g,
  /artifact:\/\/([A-Za-z0-9][A-Za-z0-9._:-]{0,127})/g,
  /\bartifact:([A-Za-z0-9][A-Za-z0-9._:-]{0,127})/g,
  /\b(art_[A-Za-z0-9_-]{1,127})\b/g,
] as const

function collectArtifactIdsFromUnknown(
  value: unknown,
  found: Set<string>,
  depth: number,
): void {
  if (depth > 6 || value === null || value === undefined) return
  if (typeof value === 'string') {
    if (value === '') return
    for (const pattern of ARTIFACT_TEXT_PATTERNS) {
      pattern.lastIndex = 0
      let match: RegExpExecArray | null
      while ((match = pattern.exec(value)) !== null) {
        const id = match[1]?.trim()
        if (id) found.add(id)
      }
    }
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectArtifactIdsFromUnknown(item, found, depth + 1)
    }
    return
  }
  if (!isStringRecord(value)) return
  for (const field of ARTIFACT_ID_KEY_FIELDS) {
    const raw = value[field]
    if (typeof raw === 'string' && raw.trim() !== '') {
      found.add(raw.trim())
    }
  }
  for (const nested of Object.values(value)) {
    collectArtifactIdsFromUnknown(nested, found, depth + 1)
  }
}

/**
 * Correlate conversation artifacts to the 1-based turn index and timeline entry ID
 * where they were uploaded, produced, or spilled. Rewound entries are ignored.
 */
export function buildArtifactTurnCorrelationMap(
  entries: ReadonlyArray<ConversationEntry> | undefined,
): Map<string, ArtifactTurnCorrelation> {
  const map = new Map<string, ArtifactTurnCorrelation>()
  if (!Array.isArray(entries) || entries.length === 0) return map
  const activeEntries = filterRewoundEntries(entries)
  let turnNumber = 0
  let currentTurnEntryId: string | undefined

  for (const entry of activeEntries) {
    if (entry.kind === 'helmx.input') {
      turnNumber += 1
      currentTurnEntryId = entry.id
    } else if (turnNumber === 0) {
      turnNumber = 1
      currentTurnEntryId = entry.id
    }

    const foundIds = new Set<string>()
    collectArtifactIdsFromUnknown(entry.data, foundIds, 0)
    collectArtifactIdsFromUnknown(entry.model, foundIds, 0)

    const targetEntryId = currentTurnEntryId ?? entry.id
    for (const artifactId of foundIds) {
      if (!map.has(artifactId)) {
        map.set(artifactId, { turnNumber, entryId: targetEntryId })
      }
    }
  }
  return map
}

function matchesArtifactQuery(artifact: ArtifactMetadata, normalizedQuery: string): boolean {
  if (normalizedQuery === '') return true
  return (
    artifact.name.toLowerCase().includes(normalizedQuery)
    || artifact.mimeType.toLowerCase().includes(normalizedQuery)
    || artifact.id.toLowerCase().includes(normalizedQuery)
    || artifact.kind.toLowerCase().includes(normalizedQuery)
  )
}

/**
 * Partition, correlate, filter, and search conversation artifacts for the Workbench UI.
 */
export function organizeConversationArtifacts(input: {
  readonly artifacts: ReadonlyArray<ArtifactMetadata> | undefined
  readonly entries?: ReadonlyArray<ConversationEntry>
  readonly filter?: WorkbenchArtifactFilter
  readonly query?: string
}): OrganizedArtifacts {
  const list = Array.isArray(input.artifacts) ? input.artifacts : []
  const filter = input.filter ?? 'all'
  const normalizedQuery = (input.query ?? '').trim().toLowerCase()
  const turnMap = buildArtifactTurnCorrelationMap(input.entries)

  let registeredCount = 0
  let uploadCount = 0
  let spillCount = 0
  const deliverables: CorrelatedArtifactItem[] = []
  const registered: CorrelatedArtifactItem[] = []
  const uploads: CorrelatedArtifactItem[] = []
  const spills: CorrelatedArtifactItem[] = []

  for (const artifact of list) {
    if (artifact.kind === 'registered') registeredCount += 1
    else if (artifact.kind === 'upload') uploadCount += 1
    else spillCount += 1

    if (filter !== 'all' && artifact.kind !== filter) continue
    if (!matchesArtifactQuery(artifact, normalizedQuery)) continue

    const turn = turnMap.get(artifact.id)
    const item: CorrelatedArtifactItem = turn !== undefined ? { artifact, turn } : { artifact }
    if (artifact.kind === 'spill') {
      spills.push(item)
    } else {
      deliverables.push(item)
      if (artifact.kind === 'registered') registered.push(item)
      else uploads.push(item)
    }
  }

  return {
    counts: {
      all: list.length,
      registered: registeredCount,
      upload: uploadCount,
      spill: spillCount,
    },
    deliverables,
    registered,
    uploads,
    spills,
  }
}

/**
 * Collect already-loaded artifacts belonging to descendant (subtask) conversations
 * rooted at `rootConversationId` (cycle-safe BFS over known summaries).
 */
export function collectRelatedSubtaskArtifacts(input: {
  readonly rootConversationId: number | undefined
  readonly conversations: ReadonlyArray<ConversationSummary>
  readonly artifactsByConversation: Readonly<Record<number, ArtifactMetadata[] | undefined>>
}): SubtaskArtifactGroup[] {
  if (input.rootConversationId === undefined) return []
  const byParent = new Map<number, ConversationSummary[]>()
  for (const conv of input.conversations) {
    if (conv.parentConversationId === undefined) continue
    const list = byParent.get(conv.parentConversationId) ?? []
    list.push(conv)
    byParent.set(conv.parentConversationId, list)
  }
  const visited = new Set<number>([input.rootConversationId])
  const queue: ConversationSummary[] = [...(byParent.get(input.rootConversationId) ?? [])]
  const groups: SubtaskArtifactGroup[] = []

  while (queue.length > 0 && visited.size < 64) {
    const child = queue.shift()!
    if (visited.has(child.id)) continue
    visited.add(child.id)
    const childArtifacts = input.artifactsByConversation[child.id]
    if (Array.isArray(childArtifacts) && childArtifacts.length > 0) {
      groups.push({ conversation: child, artifacts: childArtifacts })
    }
    const nested = byParent.get(child.id)
    if (nested !== undefined) {
      for (const grandChild of nested) {
        if (!visited.has(grandChild.id)) queue.push(grandChild)
      }
    }
  }
  return groups
}
=======
    candidates.push({
      tabId: `plugin:${panel.pluginId}/${panel.spec.id}`,
      builtIn: plugin.managed === undefined,
      order: panel.spec.order ?? 50,
      index,
    })
  }

  candidates.sort((a, b) => {
    const builtInDiff = Number(b.builtIn) - Number(a.builtIn)
    if (builtInDiff !== 0) return builtInDiff
    const orderDiff = a.order - b.order
    if (orderDiff !== 0) return orderDiff
    return a.index - b.index
  })
  return candidates[0]?.tabId
}
>>>>>>> c33ab3844e5302cce7e25890be0a71561996ee46
