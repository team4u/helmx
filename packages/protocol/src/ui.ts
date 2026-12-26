/** Frontend UI extension contracts, surface registry (`UI_SURFACES`), and shared SDK export lists (browser-safe). */
import type { ModelCatalog, ModelCatalogEntry, Profile } from './assets.js'
import type { ContextReference } from './context-reference.js'
import type { ConversationAttachmentRef, ConversationEntry, ConversationScope, ConversationSummary, ToolResultTruncation, WhenBusy } from './conversation.js'
import type { NotificationEvent } from './events.js'
import type { NodeInfo } from './env-rpc.js'
import type { HelmxLocale, LocaleTranslator, LocalizedText } from './locale.js'
import type { PluginSummary } from './plugin-dto.js'
import { isOmniboxSurfaceKind, type OmniboxSurfaceKind } from './search.js'
import { isReservedPluginCommandShortcut, parsePluginCommandShortcut } from './shortcut.js'
import { isPlainObject } from './utils.js'

/** 人工归档 tag（Web 宿主命名空间标记，不参与插件 sidebar.section 规则）。 */
export const ARCHIVED_TAG = 'helmx:archived'

/** 会话是否已人工归档。 */
export function isConversationArchived(conv: Pick<ConversationSummary, 'tags'>): boolean {
  return conv.tags.includes(ARCHIVED_TAG)
}

export const UI_CLIENT_REF_FIELDS = ['client', 'detailClient'] as const

export const PLUGIN_CLIENT_CSS_EXPORT = '__helmxClientCss' as const

export interface ClientComponentRef {
  module: string
  export: string
}

export interface UiSpecBase {
  id: string
  title?: LocalizedText
  client?: ClientComponentRef
  scope?: ConversationScope
}

export const SIDEBAR_BADGE_TONES = ['error', 'warn', 'accent', 'ok', 'neutral'] as const
export type SidebarBadgeTone = (typeof SIDEBAR_BADGE_TONES)[number]

export interface SidebarItemBadgeSpec {
  doc: string
  countField: string
  toneField?: string
  dotField?: string
  summaryField?: string
}

export const SIDEBAR_ITEM_BADGE_FIELDS = [
  'doc', 'countField', 'toneField', 'dotField', 'summaryField',
] as const satisfies readonly (keyof SidebarItemBadgeSpec)[]
export type SidebarItemBadgeField = (typeof SIDEBAR_ITEM_BADGE_FIELDS)[number]

type _AssertAllSidebarBadgeFieldsListed = Exclude<keyof SidebarItemBadgeSpec, SidebarItemBadgeField> extends never ? true : never
const _assertAllSidebarBadgeFieldsListed: _AssertAllSidebarBadgeFieldsListed = true
void _assertAllSidebarBadgeFieldsListed

export interface SidebarItemSpec extends UiSpecBase {
  label: LocalizedText
  icon?: string
  target?: string
  order?: number
  badge?: SidebarItemBadgeSpec
  /** Public grouping directory. groupParam selects the group on the sidebar item's screen. */
  conversationGroups?: {
    doc: string
    /** Public durable sessionDoc. Presence of a row denotes membership. Delete it on detach. */
    membershipDoc?: string
    label: LocalizedText
    groupParam: string
    /** Explicit homepage and management destinations on the same screen. */
    homeParams?: Record<string, string>
    links?: Array<{ label: LocalizedText; icon: string; params: Record<string, string> }>
  }
  quickEntry?: boolean
}

export const WORKSPACE_TAB_STATUS_TONES = ['working', 'background', 'blocked', 'done', 'failed', 'aborted', 'pending', 'idle'] as const
export type WorkspaceTabStatusTone = (typeof WORKSPACE_TAB_STATUS_TONES)[number]

export interface ScreenActivityItem {
  id: string
  title?: LocalizedText
  subtitle?: LocalizedText
  icon?: string
  statusTone?: WorkspaceTabStatusTone | null
  statusLabel?: LocalizedText
  params?: Record<string, string>
}

export type WorkspaceTabStatusItem = ScreenActivityItem

export const SCREEN_ACTIVITY_MARK_READ_TONES = ['done', 'failed'] as const
export type ScreenActivityMarkReadTone = (typeof SCREEN_ACTIVITY_MARK_READ_TONES)[number]

export interface ScreenActivityMarkReadSpec {
  actionId: string
  itemIdParam?: string
  tones?: ScreenActivityMarkReadTone[]
}

export interface ScreenActivitySpec {
  doc: string
  itemsField?: string
  itemParam?: string
  defaultParams?: Record<string, string>
  quietNotify?: boolean
  markRead?: ScreenActivityMarkReadSpec
}

export interface ScreenWorkspaceTabItemStatusSpec {
  doc: string
  itemsField?: string
  keyParam?: string
  pruneMissing?: boolean
  markRead?: ScreenActivityMarkReadSpec
}

export interface ScreenWorkspaceTabsSpec {
  keyParams: string[]
  requiredKeyParams?: string[]
  itemIcon?: string
  titleParam?: string
  itemStatus?: ScreenWorkspaceTabItemStatusSpec
}

/** A read-only activity view exported by the same client module as the screen. */
export interface ScreenActivityPreviewSpec {
  export: string
  /** Only offer the preview on screen targets carrying this item parameter. */
  screenParam: string
  /** Also offer the preview for this plugin-owned workbench panel. */
  workbenchPanel?: string
}

export interface ScreenActivityPreviewProps {
  surface: 'screen' | 'workbench'
  params?: Readonly<Record<string, string>>
}

export interface ScreenSpec extends UiSpecBase {
  label: LocalizedText
  icon?: string
  description?: LocalizedText
  keywords?: string[]
  workspaceTabs?: ScreenWorkspaceTabsSpec
  activity?: ScreenActivitySpec
  activityPreview?: ScreenActivityPreviewSpec
}

