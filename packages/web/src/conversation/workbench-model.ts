/** Pure workbench tab, badge, artifact organization, and workspace-changes discovery logic. */
import {
  isJsonObject, DEFAULT_HELMX_LOCALE, isPlainObject, isPluginSummaryActive, parseLocalizedText, resolveLocalizedText,
  type ArtifactKind, type PublicArtifactMetadata, type ConversationEntry, type ConversationSummary,
  type HelmxLocale, type PluginSummary, type WorkbenchPanelBadgeSpec, type WorkbenchPanelSpec,
} from '@helmx/protocol/browser'
import { createWebTranslator, type WebMessageTranslator } from '../i18n/catalog.js'
import { matchesUiScope, type GroupedUiSpecs } from '../lib/types.js'
import { filterRewoundEntries } from './timeline-entries.js'
import { parseInputAttachments } from './timeline-input.js'

export type WorkbenchBadgeTone = 'warn' | 'accent' | 'neutral'
export type WorkbenchArtifactFilter = 'all' | 'registered' | 'upload' | 'spill'
export const WORKBENCH_ARTIFACTS_TAB_ID = 'artifacts'

export interface WorkbenchTab {
  id: string; label: string; order: number; count: number; tone: WorkbenchBadgeTone
  footerText?: string; pluginId?: string; spec?: WorkbenchPanelSpec
}
export interface PartitionedArtifacts { readonly deliverables: ReadonlyArray<PublicArtifactMetadata>; readonly spills: ReadonlyArray<PublicArtifactMetadata> }
export interface ArtifactTurnCorrelation { readonly turnNumber: number; readonly entryId: number }
export interface CorrelatedArtifactItem { readonly artifact: PublicArtifactMetadata; readonly turn?: ArtifactTurnCorrelation }
export interface OrganizedArtifacts {
  readonly counts: { readonly all: number; readonly registered: number; readonly upload: number; readonly spill: number }
  readonly deliverables: ReadonlyArray<CorrelatedArtifactItem>
  readonly registered: ReadonlyArray<CorrelatedArtifactItem>
  readonly uploads: ReadonlyArray<CorrelatedArtifactItem>
  readonly spills: ReadonlyArray<CorrelatedArtifactItem>
}
export interface SubtaskArtifactGroup { readonly conversation: ConversationSummary; readonly artifacts: ReadonlyArray<PublicArtifactMetadata> }
export interface ResolveWorkspaceChangesTabInput {
  readonly groupedUi: Pick<GroupedUiSpecs, 'workbenchPanels'> | undefined
  readonly plugins: ReadonlyArray<PluginSummary> | undefined
  readonly conversation?: ConversationSummary | null
  readonly targetConversationId?: number
}

const toneValue = (tone: unknown): WorkbenchBadgeTone | undefined => (tone === 'warn' || tone === 'accent' || tone === 'neutral' ? tone : undefined)
const safeCount = (v: unknown): number | undefined => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : undefined)

export function resolveWorkbenchPanelBadge(
  badge: WorkbenchPanelBadgeSpec | undefined, docValue: unknown, conversationId: number | undefined, locale: HelmxLocale = DEFAULT_HELMX_LOCALE,
): { count: number; tone: WorkbenchBadgeTone; footerText?: string } {
  if (badge === undefined || !isJsonObject(docValue)) return { count: 0, tone: 'neutral' }
  if (badge.byConversationField !== undefined && conversationId !== undefined) {
    const byConv = docValue[badge.byConversationField]
    const entry = isJsonObject(byConv) ? byConv[String(conversationId)] : undefined
    if (isJsonObject(entry)) {
      const count = safeCount(entry['count'])
      if (count !== undefined) {
        const parsed = parseLocalizedText(entry['footerText'])
        const footerText = parsed !== undefined ? resolveLocalizedText(parsed, locale).trim() || undefined : undefined
        return { count, tone: toneValue(entry['tone']) ?? 'neutral', ...(footerText !== undefined ? { footerText } : {}) }
      }
    }
  }
  const count = badge.countField !== undefined ? safeCount(docValue[badge.countField]) : undefined
  if (count === undefined) return { count: 0, tone: 'neutral' }
  return { count, tone: (badge.toneField !== undefined ? toneValue(docValue[badge.toneField]) : undefined) ?? 'neutral' }
}