export interface TimelineRendererSpec extends UiSpecBase {
  priority?: number
  kinds?: string[]
  matchMeta?: { renderer: string }
  coalesceAdjacent?: boolean
}

export interface MarkdownCodeBlockSpec extends UiSpecBase {
  languages: string[]
  priority?: number
  client: ClientComponentRef
}

export interface MarkdownCodeBlockProps {
  language: string
  code: string
  conversationId?: number
  chrome?: 'standalone' | 'embedded'
  readOnlyPreview?: boolean
  /** 该代码块仍处于生成中（所属 Markdown 流式输出且围栏尚未闭合）；渲染器必须禁止一切真实与本地交互。 */
  streaming?: boolean
  /** 所属输出已停止（中止/失败）但围栏从未闭合；渲染器须保留源码并与「仍在生成」区分展示。 */
  interrupted?: boolean
}

export const TOOL_VIEW_PLACEMENTS = ['process', 'answer', 'after-answer'] as const

export interface ToolViewSpec extends UiSpecBase {
  priority?: number
  toolNames: string[]
  /** Plugin-local action ID. Also match its execution via action tools and the mcp__helmx__ aliases of toolNames. */
  actionId?: string
  replaceRow?: boolean
  foldable?: boolean
  /** Top-level public text field of presentationMeta. A successful update with no text clears the previous progress. */
  progressField?: string
  /** Adjacent standalone views sharing this plugin-local ID form a single expandable group. */
  batch?: { id: string; title: LocalizedText; icon: string }
  /**
   * Defaults to 'process'. On success, 'answer' interleaves with reply text in generation order
   * and 'after-answer' places follow-up actions after all reply content. Both require a client,
   * replaceRow: true and a non-foldable row. Pending and failed calls stay in the process.
   */
  placement?: (typeof TOOL_VIEW_PLACEMENTS)[number]
  /** Optional content inside the host-owned tool detail dialog. */
  detailClient?: ClientComponentRef
}

export interface ComposerCompletionItem {
  id: string
  label: string
  insertText: string
  hint?: string
  icon?: string
  reference?: ContextReference
}

export interface ComposerCompletionQuery {
  query: string
  conversationId?: number
  profileId?: string
}

export interface ComposerCompletionResult {
  items: ComposerCompletionItem[]
}

export const COMPOSER_COMPLETER_TRIGGERS = ['@', '#', ':'] as const
export type ComposerCompleterTrigger = (typeof COMPOSER_COMPLETER_TRIGGERS)[number]

export const COMPOSER_COMPLETER_DOC_KINDS = ['doc', 'sessionDoc'] as const
export type ComposerCompleterDocKind = (typeof COMPOSER_COMPLETER_DOC_KINDS)[number]

export type ComposerCompletionSource =
  | { kind: 'action'; actionId: string; actionPluginId?: string }
  | { kind: ComposerCompleterDocKind; name: string; itemsField: string }

export const COMPOSER_COMPLETER_PURPOSES = ['workspace-files'] as const
export type ComposerCompleterPurpose = (typeof COMPOSER_COMPLETER_PURPOSES)[number]

export interface ComposerCompleterSpec extends Omit<UiSpecBase, 'client'> {
  label: LocalizedText
  icon?: string
  trigger: ComposerCompleterTrigger
  priority?: number
  source: ComposerCompletionSource
  purpose?: ComposerCompleterPurpose
}

export interface WorkbenchPanelBadgeSpec {
  doc: string
  countField?: string
  toneField?: string
  byConversationField?: string
}

export const WORKBENCH_PANEL_BADGE_FIELDS = [
  'doc', 'countField', 'toneField', 'byConversationField',
] as const satisfies readonly (keyof WorkbenchPanelBadgeSpec)[]
export type WorkbenchPanelBadgeField = (typeof WORKBENCH_PANEL_BADGE_FIELDS)[number]

type _AssertAllWorkbenchBadgeFieldsListed = Exclude<keyof WorkbenchPanelBadgeSpec, WorkbenchPanelBadgeField> extends never ? true : never
const _assertAllWorkbenchBadgeFieldsListed: _AssertAllWorkbenchBadgeFieldsListed = true
void _assertAllWorkbenchBadgeFieldsListed

export const WORKBENCH_PANEL_LAYOUTS = ['padded', 'full-bleed'] as const
export type WorkbenchPanelLayout = (typeof WORKBENCH_PANEL_LAYOUTS)[number]

export const WORKBENCH_PANEL_WIDTHS = ['compact', 'wide'] as const
export type WorkbenchPanelWidth = (typeof WORKBENCH_PANEL_WIDTHS)[number]

export const WORKBENCH_PANEL_PURPOSES = ['workspace-changes'] as const
export type WorkbenchPanelPurpose = (typeof WORKBENCH_PANEL_PURPOSES)[number]

export interface WorkbenchPanelSpec extends UiSpecBase {
  label: LocalizedText
  icon?: string
  order?: number
  layout?: WorkbenchPanelLayout
  preferredWidth?: WorkbenchPanelWidth
  purpose?: WorkbenchPanelPurpose
  badge?: WorkbenchPanelBadgeSpec
  /** Only offer the panel when this conversation has an entry in the public document. */
  visibleFor?: { doc: string; byConversationField: string }
}

export interface CommandSpec extends UiSpecBase {
  title: LocalizedText
  icon?: string
  slash?: string
  acceptsArgs?: boolean
  argField?: string
  description?: LocalizedText
  shortcut?: string
  actionId?: string
  actionPluginId?: string
  input?: Record<string, unknown>
  target?: string
  keywords?: string[]
  surfaces?: OmniboxSurfaceKind[]
  screenIds?: string[]
  /** Offer this global screen navigation command in the mobile New sheet. */
  create?: true
  /** Short visible label in the mobile New sheet. The command title still names the action. */
  createLabel?: LocalizedText
  /**
   * The command is implemented by the plugin client (e.g. a confirmation dialog via `useComposerCommand` /
   * `usePluginCommand`). Hosts list and route it like any bound command but never fall back to `actionId`
   * when no local handler is registered; they fail explicitly instead, so a client-gated write action
   * cannot run unattended while the client is missing, still loading, or broken.
   */
  requiresClient?: true
}

export interface SettingsPanelSpec extends UiSpecBase {
  label: LocalizedText
  order?: number
  description?: LocalizedText
  keywords?: string[]
}

export type ConversationTracking = 'open' | 'resolved'
export interface ConversationTrackingDoc {
  byConversation: Record<number, ConversationTracking>
  /** Open follow-ups needing attention while idle. null denotes an unscoped request. */
  attentionScopes?: Record<number, (DraftScope | null)[]>
}

export interface PluginSlotContributionSpec extends UiSpecBase {
  target: string
  /** OVERVIEW_CARD_META_SLOT only. Names a public ConversationTrackingDoc for overview and sidebar grouping. */
  trackingDoc?: string
  client: ClientComponentRef
  order?: number
  priority?: number
}

export const PROFILE_DETAIL_SECTION_SLOT = 'builtin:profile/detail-section' as const
export const MODEL_PROVIDER_DETAIL_SECTION_SLOT = 'builtin:model/provider-detail-section' as const
export const NODE_DETAIL_SECTION_SLOT = 'builtin:node/detail-section' as const
export const COMPOSER_STATUS_SLOT = 'builtin:composer/status' as const
export const COMPOSER_TOOLBAR_SLOT = 'builtin:composer/toolbar' as const
export const COMPOSER_MENU_SLOT = 'builtin:composer/menu' as const
export const COMPOSER_DOCK_SLOT = 'builtin:composer/dock' as const
export const CONVERSATION_HEADER_SLOT = 'builtin:conversation/header' as const
export const CONVERSATION_THREADS_SLOT = 'builtin:conversation/threads' as const
export const CONVERSATION_SELECTION_SLOT = 'builtin:conversation/selection' as const
export const OVERVIEW_CARD_META_SLOT = 'builtin:overview/card-meta' as const
export const PREVIEW_TOOLBAR_SLOT = 'builtin:preview/toolbar' as const

export const HOST_SLOT_TARGETS = [
  PROFILE_DETAIL_SECTION_SLOT, MODEL_PROVIDER_DETAIL_SECTION_SLOT, NODE_DETAIL_SECTION_SLOT,
  COMPOSER_STATUS_SLOT, COMPOSER_TOOLBAR_SLOT, COMPOSER_MENU_SLOT,
  COMPOSER_DOCK_SLOT, CONVERSATION_HEADER_SLOT, CONVERSATION_THREADS_SLOT, CONVERSATION_SELECTION_SLOT, OVERVIEW_CARD_META_SLOT, PREVIEW_TOOLBAR_SLOT,
] as const
export type HostSlotTarget = (typeof HOST_SLOT_TARGETS)[number]

export interface HostSlotCatalogEntry {
  readonly target: HostSlotTarget
  readonly ownerPluginId: string
  readonly slotName: string
  readonly mode: 'list' | 'single'
  readonly propsType: string
  readonly conversationContext: 'none' | 'optional' | 'required'
  readonly description: string
}

const hostSlot = <T extends HostSlotTarget>(
  target: T, ownerPluginId: string, slotName: string, propsType: string,
  conversationContext: 'none' | 'optional' | 'required', description: string,
) => Object.freeze({ target, ownerPluginId, slotName, mode: 'list' as const, propsType, conversationContext, description })

export const HOST_SLOT_CATALOG = Object.freeze([
  hostSlot(PROFILE_DETAIL_SECTION_SLOT, 'builtin:profile', 'detail-section', 'ProfileDetailSlotProps', 'none', 'Profile detail dialog extension section'),
  hostSlot(MODEL_PROVIDER_DETAIL_SECTION_SLOT, 'builtin:model', 'provider-detail-section', 'ModelProviderDetailSlotProps', 'none', 'Model provider detail dialog extension section'),
  hostSlot(NODE_DETAIL_SECTION_SLOT, 'builtin:node', 'detail-section', 'NodeDetailSlotProps', 'none', 'Existing node detail dialog extension section'),
  hostSlot(COMPOSER_STATUS_SLOT, 'builtin:composer', 'status', 'ComposerStatusSlotProps', 'optional', 'Read-only telemetry row below composer (persisted conversation or standby draft)'),
  hostSlot(COMPOSER_TOOLBAR_SLOT, 'builtin:composer', 'toolbar', 'ComposerToolbarSlotProps', 'optional', 'Compact interactive input controls inside composer toolbar (persisted conversation or standby draft)'),
  hostSlot(COMPOSER_MENU_SLOT, 'builtin:composer', 'menu', 'ComposerMenuSlotProps', 'optional', 'Action and mode items inside the composer unified + dropdown menu (persisted conversation or standby draft)'),
  hostSlot(COMPOSER_DOCK_SLOT, 'builtin:composer', 'dock', 'ComposerScopeProps', 'required', 'In-flight activity tray directly above AskDock in the composer'),
  hostSlot(CONVERSATION_HEADER_SLOT, 'builtin:conversation', 'header', 'ConversationHeaderSlotProps', 'required', 'Inline title prefix and actions in the conversation More menu'),
  hostSlot(CONVERSATION_THREADS_SLOT, 'builtin:conversation', 'threads', 'ConversationThreadsSlotProps', 'required', 'Associated discussions in the conversation header, timeline and threads view'),
  hostSlot(CONVERSATION_SELECTION_SLOT, 'builtin:conversation', 'selection', 'ConversationSelectionSlotProps', 'required', 'Actions for selected conversation text or the current draft'),
  hostSlot(OVERVIEW_CARD_META_SLOT, 'builtin:overview', 'card-meta', 'OverviewCardMetaSlotProps', 'required', 'Read-only metadata pill area on conversation overview cards'),
  hostSlot(PREVIEW_TOOLBAR_SLOT, 'builtin:preview', 'toolbar', 'PreviewToolbarSlotProps', 'optional', 'Compact toolbar actions inside artifact and workspace-file previews (modal and right-stage surface)'),
] as const satisfies readonly HostSlotCatalogEntry[])