export function workbenchConversationMap(doc: unknown, field: string) {
  const map = isPlainObject(doc) ? doc[field] : undefined
  return isPlainObject(map) ? map : undefined
}

export function isWorkbenchPanelVisible(
  { pluginId, spec }: GroupedUiSpecs['workbenchPanels'][number], conversationId: number | undefined, docs: Readonly<Record<string, unknown>>,
): boolean {
  if (!spec.visibleFor) return true
  const map = workbenchConversationMap(docs[`${pluginId}/${spec.visibleFor.doc}`], spec.visibleFor.byConversationField)
  return conversationId !== undefined && map !== undefined && Object.hasOwn(map, conversationId)
}

export function buildWorkbenchTabs(input: {
  groupedUi: Pick<GroupedUiSpecs, 'workbenchPanels'>; pluginDocs: Record<string, unknown>
  artifactCount: number; conversationId: number | undefined; locale: HelmxLocale; t?: WebMessageTranslator
}): WorkbenchTab[] {
  const t = input.t ?? createWebTranslator(input.locale)
  const tabs: WorkbenchTab[] = [{ id: WORKBENCH_ARTIFACTS_TAB_ID, label: t('conv.workbench.artifactsTab'), order: 20, count: input.artifactCount, tone: 'neutral' }]
  for (const panel of input.groupedUi.workbenchPanels) {
    const badge = panel.spec.badge
    const resolved = badge !== undefined
      ? resolveWorkbenchPanelBadge(badge, input.pluginDocs[`${panel.pluginId}/${badge.doc}`], input.conversationId, input.locale)
      : { count: 0, tone: 'neutral' as const }
    tabs.push({
      id: `plugin:${panel.pluginId}/${panel.spec.id}`,
      label: resolveLocalizedText(panel.spec.label, input.locale) || panel.spec.id,
      order: panel.spec.order ?? 50, count: resolved.count, tone: resolved.tone,
      ...(resolved.footerText !== undefined ? { footerText: resolved.footerText } : {}),
      pluginId: panel.pluginId, spec: panel.spec,
    })
  }
  return tabs.sort((a, b) => a.order - b.order)
}

/** Each panel's own number, e.g. `Changes 4 · Tasks 2`; panels without a count are omitted. */
export function describeWorkbenchPanels(tabs: ReadonlyArray<WorkbenchTab>, separator = ' · '): string {
  return tabs.filter((tab) => tab.count > 0).map((tab) => `${tab.label} ${tab.count}`).join(separator)
}

export const resolveActiveWorkbenchTab = (requestedTab: string | undefined, tabs: ReadonlyArray<WorkbenchTab>): string =>
  requestedTab !== undefined && tabs.some((tab) => tab.id === requestedTab) ? requestedTab : (tabs[0]?.id ?? WORKBENCH_ARTIFACTS_TAB_ID)

export const buildWorkbenchFooter = (tabs: ReadonlyArray<WorkbenchTab>): string[] =>
  tabs.map((tab) => tab.footerText).filter((f): f is string => typeof f === 'string' && f !== '')

export function partitionArtifactsByKind(artifacts: ReadonlyArray<PublicArtifactMetadata> | undefined): PartitionedArtifacts {
  if (!Array.isArray(artifacts) || artifacts.length === 0) return { deliverables: [], spills: [] }
  const deliverables: PublicArtifactMetadata[] = [], spills: PublicArtifactMetadata[] = []
  for (const a of artifacts) (a.kind === 'spill' ? spills : deliverables).push(a)
  return { deliverables, spills }
}

export const countDeliverableArtifacts = (artifacts: ReadonlyArray<PublicArtifactMetadata> | undefined): number =>
  Array.isArray(artifacts) ? artifacts.reduce((n, a) => n + (a.kind !== 'spill' ? 1 : 0), 0) : 0