type _AssertAllHostSlotsCataloged = Exclude<HostSlotTarget, (typeof HOST_SLOT_CATALOG)[number]['target']> extends never ? true : never
const _assertAllHostSlotsCataloged: _AssertAllHostSlotsCataloged = true
void _assertAllHostSlotsCataloged

export interface ModelProviderDetailSlotProps {
  providerId: string
  pluginId?: string
  isDynamic: boolean
  isNew: boolean
}

export interface NodeDetailSlotProps {
  nodeId: string
  isLocal: boolean
  isOnline: boolean
  isNew: boolean
}

export interface ProfileDetailSlotProps {
  profileId: string
  isNew: boolean
  disabled: boolean
}

export interface ConversationMenuItem {
  id: string
  label: string
  icon?: string
  disabled?: boolean
  onSelect: () => void
}

export interface ConversationHeaderSlotProps {
  conversation: ConversationSummary
  isSplit: boolean
  mobile: boolean
  menuOpen: boolean
  /** Only components declaring `supportsMenuOnly = true` receive this mode. Omit title UI and its effects. */
  menuOnly?: boolean
  /** Keep a row contribution mounted while its menu, dialog or request is active. Return the disposer from a layout effect. */
  retainMenu?: () => () => void
  /** Dismiss the containing sidebar after navigating from a menu or picker. */
  onNavigate?: () => void
  /** Register from an effect and return its disposer. */
  registerMenuItems: (items: readonly ConversationMenuItem[]) => () => void
}

export interface ConversationThreadAnchors {
  entryIds: readonly number[]
  callIds: readonly string[]
}

export interface ConversationThreadsSlotProps {
  conversation: ConversationSummary
  isSplit: boolean
  mobile: boolean
  mode: 'header' | 'map' | 'inline'
  onBack: () => void
  registerAnchors?: (anchors: ConversationThreadAnchors) => () => void
  entryIds?: readonly number[]
  callIds?: readonly string[]
}

export interface ConversationSelectionSlotProps {
  conversationId: number
  text: string
  entryId?: number
  mobile: boolean
  isSplit: boolean
  /** Frozen at selection time or taken from the original composer draft. Null means independent. */
  expectedScope: DraftScope | null
  /** A source membership conflict blocks submission while keeping the editor available. */
  sourceIssue?: string
  dismiss: (navigate?: boolean) => void
  registerActions: (actions: readonly { id: string; label: string; icon: string; onSelect: () => void }[]) => () => void
}

export interface OverviewCardMetaSlotProps {
  rootConversation: ConversationSummary
  memberIds: ReadonlyArray<number>
}

export type PreviewToolbarSlotSource =
  | { readonly kind: 'artifact'; readonly artifactId: string; readonly conversationId?: number }
  | { readonly kind: 'workspace-file'; readonly conversationId: number; readonly path: string; readonly resolvedPath?: string; readonly nodeId?: string }

export interface PreviewToolbarSlotProps {
  readonly source: PreviewToolbarSlotSource
  readonly name: string
  readonly mime: string
  readonly markdown: boolean
  readonly loaded: boolean
  readonly textExceeded?: boolean
  readonly surface: 'modal' | 'surface'
  /** Report an action result in the preview while its modal remains open. */
  readonly onFeedback?: (message: string, tone: UiNoticeLevel, body?: string) => void
}

const COMMAND_TARGET_MAX_LENGTH = 512
const COMMAND_SCREEN_ID_MAX_LENGTH = 256
const COMMAND_SINGLE_LINE_CONTROL_RE = /[\r\n\t\x00-\x1f\x7f]/

function normalizeCommandSpec(baseUnknown: unknown, rawSpec: Record<string, unknown>): CommandSpec {
  let spec = baseUnknown as CommandSpec
  if (Object.hasOwn(rawSpec, 'target')) {
    const rawTarget = rawSpec['target']
    const trimmed = typeof rawTarget === 'string' ? rawTarget.trim() : ''
    if (trimmed.length >= 1 && trimmed.length <= COMMAND_TARGET_MAX_LENGTH && !COMMAND_SINGLE_LINE_CONTROL_RE.test(trimmed)) {
      if (trimmed !== rawTarget) spec = { ...spec, target: trimmed }
    } else {
      const { target: _ignored, ...rest } = spec
      spec = rest
    }
  }
  if (Object.hasOwn(rawSpec, 'surfaces')) {
    const raw = rawSpec['surfaces']
    if (!Array.isArray(raw) || raw.length === 0 || !raw.every(isOmniboxSurfaceKind) || new Set(raw).size !== raw.length) {
      const { surfaces: _ignored, ...rest } = spec
      spec = rest
    }
  }
  if (Object.hasOwn(rawSpec, 'screenIds')) {
    const raw = rawSpec['screenIds']
    if (
      !Array.isArray(raw) || raw.length === 0 || new Set(raw).size !== raw.length ||
      !raw.every((x) => typeof x === 'string' && x.length >= 1 && x.length <= COMMAND_SCREEN_ID_MAX_LENGTH && x === x.trim() && !COMMAND_SINGLE_LINE_CONTROL_RE.test(x))
    ) {
      const { screenIds: _ignored, ...rest } = spec
      spec = rest
    }
  }
  if (Object.hasOwn(rawSpec, 'shortcut')) {
    const rawShortcut = rawSpec['shortcut']
    const parsed = typeof rawShortcut === 'string'
      ? parsePluginCommandShortcut(rawShortcut, { allowBareKey: Array.isArray(spec.screenIds) && spec.screenIds.length > 0 })
      : null
    if (parsed !== null && !isReservedPluginCommandShortcut(parsed)) {
      if (parsed.canonical !== rawShortcut) spec = { ...spec, shortcut: parsed.canonical }
    } else {
      const { shortcut: _ignored, ...rest } = spec
      spec = rest
    }
  }
  return spec
}

function normalizeWorkbenchPanelSpec(baseUnknown: unknown, rawSpec: Record<string, unknown>): WorkbenchPanelSpec {
  const spec = baseUnknown as WorkbenchPanelSpec
  if (Object.hasOwn(rawSpec, 'purpose') && (typeof rawSpec['purpose'] !== 'string' || !(WORKBENCH_PANEL_PURPOSES as readonly string[]).includes(rawSpec['purpose']))) {
    const { purpose: _ignored, ...rest } = spec
    return rest
  }
  return spec
}

export interface PluginUiContribution {
  pluginId: string
  surface: string
  spec: unknown
}

/** Single source of truth for all `ctx.ui` extension surfaces, registration methods, and validation phases. */
export const UI_SURFACES = Object.freeze({
  'sidebar.item': Object.freeze({ method: 'sidebarItem', phase: 'late' }),
  screen: Object.freeze({ method: 'screen', phase: 'late' }),
  'timeline.renderer': Object.freeze({ method: 'timelineRenderer', phase: 'late' }),
  'markdown.codeBlock': Object.freeze({ method: 'markdownCodeBlock', phase: 'late' }),
  'tool.view': Object.freeze({ method: 'toolView', phase: 'late' }),
  'composer.completer': Object.freeze({ method: 'composerCompleter', phase: 'late' }),
  'workbench.panel': Object.freeze({ method: 'workbenchPanel', phase: 'late', normalize: normalizeWorkbenchPanelSpec }),
  commandPalette: Object.freeze({ method: 'command', phase: 'early', normalize: normalizeCommandSpec }),
  'settings.panel': Object.freeze({ method: 'settingsPanel', phase: 'late' }),
  'plugin.slot': Object.freeze({ method: 'slot', phase: 'early' }),
} as const)

export type UiSurfaceName = keyof typeof UI_SURFACES
export type UiSurfaceDescriptor = (typeof UI_SURFACES)[UiSurfaceName]
export type UiSurfaceMethodName = UiSurfaceDescriptor['method']
export type UiSurfacePhase = UiSurfaceDescriptor['phase']

export interface UiSurfaceSpecs {
  'sidebar.item': SidebarItemSpec
  'screen': ScreenSpec
  'timeline.renderer': TimelineRendererSpec
  'markdown.codeBlock': MarkdownCodeBlockSpec
  'tool.view': ToolViewSpec
  'composer.completer': ComposerCompleterSpec
  'workbench.panel': WorkbenchPanelSpec
  'commandPalette': CommandSpec
  'settings.panel': SettingsPanelSpec
  'plugin.slot': PluginSlotContributionSpec
}

type AssertExact<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never
const _assertSurfacesMatchSpecs: AssertExact<UiSurfaceName, keyof UiSurfaceSpecs> = true
void _assertSurfacesMatchSpecs

export const KNOWN_PLUGIN_UI_SURFACES: readonly UiSurfaceName[] = Object.keys(UI_SURFACES) as UiSurfaceName[]
export const PLUGIN_UI_METHOD_NAMES: readonly UiSurfaceMethodName[] = KNOWN_PLUGIN_UI_SURFACES.map((s) => UI_SURFACES[s].method)

export type KnownPluginUiContribution = {
  [S in UiSurfaceName]: { pluginId: string; surface: S; spec: UiSurfaceSpecs[S] }
}[UiSurfaceName]

export type PluginUiRegistry = {
  [S in UiSurfaceName as (typeof UI_SURFACES)[S]['method']]: (spec: UiSurfaceSpecs[S]) => void
}

const UI_SURFACE_INDEX: ReadonlyMap<string, UiSurfaceDescriptor> = new Map(KNOWN_PLUGIN_UI_SURFACES.map((s) => [s, UI_SURFACES[s]]))

/** Validate and narrow a wire `PluginUiContribution` against `UI_SURFACES` (applying any surface `normalize` hook). */
export function parsePluginUiContribution(item: PluginUiContribution): KnownPluginUiContribution | undefined {
  if (item === null || typeof item !== 'object') return undefined
  const { pluginId, surface } = item
  if (typeof pluginId !== 'string' || typeof surface !== 'string' || !isPlainObject(item.spec)) return undefined
  const descriptor = UI_SURFACE_INDEX.get(surface)
  if (!descriptor) return undefined
  const spec = 'normalize' in descriptor ? descriptor.normalize(item.spec, item.spec) : item.spec
  return { pluginId, surface, spec } as KnownPluginUiContribution
}

export interface ScreenProps {
  pluginId: string
  screenId: string
  isSplit: boolean
  params: Readonly<Record<string, string>>
  setParams(patch: Record<string, string | undefined>, options?: { push?: boolean }): void
}