export const artifactKindLabel = (kind: ArtifactKind, t: WebMessageTranslator): string =>
  t(kind === 'registered' ? 'conv.workbench.kindRegistered' : kind === 'upload' ? 'conv.workbench.kindUpload' : 'conv.workbench.kindSpill')

export const isImageArtifact = (mimeType: string): boolean => mimeType.toLowerCase().startsWith('image/')

export function artifactFormatLabel(mimeType: string, filename: string, t: WebMessageTranslator): string {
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
  return t('common.file')
}

export function artifactMimeRedundant(mimeType: string, _filename: string): boolean {
  const mime = mimeType.toLowerCase()
  return mime !== '' && (mime.startsWith('image/') || mime === 'application/pdf' || mime.startsWith('text/') ||
    ['markdown', 'json', 'csv', 'html', 'xhtml', 'yaml'].some((p) => mime.includes(p)))
}

export function artifactIconName(mimeType: string, kind: ArtifactKind): 'file-code' | 'file-text' | 'file' {
  if (kind === 'spill') return 'file-text'
  const mime = mimeType.toLowerCase()
  if (['json', 'javascript', 'typescript', 'html', 'xml', 'yaml'].some((p) => mime.includes(p))) return 'file-code'
  return mime.startsWith('text/') || mime.includes('markdown') ? 'file-text' : 'file'
}

export function findWorkspaceChangesWorkbenchTab({ groupedUi, plugins, conversation, targetConversationId }: ResolveWorkspaceChangesTabInput): string | undefined {
  if (!groupedUi || !Array.isArray(plugins) || plugins.length === 0) return undefined
  if (targetConversationId !== undefined && (!conversation || conversation.id !== targetConversationId)) return undefined
  const pluginById = new Map(plugins.map((p) => [p.id, p]))
  const candidates: Array<{ tabId: string; builtIn: boolean; order: number; index: number }> = []
  groupedUi.workbenchPanels.forEach((panel, index) => {
    if (panel.spec.purpose !== 'workspace-changes') return
    if (panel.spec.scope !== undefined && (!conversation || !matchesUiScope(conversation, panel.spec.scope))) return
    const plugin = pluginById.get(panel.pluginId)
    if (plugin === undefined || !isPluginSummaryActive(plugin)) return
    candidates.push({ tabId: `plugin:${panel.pluginId}/${panel.spec.id}`, builtIn: plugin.managed === undefined, order: panel.spec.order ?? 50, index })
  })
  candidates.sort((a, b) => (Number(b.builtIn) - Number(a.builtIn)) || (a.order - b.order) || (a.index - b.index))
  return candidates[0]?.tabId
}

const ARTIFACT_ID_KEY_FIELDS = ['artifactId', 'artifactRef', 'spillArtifactId'] as const
const ARTIFACT_TEXT_PATTERNS = [
  /\[Artifact\]\s+id=([A-Za-z0-9][A-Za-z0-9._:-]{0,127})/g,
  /artifact:\/\/([A-Za-z0-9][A-Za-z0-9._:-]{0,127})/g,
  /\bartifact:([A-Za-z0-9][A-Za-z0-9._:-]{0,127})/g,
  /\b(art_[A-Za-z0-9_-]{1,127})\b/g,
] as const

function collectArtifactIds(value: unknown, found: Set<string>, depth: number): void {
  if (depth > 6 || value == null) return
  if (typeof value === 'string') {
    if (value === '') return
    for (const p of ARTIFACT_TEXT_PATTERNS) {
      p.lastIndex = 0
      let m: RegExpExecArray | null
      while ((m = p.exec(value)) !== null) if (m[1]?.trim()) found.add(m[1].trim())
    }
    return
  }
  if (Array.isArray(value)) { for (const item of value) collectArtifactIds(item, found, depth + 1); return }
  if (!isJsonObject(value)) return
  for (const field of ARTIFACT_ID_KEY_FIELDS) {
    const raw = value[field]
    if (typeof raw === 'string' && raw.trim() !== '') found.add(raw.trim())
  }
  for (const nested of Object.values(value)) collectArtifactIds(nested, found, depth + 1)
}