export interface ScreenParamsScope {
  readonly params: Readonly<Record<string, string>>
  setParams(patch: Record<string, string | undefined>, options?: { push?: boolean }): void
  readonly isSplit: boolean
}

export interface TimelineRendererProps {
  entry: ConversationEntry | (Omit<ConversationEntry, 'id'> & { id?: never })
  entries?: ReadonlyArray<ConversationEntry>
  conversationId: number
}

export interface ToolViewDetail {
  label: string
  onOpen: (trigger: HTMLButtonElement) => void
}

export interface ToolViewProps {
  /** Forward to TimelineRow.detail or ActionCard.detail when replacing the host tool row. */
  detail?: ToolViewDetail
  /** Durable assistant entry that emitted this call, when available. */
  inputEntryId?: number
  callId: string
  toolName: string
  input?: unknown
  status: 'running' | 'done' | 'error'
  result?: unknown
  presentationMeta?: Readonly<Record<string, unknown>>
  resultTruncation?: ToolResultTruncation
  isError?: boolean
  startedAt?: number
  durationMs?: number
  artifactRef?: string
  conversationId: number
}

export interface ToolDetailProps extends Omit<ToolViewProps, 'detail' | 'status'> {
  /** History can contain a call without a recorded outcome. */
  status: ToolViewProps['status'] | 'unknown'
  /** Close the tool detail before navigating to another view. */
  onClose: () => void
}

export interface ComposerController {
  readonly draft: string
  readonly attachments: ReadonlyArray<ConversationAttachmentRef>
  readonly sending: boolean
  setDraft(text: string): void
  insertText(text: string): void
  submit(text?: string, options?: { whenBusy?: WhenBusy }): Promise<void>
}

export interface ComposerScopeProps {
  conversation: ConversationSummary
  composer: ComposerController
}

export interface ComposerStatusSlotProps {
  conversation?: ConversationSummary
  composer?: ComposerController
  effectiveModel?: string
  profileId?: string
}

/** Identifies a plugin-owned draft independently of its role and execution environment. */
export interface DraftScope {
  pluginId: string
  id: string
}

export interface ComposerToolbarSlotProps {
  draftScope?: DraftScope
  setDraftScope?: (scope: DraftScope | undefined, environment?: { nodeId?: string; cwd?: string }) => void
  conversation?: ConversationSummary
  composer?: ComposerController
  effectiveModel?: string
  profileId?: string
  draftMeta?: Readonly<Record<string, unknown>>
  setDraftMeta?: (key: string, value: unknown) => void
  disabled?: boolean
}

export interface ComposerMenuSlotProps extends ComposerToolbarSlotProps {
  onCloseMenu?: () => void
}

export interface WorkbenchPanelProps {
  conversation: ConversationSummary
  params?: Readonly<Record<string, unknown>>
  onDirtyChange?: (dirty: boolean) => void
}

/**
 * `intent: 'query'` narrows the invocation to actions the *server* trusts as side-effect free (`readOnly: true`).
 * The server re-checks the actually executed action (after delegation) and answers `403 action_not_read_only` otherwise;
 * the client cannot self-certify anything — this only tightens, never widens, the normal permission path.
 */
export type CallActionIntent = 'query'

export interface CallActionOptions {
  pluginId?: string
  conversationId?: number
  intent?: CallActionIntent
}

export interface OpenScreenOptions {
  /** Select this pending request in the destination conversation once, without saving it in history. */
  askId?: string
  tabMode?: 'preview' | 'pinned'
  history?: 'push' | 'replace'
  replaceTarget?: string
}

export interface CloseScreenOptions {
  force?: boolean
}

export interface OpenPreviewOptions {
  /** Source conversation. Defaults to the conversation that hosts the plugin. */
  readonly conversationId?: number
  /** Omit to use the current surface's default. */
  readonly mode?: 'modal' | 'preview' | 'pinned'
}

export interface OpenWorkspaceFileOptions extends OpenPreviewOptions {
  readonly path: string
  readonly startLine?: number
  readonly endLine?: number
}

export type UiNoticeLevel = NotificationEvent['level'] | 'success'

export interface PluginNotifyOptions {
  body?: string
  view?: string
  tag?: string
}

export interface OpenAgentStandbyOptions {
  draftScope?: DraftScope
  split?: boolean
  references?: ReadonlyArray<ContextReference>
  appendText?: string
  /** Keep an occupied or saved draft intact instead of merging plugin prefill. */
  onlyIfEmpty?: boolean
  dedupeToken?: string
  nodeId?: string
  cwd?: string
}

export interface PluginClientContext {
  pluginId: string
  callAction(actionId: string, input?: unknown, options?: CallActionOptions): Promise<unknown>
  fetchRoute(path: string, init?: RequestInit): Promise<Response>
  requestChannelTicket?(channelId: string, scope?: Record<string, unknown>): Promise<{ ticket: string; expiresAt: number }>
  submitInput(text: string, options?: { conversationId?: number; whenBusy?: WhenBusy }): Promise<void>
  openScreen(target: string, options?: OpenScreenOptions): void
  closeScreen?(target: string, options?: CloseScreenOptions): void
  openSplitScreen(target: string, options?: OpenScreenOptions): void
  /** Returns false when the requested prefill was refused. With onlyIfEmpty, refusal leaves navigation unchanged. */
  openAgentStandby(profileId?: string, options?: OpenAgentStandbyOptions): boolean
  openConversationInSplit(conversationId: number): void
  openArtifact(artifactId: string, options?: OpenPreviewOptions): void
  openWorkspaceFile?(options: OpenWorkspaceFileOptions): Promise<boolean>
  openWorkbench(panelId?: string, params?: Record<string, unknown>): void
  closeWorkbench(): void
  notify(message: string, tone?: UiNoticeLevel, options?: PluginNotifyOptions): void
  getPluginDoc(docName: string, pluginId?: string): Promise<unknown>
  getPluginSessionDoc(docName: string, options?: { conversationId?: number; pluginId?: string }): Promise<unknown>
  composer?: ComposerController
  conversationId?: number
  theme: 'light' | 'dark'
  locale: HelmxLocale
  translate: LocaleTranslator
}