export function buildArtifactTurnCorrelationMap(entries: ReadonlyArray<ConversationEntry> | undefined): Map<string, ArtifactTurnCorrelation> {
  const map = new Map<string, ArtifactTurnCorrelation>()
  if (!Array.isArray(entries) || entries.length === 0) return map
  let turnNumber = 0
  for (const entry of filterRewoundEntries(entries)) {
    const found = new Set<string>()
    if (entry.kind === 'helmx.input') {
      turnNumber++
      for (const attachment of parseInputAttachments(isJsonObject(entry.data) ? entry.data.attachments : undefined)) found.add(attachment.id)
    } else if (turnNumber === 0) turnNumber = 1
    collectArtifactIds(entry.data, found, 0)
    collectArtifactIds(entry.model, found, 0)
    for (const id of found) if (!map.has(id)) map.set(id, { turnNumber, entryId: entry.id })
  }
  return map
}

export function organizeConversationArtifacts(input: {
  readonly artifacts: ReadonlyArray<PublicArtifactMetadata> | undefined; readonly entries?: ReadonlyArray<ConversationEntry>
  readonly filter?: WorkbenchArtifactFilter; readonly query?: string
}): OrganizedArtifacts {
  const list = Array.isArray(input.artifacts) ? input.artifacts : []
  const filter = input.filter ?? 'all'
  const q = (input.query ?? '').trim().toLowerCase()
  const turnMap = buildArtifactTurnCorrelationMap(input.entries)
  let registeredCount = 0, uploadCount = 0, spillCount = 0
  const deliverables: CorrelatedArtifactItem[] = [], registered: CorrelatedArtifactItem[] = [], uploads: CorrelatedArtifactItem[] = [], spills: CorrelatedArtifactItem[] = []
  for (const artifact of list) {
    if (artifact.kind === 'registered') registeredCount++
    else if (artifact.kind === 'upload') uploadCount++
    else spillCount++
    if (filter !== 'all' && artifact.kind !== filter) continue
    if (q !== '' && ![artifact.name, artifact.mimeType, artifact.id, artifact.kind].some((s) => s.toLowerCase().includes(q))) continue
    const turn = turnMap.get(artifact.id)
    const item: CorrelatedArtifactItem = turn !== undefined ? { artifact, turn } : { artifact }
    if (artifact.kind === 'spill') spills.push(item)
    else { deliverables.push(item); (artifact.kind === 'registered' ? registered : uploads).push(item) }
  }
  return { counts: { all: list.length, registered: registeredCount, upload: uploadCount, spill: spillCount }, deliverables, registered, uploads, spills }
}

export function collectRelatedSubtaskArtifacts({ rootConversationId, conversations, artifactsByConversation }: {
  readonly rootConversationId: number | undefined; readonly conversations: ReadonlyArray<ConversationSummary>
  readonly artifactsByConversation: Readonly<Record<number, PublicArtifactMetadata[] | undefined>>
}): SubtaskArtifactGroup[] {
  if (rootConversationId === undefined) return []
  const byParent = new Map<number, ConversationSummary[]>()
  for (const c of conversations) {
    if (c.parentConversationId === undefined) continue
    const list = byParent.get(c.parentConversationId) ?? []
    list.push(c); byParent.set(c.parentConversationId, list)
  }
  const visited = new Set<number>([rootConversationId])
  const queue = [...(byParent.get(rootConversationId) ?? [])]
  const groups: SubtaskArtifactGroup[] = []
  while (queue.length > 0 && visited.size < 64) {
    const child = queue.shift()!
    if (visited.has(child.id)) continue
    visited.add(child.id)
    const childArts = artifactsByConversation[child.id]
    if (Array.isArray(childArts) && childArts.length > 0) groups.push({ conversation: child, artifacts: childArts })
    for (const gc of byParent.get(child.id) ?? []) if (!visited.has(gc.id)) queue.push(gc)
  }
  return groups
}