export type PluginDocLoadStatus = 'loading' | 'ready' | 'error'

export interface PluginDocState<T = unknown> {
  data: T | undefined
  status: PluginDocLoadStatus
  error?: string
  retry: () => void
}

export interface UsePluginsResult {
  plugins: PluginSummary[]
  screens: Array<{ pluginId: string; spec: ScreenSpec }>
}

export interface HostModelEntry extends ModelCatalogEntry {
  id: string
  thinkingLevels: readonly string[]
}

export interface HostModelsSlice extends Omit<ModelCatalog, 'models' | 'thinkingLevels'> {
  models: ReadonlyArray<HostModelEntry>
}

export type HostNodesSlice = ReadonlyArray<NodeInfo>
export type HostProfilesSlice = ReadonlyArray<Profile>
export type TimelineToolCallStatus = 'running' | 'done' | 'error'

export interface TimelineToolCallSummary {
  callId: string
  toolName: string
  index: number
  status: TimelineToolCallStatus
  input?: unknown
  presentationMeta?: Readonly<Record<string, unknown>>
}

export interface PluginClientModuleInfo {
  pluginId: string
  module: string
  contentHash: string
}

export const RESERVED_SLASH_COMMANDS = ['new', 'clear', 'compact'] as const

/** Runtime symbols exported by `@helmx/ui` for plugin `client.tsx` and web consumers. */
export const UI_SHARED_EXPORTS = [
  'VirtualRows', 'VirtualGrid',
  'UiScope', 'useUiScopeId', 'UiStateScope', 'usePersistedState', 'useReadingPosition',
  'UiLocaleProvider', 'useUiLocale', 'useUiTranslator',
  'HELMX_LOCALES', 'DEFAULT_HELMX_LOCALE', 'isHelmxLocale', 'normalizeLocaleTag',
  'parseLocalizedText', 'resolveLocalizedText', 'createLocaleTranslator',
  'Switch', 'Checkbox', 'Select', 'MultiSelect', 'TreeSelect',
  'Tabs', 'TabsList', 'TabsTrigger', 'TabsContent', 'TabCount', 'SegmentedControl', 'TabStrip',
  'openTab', 'pinTab', 'activateTab', 'reorderTab', 'closeTab', 'closeOtherTabs',
  'closeTabsToRight', 'closeAllClosableTabs', 'pruneTabs', 'updateTabMeta', 'computeKeptAliveKeys',
  'Dialog', 'DialogPortal', 'DialogOverlay', 'DialogContent', 'DialogTitle', 'DialogDescription', 'DialogClose', 'DialogTrigger',
  'isImeComposingEvent', 'ModalDialog', 'MobileSheet',
  'Popover', 'PopoverRoot', 'PopoverTrigger', 'PopoverAnchor', 'PopoverPortal', 'PopoverClose', 'PopoverContent', 'PopoverHeader', 'PopoverItem',
  'CompletionPopoverShell', 'useListKeyboardNav', 'useArrowItemNavigation',
  'Tooltip', 'TooltipProvider', 'TooltipRoot', 'TooltipTrigger', 'TooltipContent',
  'DropdownMenu', 'DropdownMenuRoot', 'DropdownMenuTrigger', 'DropdownMenuPortal', 'DropdownMenuContent', 'DropdownMenuItem', 'DropdownMenuSeparator', 'DropdownMenuLabel', 'DropdownMenuGroup',
  'PointDropdownMenu', 'isEditableContextMenuTarget', 'isKeyboardContextMenuEvent', 'shouldBypassContextMenu',
  'resolveKeyboardContextMenuPoint', 'resolveContextMenuPoint', 'useContextMenuTrigger',
  'AlertDialog', 'AlertDialogPortal', 'AlertDialogOverlay', 'AlertDialogContent', 'AlertDialogTitle', 'AlertDialogDescription', 'AlertDialogAction', 'AlertDialogCancel', 'AlertDialogTrigger',
  'ConfirmDialog', 'KeepAliveBoundary', 'useKeepAliveBoundary', 'useKeepAliveCleanup', 'useVisibleSubscription',
  'ViewBoundary', 'Callout', 'StatusLight', 'TimelineRow', 'TimelineRowAction', 'TimelineDetail', 'TimelineDetailRow', 'ToolDetailSection', 'ToolDetailText', 'ModelBadge', 'useModelDisplay', 'ExecutionCard',
  'STATUS_LIGHT_TONES', 'STATUS_LIGHT_PRIORITY', 'normalizeStatusLightTone', 'isKnownStatusLightStatus',
  'Button', 'IconButton', 'SplitButton', 'Badge', 'ToggleChip', 'ToggleChipGroup', 'Kbd', 'Stack', 'Input', 'Textarea',
  'MarkdownEditor', 'MarkdownFrontmatterCard', 'extractMarkdownFrontmatter', 'composeMarkdownWithFrontmatter',
  'TemplateSlotBuilderPopover', 'preloadMarkdownEditorRuntime', 'createMarkdownEditorLoader',
  'Field', 'HelperText', 'ErrorText', 'Card', 'CardSurface', 'ActionCard', 'SelectCard', 'CardGrid',
  'TriageCard', 'TriageCardGrid', 'TriageProjectPill', 'TRIAGE_CARD_SELECTOR', 'TRIAGE_CARD_TRIGGER_SELECTOR', 'TRIAGE_CARD_ACTION_SELECTOR',
  'List', 'ListRow',
  'OutlineTreeRow', 'getOutlineHeadingParents', 'useOutlineTree', 'findOutlineReadingIndex', 'getOutlineReadingLine', 'listenForOutlineScrollInput',
  'WorkingSetActionBar', 'WorkingSetControlRow', 'WorkingSetGroupTrigger', 'WorkingSetSection', 'WorkingSetList', 'WorkingSetRow',
  'WORKING_SET_SECTION_HEAD_SELECTOR', 'WORKING_SET_SECTION_TOGGLE_SELECTOR', 'WORKING_SET_ROW_SELECTOR', 'WORKING_SET_ROW_TRIGGER_SELECTOR', 'WORKING_SET_ROW_ACTION_SELECTOR',
  'MonoId', 'SearchBox', 'EmptyState', 'LoadingState',
  'Screen', 'useScreenSidebarHosted', 'useScreenTabHost', 'ScreenSection', 'ScreenToolbar', 'PaneToolbar',
  'SelectionAskBar', 'useSelectionAsk', 'MasterDetail', 'BatchBar', 'DataTable', 'KvGrid', 'DockTray', 'DockTrayRow',
  'HtmlSandbox', 'ZoomPanStage', 'DiffView', 'buildTextDiffHunks', 'computeWordDiffSegments', 'decorateDiffHunks',
  'CopyButton', 'copyToClipboard', 'HelmxIcon',
  'formatTime', 'formatCompactTimestamp', 'formatDurationMs', 'formatStopwatchMs', 'formatOffsetMs', 'resolveConversationTiming', 'formatBytes',
  'normalizeProjectPathKey', 'formatProjectPathLabel', 'formatShortcutDisplay',
  'isPinnedOpenClick', 'isSplitOpenClick', 'isSplitOpenKey', 'createNavigableItemHandlers', 'useHorizontalSwipe', 'useTabSwipe',
] as const

/** Runtime symbols exported by `@helmx/plugin-client` for plugin `client.tsx` (disjoint from `UI_SHARED_EXPORTS`). */
export const PLUGIN_CLIENT_SHARED_EXPORTS = [
  'captureMarkdownViewport', 'collectMarkdownBlocks', 'parseMarkdownViewport', 'restoreMarkdownViewport',
  'usePluginContext', 'usePluginLocale', 'usePluginTranslator',
  'usePluginDoc', 'usePluginDocState', 'usePluginSessionDoc', 'usePluginSessionDocState',
  'useToolActivity', 'useTimelineToolCalls', 'useConversations', 'useConversation', 'usePlugins', 'usePluginConfig',
  'useScreenParams', 'useScreenDialog', 'nodeIssue', 'questionLabel', 'useEnvironmentCheck', 'useHostModels', 'useHostNodes', 'useHostProfiles', 'useSharedNowMs', 'usePluginAction', 'usePluginQuery', 'PluginQueryState',
  'ModelPickerControl', 'SchemaFieldControl', 'SchemaForm', 'TemplateSlotComposer',
  'resolveTemplateSlotComposerCopy', 'mergeTemplateSlotComposerCopy', 'parsePromptTemplate', 'hasTemplateSlots',
  'createTemplateSession', 'updateTemplateSessionValue', 'renderTemplateText', 'findFirstMissingRequiredSlot',
  'isTemplateUntouched', 'findTemplateSlotOccurrences', 'formatTemplateSlotToken',
  'DirectoryPickerModal', 'DirectoryInput', 'formatModelShortName', 'resolveEffectiveThinkingLevel', 'resolveDefaultChainThinkingLevel',
  'resolveModelPickerCopy', 'modelCatalogRefreshNotice', 'resolveSchemaFieldCopy', 'resolveSchemaFormCopy', 'mergeSchemaFormCopy',
  'SCHEMA_FORM_ENUM_UNSET_VALUE', 'allowsUnsetChoice', 'toSchemaFieldSpec', 'resolveSchemaFieldPlaceholder',
  'extractSchemaFormFields', 'buildSchemaFormInitialState', 'buildSchemaFormInitialValues',
  'validateAndBuildSchemaFormPayload', 'serializeSchemaFormValuesToJson', 'hydrateSchemaFormValuesFromJson', 'schemaFormErrorsFrom', 'isSchemaTimezoneValue', 'readSchemaValuePath', 'schemaValuePath',
  'resolveBrowseNodeTarget', 'resolveDirectoryPickerCopy', 'cleanStringListValues',
  'PaneShortcutContext', 'usePanelShortcut', 'usePluginCommand', 'useComposerCommand', 'useWorkbenchNavigation', 'useConversationLink', 'useConversationComparison', 'isConversationArchived',
  'PluginSlot', 'PluginScope', 'MarkdownView', 'MarkdownText', 'CodeBlockView', 'ConversationActivityLine', 'GroupActivity', 'GroupComposer', 'ToolCallDetails', 'PresentedCard', 'CardLayoutPreview',
  'formatNavigationTargetHash', 'parseNavigationTarget', 'readMarkdownDocumentHeadings', 'slugifyMarkdownHeading',
  'isRecord', 'asRecord', 'isPosInt', 'isNonNegInt',
  'readString', 'readNonEmptyString', 'readTrimmedString', 'readTrimmedStrings', 'readEnumValue',
  'formatErrorMessage', 'utf8ByteLength', 'truncateText', 'pad2',
  'getBoundedCacheEntry', 'putBoundedCacheEntry',
] as const
