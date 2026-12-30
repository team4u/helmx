/** Frontend UI extension contracts, surface registry (`UI_SURFACES`), and shared SDK export lists (browser-safe). */
import type { ModelCatalog, ModelCatalogEntry, Profile, SkillScopeTarget, SkillSummary } from './assets.js'
import type { ContextReference } from './context-reference.js'
import type { ConversationAttachmentRef, ConversationEntry, ConversationScope, ConversationSummary, ToolResultTruncation, WhenBusy } from './conversation.js'
import type { NotificationEvent } from './events.js'
import type { NodeInfo } from './env-rpc.js'
import type { HelmxLocale, LocaleTranslator, LocalizedText } from './locale.js'
import type { PluginSummary } from './plugin-dto.js'
import type { SurfaceFields, CompletionItem } from './ui-schemas.js'
import { DEFAULT_PROFILE_ID } from './profile-validation.js'
import { isOmniboxSurfaceKind } from './search.js'
import { isReservedPluginCommandShortcut, parsePluginCommandShortcut } from './shortcut.js'
import { isPlainObject } from './utils.js'

/** 人工归档 tag（Web 宿主命名空间标记，不参与插件 sidebar.section 规则）。 */
export const ARCHIVED_TAG = 'helmx:archived'

/** 会话是否已人工归档。 */
export function isConversationArchived(conv: Pick<ConversationSummary, 'tags'>): boolean {
  return conv.tags.includes(ARCHIVED_TAG)
}

/** Personal scope is independent of the default landing page and the current tab. */
export function isPersonalAssistantConversation(c: ConversationSummary | undefined): boolean {
  return !!c && c.profileId === DEFAULT_PROFILE_ID && c.ownedBy === 'human' && c.parentConversationId === undefined &&
    c.inDefaultGroup === true && !isConversationArchived(c)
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

export interface SidebarItemBadgeSpec extends NonNullable<SurfaceFields<'sidebar.item'>['badge']> {}

export const SIDEBAR_ITEM_BADGE_FIELDS = [
  'doc', 'countField', 'toneField', 'dotField', 'summaryField',
] as const satisfies readonly (keyof SidebarItemBadgeSpec)[]
export type SidebarItemBadgeField = (typeof SIDEBAR_ITEM_BADGE_FIELDS)[number]

type _AssertAllSidebarBadgeFieldsListed = Exclude<keyof SidebarItemBadgeSpec, SidebarItemBadgeField> extends never ? true : never
const _assertAllSidebarBadgeFieldsListed: _AssertAllSidebarBadgeFieldsListed = true
void _assertAllSidebarBadgeFieldsListed

export interface SidebarItemSpec extends UiSpecBase, SurfaceFields<'sidebar.item'> {
  label: LocalizedText
  icon?: string
  target?: string
  order?: number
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

type ScreenFields = SurfaceFields<'screen'>
export interface ScreenActivitySpec extends NonNullable<ScreenFields['activity']> {}
export interface ScreenActivityMarkReadSpec extends NonNullable<ScreenActivitySpec['markRead']> {}
export interface ScreenWorkspaceTabsSpec extends NonNullable<ScreenFields['workspaceTabs']> {}
export interface ScreenWorkspaceTabItemStatusSpec extends NonNullable<ScreenWorkspaceTabsSpec['itemStatus']> {}

export interface ScreenSpec extends UiSpecBase, ScreenFields {
  label: LocalizedText
  icon?: string
  description?: LocalizedText
}

export interface TimelineRendererSpec extends UiSpecBase, SurfaceFields<'timeline.renderer'> {
  priority?: number
  kinds?: string[]
}

export interface MarkdownCodeBlockSpec extends UiSpecBase, SurfaceFields<'markdown.codeBlock'> {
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

export const TOOL_VIEW_PLACEMENTS = ['step', 'log', 'record', 'answer', 'after-answer'] as const

/**
 * A step participates in the live preview by default. Log entries stay in the expanded
 * process unless they fail. Records and successful answer cards remain visible.
 * Each line source names public top-level fields. The first value of each kind wins.
 * The first exact titleBy match supplies a label without changing placement.
 * A model and its thinking level are read together. An outcome overrides the label and promotes a completed step.
 * actionId is plugin-local. Hosts also match action tools and mcp__helmx__ aliases.
 */
export interface ToolViewSpec extends UiSpecBase, SurfaceFields<'tool.view'> {
  priority?: number
}

export interface ComposerCompletionItem extends CompletionItem {}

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

export type ComposerCompletionSource = SurfaceFields<'composer.completer'>['source']

export const COMPOSER_COMPLETER_PURPOSES = ['workspace-files'] as const
export type ComposerCompleterPurpose = (typeof COMPOSER_COMPLETER_PURPOSES)[number]

export interface ComposerCompleterSpec extends Omit<UiSpecBase, 'client'>, SurfaceFields<'composer.completer'> {
  label: LocalizedText
  icon?: string
  priority?: number
}

export interface WorkbenchPanelBadgeSpec extends NonNullable<SurfaceFields<'workbench.panel'>['badge']> {}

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

/** visibleFor limits the panel to conversations verified by its public document selector. */
export interface WorkbenchPanelSpec extends UiSpecBase, SurfaceFields<'workbench.panel'> {
  label: LocalizedText
  icon?: string
  order?: number
}

/**
 * create offers a global screen command in the mobile New sheet. requiresClient forbids
 * actionId fallback when the client handler is missing, loading or broken.
 * composerDraft opts a client command into the + menu and consumes a submitted draft on success.
 */
export interface CommandSpec extends UiSpecBase, SurfaceFields<'commandPalette'> {
  title: LocalizedText
  icon?: string
  description?: LocalizedText
  input?: Record<string, unknown>
  /** Short visible label in the mobile New sheet. The command title still names the action. */
  createLabel?: LocalizedText
}

export interface SettingsPanelSpec extends UiSpecBase, SurfaceFields<'settings.panel'> {
  label: LocalizedText
  order?: number
  description?: LocalizedText
}

export interface PluginSlotContributionSpec extends UiSpecBase, SurfaceFields<'plugin.slot'> {
  client: ClientComponentRef
  order?: number
  priority?: number
}

export const PROFILE_DETAIL_SECTION_SLOT = 'builtin:profile/detail-section' as const
export const MODEL_PROVIDER_DETAIL_SECTION_SLOT = 'builtin:model/provider-detail-section' as const
export const NODE_DETAIL_SECTION_SLOT = 'builtin:node/detail-section' as const
export const SKILL_CATALOG_SLOT = 'builtin:skill/catalog' as const
export const SKILL_BADGE_SLOT = 'builtin:skill/badge' as const
export const SKILL_DETAIL_SECTION_SLOT = 'builtin:skill/detail-section' as const
export const COMPOSER_STATUS_SLOT = 'builtin:composer/status' as const
export const COMPOSER_SCOPE_SLOT = 'builtin:composer/scope' as const
export const COMPOSER_TOOLBAR_SLOT = 'builtin:composer/toolbar' as const
export const COMPOSER_MENU_SLOT = 'builtin:composer/menu' as const
export const COMPOSER_ENV_SLOT = 'builtin:composer/environment' as const
export const COMPOSER_DOCK_SLOT = 'builtin:composer/dock' as const
export const ASSISTANT_ANSWER_ACTIONS_SLOT = 'builtin:conversation/answer-actions' as const
export const ASSISTANT_TURN_FOOTER_SLOT = 'builtin:conversation/answer-footer' as const
export const CONVERSATION_HEADER_SLOT = 'builtin:conversation/header' as const
export const CONVERSATION_THREADS_SLOT = 'builtin:conversation/threads' as const
export const CONVERSATION_SELECTION_SLOT = 'builtin:conversation/selection' as const
export const OVERVIEW_CARD_META_SLOT = 'builtin:overview/card-meta' as const
export const OVERVIEW_CARD_PROGRESS_SLOT = 'builtin:overview/card-progress' as const
export const PREVIEW_TOOLBAR_SLOT = 'builtin:preview/toolbar' as const
export const PROFILE_RESOURCE_PICKER_SLOT = 'builtin:profile/resource-picker' as const
export const REFERENCE_PREVIEW_SLOT = 'builtin:preview/reference' as const

export interface ResourcePickerSlotProps {
  value: readonly { reference: ContextReference }[]
  multiple: boolean
  disabledIds: readonly string[]
  disabledReason: string
  onValidityChange: (valid: boolean) => void
  onChange: (choices: { reference: ContextReference }[]) => void
}

export type ReferencePreviewSlotProps = {
  reference: ContextReference
  onClose: (navigate?: () => void) => void
  onOpenInWorkbench?: () => void
}

export function slotTargetIssue(target: string): 'separator' | 'identifier' | undefined {
  const slash = target.indexOf('/')
  if (slash <= 0 || slash !== target.lastIndexOf('/')) return 'separator'
  if (!/^[A-Za-z0-9:_-]+$/.test(target.slice(0, slash)) || !/^[A-Za-z0-9._-]+$/.test(target.slice(slash + 1))) return 'identifier'
  return undefined
}

export const HOST_SLOT_TARGETS = [
  PROFILE_DETAIL_SECTION_SLOT, PROFILE_RESOURCE_PICKER_SLOT, MODEL_PROVIDER_DETAIL_SECTION_SLOT, NODE_DETAIL_SECTION_SLOT,
  SKILL_CATALOG_SLOT, SKILL_BADGE_SLOT, SKILL_DETAIL_SECTION_SLOT,
  COMPOSER_STATUS_SLOT, COMPOSER_SCOPE_SLOT, COMPOSER_TOOLBAR_SLOT, COMPOSER_MENU_SLOT, COMPOSER_ENV_SLOT,
  COMPOSER_DOCK_SLOT, CONVERSATION_HEADER_SLOT, ASSISTANT_ANSWER_ACTIONS_SLOT, ASSISTANT_TURN_FOOTER_SLOT, CONVERSATION_THREADS_SLOT, CONVERSATION_SELECTION_SLOT,
  OVERVIEW_CARD_META_SLOT, OVERVIEW_CARD_PROGRESS_SLOT, PREVIEW_TOOLBAR_SLOT, REFERENCE_PREVIEW_SLOT,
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
  conversationContext: 'none' | 'optional' | 'required', description: string, mode: HostSlotCatalogEntry['mode'] = 'list',
) => Object.freeze({ target, ownerPluginId, slotName, mode, propsType, conversationContext, description })

export const HOST_SLOT_CATALOG = Object.freeze([
  hostSlot(PROFILE_DETAIL_SECTION_SLOT, 'builtin:profile', 'detail-section', 'ProfileDetailSlotProps', 'none', 'Profile detail dialog extension section'),
  hostSlot(PROFILE_RESOURCE_PICKER_SLOT, 'builtin:profile', 'resource-picker', 'ResourcePickerSlotProps', 'none', 'Pick context references for profile resources', 'single'),
  hostSlot(MODEL_PROVIDER_DETAIL_SECTION_SLOT, 'builtin:model', 'provider-detail-section', 'ModelProviderDetailSlotProps', 'none', 'Model provider detail dialog extension section'),
  hostSlot(NODE_DETAIL_SECTION_SLOT, 'builtin:node', 'detail-section', 'NodeDetailSlotProps', 'none', 'Existing node detail dialog extension section'),
  hostSlot(SKILL_CATALOG_SLOT, 'builtin:skill', 'catalog', 'SkillCatalogSlotProps', 'none', 'Skill catalog diagnostics and file group registration for the center and preview'),
  hostSlot(SKILL_BADGE_SLOT, 'builtin:skill', 'badge', 'SkillBadgeSlotProps', 'none', 'Read-only badges on skill cards and detail titles'),
  hostSlot(SKILL_DETAIL_SECTION_SLOT, 'builtin:skill', 'detail-section', 'SkillDetailSlotProps', 'none', 'Skill detail information and actions'),
  hostSlot(COMPOSER_STATUS_SLOT, 'builtin:composer', 'status', 'ComposerStatusSlotProps', 'optional', 'Read-only telemetry row below composer (persisted conversation or standby draft)'),
  hostSlot(COMPOSER_SCOPE_SLOT, 'builtin:composer', 'scope', 'ComposerScopePickerSlotProps', 'none', 'Draft scope picker before profile and environment', 'single'),
  hostSlot(COMPOSER_TOOLBAR_SLOT, 'builtin:composer', 'toolbar', 'ComposerToolbarSlotProps', 'optional', 'Compact interactive input controls inside composer toolbar (persisted conversation or standby draft)'),
  hostSlot(COMPOSER_MENU_SLOT, 'builtin:composer', 'menu', 'ComposerMenuSlotProps', 'optional', 'Action and mode items inside the composer unified + dropdown menu (persisted conversation or standby draft)'),
  hostSlot(COMPOSER_ENV_SLOT, 'builtin:composer', 'environment', 'ComposerEnvSlotProps', 'required', 'Read-only badges beside the locked working directory above the composer'),
  hostSlot(COMPOSER_DOCK_SLOT, 'builtin:composer', 'dock', 'ComposerScopeProps', 'required', 'In-flight activity tray directly above AskDock in the composer'),
  hostSlot(CONVERSATION_HEADER_SLOT, 'builtin:conversation', 'header', 'ConversationHeaderSlotProps', 'required', 'Inline title prefix and actions in the conversation More menu'),
  hostSlot(ASSISTANT_ANSWER_ACTIONS_SLOT, 'builtin:conversation', 'answer-actions', 'AssistantAnswerActionsSlotProps', 'required', 'Actions shared by the toolbar and context menu of each complete Markdown answer'),
  hostSlot(ASSISTANT_TURN_FOOTER_SLOT, 'builtin:conversation', 'answer-footer', 'AssistantTurnFooterSlotProps', 'required', 'Transient contributions below the latest completed answer'),
  hostSlot(CONVERSATION_THREADS_SLOT, 'builtin:conversation', 'threads', 'ConversationThreadsSlotProps', 'required', 'Associated discussions in the conversation header, timeline and changes dialog'),
  hostSlot(CONVERSATION_SELECTION_SLOT, 'builtin:conversation', 'selection', 'ConversationSelectionSlotProps', 'required', 'Actions for selected conversation text or the current draft'),
  hostSlot(OVERVIEW_CARD_META_SLOT, 'builtin:overview', 'card-meta', 'OverviewCardMetaSlotProps', 'required', 'Read-only metadata pill area on conversation overview cards'),
  hostSlot(OVERVIEW_CARD_PROGRESS_SLOT, 'builtin:overview', 'card-progress', 'OverviewCardProgressSlotProps', 'required', 'Read-only progress line for the conversation shown as running on an overview card', 'single'),
  hostSlot(PREVIEW_TOOLBAR_SLOT, 'builtin:preview', 'toolbar', 'PreviewToolbarSlotProps', 'optional', 'Compact toolbar actions inside artifact and workspace-file previews (modal and right-stage surface)'),
  hostSlot(REFERENCE_PREVIEW_SLOT, 'builtin:preview', 'reference', 'ReferencePreviewSlotProps', 'optional', 'Preview content supplied by the active context reference provider', 'single'),
] as const satisfies readonly HostSlotCatalogEntry[])

type _AssertAllHostSlotsCataloged = Exclude<HostSlotTarget, (typeof HOST_SLOT_CATALOG)[number]['target']> extends never ? true : never
const _assertAllHostSlotsCataloged: _AssertAllHostSlotsCataloged = true
void _assertAllHostSlotsCataloged

export interface EditorSectionProps {
  /** Return the release callback from an effect while an independent editor has edits or is writing. */
  registerEditSection?: (state: 'dirty' | 'busy') => () => void
}

export interface ModelProviderDetailSlotProps extends EditorSectionProps {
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

/** Shared by all slots in one center. Identity changes when the catalog scope changes. */
export interface SkillCenterScope {
  readonly target: SkillScopeTarget
  readonly isSplit: boolean
}

export interface SkillFilePresentation {
  group: string
  groupIcon: string
  order: number
  icon?: string
}

/** Files described by a contribution are counted separately from ordinary references. */
export type SkillFilePresentations = ReadonlyMap<string, ReadonlyMap<string, SkillFilePresentation>>

export type SkillCatalogSlotProps = {
  skills: readonly SkillSummary[]
  /** Register by skill ID and relative path from a layout effect and return the disposer. */
  registerFiles: (files: SkillFilePresentations) => () => void
} & (
  | { mode: 'center'; scope: SkillCenterScope; revision: string }
  | { mode: 'preview' }
)

export interface SkillBadgeSlotProps {
  scope: SkillCenterScope
  skill: SkillSummary
  placement: 'card' | 'detail'
}

export interface SkillDetailSlotProps {
  scope: SkillCenterScope
  skill: SkillSummary
}

export interface ProfileDetailSlotProps extends EditorSectionProps {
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
  rowMenuSurface?: 'sidebar' | 'overview'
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

export interface ConversationRelation {
  conversationId: number
  source?: true
  /** Only the relationship and explicitly cited completion are visible across scopes. */
  restricted?: true
  /** Same-scope requests can contribute attention and execution signals. The host owns completion. */
  activity?: 'needs_attention' | 'running' | 'idle'
  requestCount?: number
  failed?: true
  /** The specific completion already presented by this relation. */
  completionSeq?: number
  updatedAt: number
}

export interface ConversationThreadsSlotProps {
  conversation: ConversationSummary
  isSplit: boolean
  mobile: boolean
  mode: 'header' | 'changes' | 'inline'
  /** Register the same relations in header and changes modes. The host owns grouping. The slot retains editors and previews while card outlets move or disappear. */
  registerChanges?: (items: readonly ConversationRelation[]) => () => void
  /** Optional destination for panel actions that do not depend on a conversation card. */
  actionsOutlet?: HTMLElement
  outlets?: ReadonlyMap<number, HTMLElement>
  /** Compact actions next to the conversation title, keyed by conversation ID. */
  cardActions?: ReadonlyMap<number, HTMLElement>
  /** Request ID to source conversation for reminders already shown by the host. */
  representedAsks?: ReadonlyMap<string, number>
  onNavigate?: () => void
  registerAnchors?: (anchors: ConversationThreadAnchors) => () => void
  entryIds?: readonly number[]
  callIds?: readonly string[]
}

export interface ConversationSelectionSlotProps {
  surface: 'selection' | 'draft'
  /** Source-only draft options that cannot follow a selection into another conversation. */
  retained?: { attachments: boolean; references: boolean; model: boolean }
  /** Frozen selections from the action or the current draft, separate from the editable body. */
  quotes: readonly ContextReference[]
  conversationId: number
  text: string
  entryId?: number
  mobile: boolean
  isSplit: boolean
  /** Frozen at selection time or taken from the original composer draft. The source must still belong to this group. */
  expectedScope: DraftScope
  /** A source membership conflict blocks submission while keeping the editor available. */
  sourceIssue?: string
  dismiss: (navigate?: boolean) => void
  registerActions: (actions: readonly { id: string; label: string; icon: string; onSelect: () => void }[]) => () => void
}

export interface OverviewCardMetaSlotProps {
  rootConversation: ConversationSummary
  memberIds: ReadonlyArray<number>
}

export interface OverviewCardProgressSlotProps {
  conversation: ConversationSummary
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
  /** Request a non-focusing reveal of this plugin's screen for a newly received result. */
  revealScreen?: (target: string) => void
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

export interface ToolDetailProps extends Omit<ToolViewProps, 'detail' | 'status' | 'revealScreen'> {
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

export interface AssistantAnswerActionsSlotProps {
  conversationId: number
  markdown: string
  registerMenuItems: ConversationHeaderSlotProps['registerMenuItems']
}

export interface AssistantTurnFooterSlotProps {
  /** Window-local identity that survives paging the answer out of view. */
  answerKey: object
  conversation: ConversationSummary
  entryId: number
  active: boolean
  hasAnswerActions: boolean
  draftAvailable: boolean
  /** Insert plain text only into the originating pane's still-empty draft. */
  insertDraft(text: string): boolean
}

export interface ComposerScopeProps {
  conversation: ConversationSummary
  composer: ComposerController
}

/** Return null when there is no badge. A visible badge also reveals the working directory. */
export interface ComposerEnvSlotProps {
  conversationId: number
  nodeId: string
  cwd: string
  offline: boolean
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
  setDraftScope?: (scope: DraftScope | undefined, environment?: { workspaceId?: string; nodeId?: string; cwd?: string }) => void
  /** Present for non-empty drafts. Only request a move after review. The host validates and transfers the draft. */
  carryDraft?: {
    references: number
    files: number
    blocked: boolean
    move: NonNullable<ComposerToolbarSlotProps['setDraftScope']>
  }
  conversation?: ConversationSummary
  composer?: ComposerController
  effectiveModel?: string
  profileId?: string
  draftMeta?: Readonly<Record<string, unknown>>
  setDraftMeta?: (key: string, value: unknown) => void
  disabled?: boolean
}

export interface ComposerScopePickerSlotProps extends Pick<ComposerToolbarSlotProps, 'draftScope' | 'setDraftScope' | 'carryDraft' | 'profileId' | 'disabled'> {
  /** Embedded editors take focus on the first New Topic command. */
  editorFocused?: () => boolean
  onReturnFocus?: () => boolean
}

export interface ComposerMenuSlotProps extends ComposerToolbarSlotProps {
  onCloseMenu?: () => void
}

export interface WorkbenchPanelProps {
  conversation: ConversationSummary
  /** The conversation in the main pane, absent when the main pane shows another kind of target. */
  primaryConversationId?: number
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
  signal?: AbortSignal
  files?: readonly File[]
  pluginId?: string
  conversationId?: number
  intent?: CallActionIntent
}

export interface OpenScreenOptions {
  /** For explicit workbench actions, allow openSplitScreen to open the first screen as a narrow overlay. */
  allowOverlay?: boolean
  /** Stage a draft in an existing conversation. Never submit it or replace an existing draft. */
  draft?: { text: string; references?: readonly ContextReference[]; expectedScope?: DraftScope }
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
  /** Compose in an isolated project-selectable dialog. Preview the conversation after sending. */
  dialogTitle?: string
  draftScope?: DraftScope
  split?: boolean
  references?: ReadonlyArray<ContextReference>
  appendText?: string
  /** Keep an occupied or saved draft intact instead of merging plugin prefill. */
  onlyIfEmpty?: boolean
  dedupeToken?: string
  workspaceId?: string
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
  'isImeComposingEvent', 'isCoarseTouchViewport', 'isVisibleForInteraction', 'hasBlockingOverlayAbove', 'ModalDialog', 'MobileSheet',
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
  'Button', 'IconButton', 'PickerTrigger', 'SplitButton', 'EditorActions', 'Badge', 'ToggleChip', 'ToggleChipGroup', 'Kbd', 'Stack', 'Input', 'Textarea',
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
  'SelectionAskBar', 'useSelectionAsk', 'indexTextRanges', 'highlightTextRanges', 'MasterDetail', 'BatchBar', 'DataTable', 'KvGrid', 'DockTray', 'DockTrayRow',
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
  'usePluginDoc', 'usePluginDocState', 'usePluginSessionDoc', 'usePluginSessionDocState', 'useDirectoryMembership', 'useConversationQuery',
  'useConversationAttention', 'useTimelineToolCalls', 'useConversationWorkingSet', 'useConversationSummaries', 'useConversation', 'usePlugins', 'usePluginConfig',
  'useScreenParams', 'useScreenDialog', 'nodeIssue', 'questionLabel', 'useEnvironmentCheck', 'useHostModels', 'useHostNodes', 'useHostProfiles', 'useSharedNowMs', 'usePluginAction', 'usePluginQuery', 'PluginQueryState',
  'ModelPickerControl', 'SchemaFieldControl', 'SchemaForm', 'TemplateSlotComposer',
  'resolveTemplateSlotComposerCopy', 'mergeTemplateSlotComposerCopy', 'parsePromptTemplate', 'hasTemplateSlots',
  'createTemplateSession', 'updateTemplateSessionValue', 'renderTemplateText', 'findFirstMissingRequiredSlot',
  'isTemplateUntouched', 'findTemplateSlotOccurrences', 'formatTemplateSlotToken',
  'DirectoryPickerModal', 'DirectoryInput', 'ResourceEditorDialog', 'ResourceListRow', 'WorkspaceSelect', 'formatModelShortName', 'resolveEffectiveThinkingLevel', 'resolveDefaultChainThinkingLevel',
  'resolveModelPickerCopy', 'modelCatalogRefreshNotice', 'resolveSchemaFieldCopy', 'resolveSchemaFormCopy', 'mergeSchemaFormCopy',
  'SCHEMA_FORM_ENUM_UNSET_VALUE', 'allowsUnsetChoice', 'toSchemaFieldSpec', 'resolveSchemaFieldPlaceholder',
  'extractSchemaFormFields', 'buildSchemaFormInitialState', 'buildSchemaFormInitialValues',
  'validateAndBuildSchemaFormPayload', 'schemaFormThinkingLevelFields', 'serializeSchemaFormValuesToJson', 'hydrateSchemaFormValuesFromJson', 'schemaFormErrorsFrom', 'isSchemaTimezoneValue', 'readSchemaValuePath', 'schemaValuePath',
  'resolveBrowseNodeTarget', 'resolveDirectoryPickerCopy', 'cleanStringListValues',
  'PaneShortcutContext', 'usePanelShortcut', 'usePluginCommand', 'useComposerCommand', 'useWorkbenchNavigation', 'useConversationLink', 'useConversationPreview', 'useConversationReplacement', 'useConversationComparison', 'isConversationArchived',
  'PluginSlot', 'PluginScope', 'MarkdownView', 'MarkdownText', 'CodeBlockView', 'ConversationActivityLine', 'ConversationPreview', 'GroupActivity', 'GroupComposer', 'ToolCallDetails', 'PresentedCard', 'CardLayoutPreview',
  'formatNavigationTargetHash', 'parseNavigationTarget', 'parseMarkdownAst', 'readMarkdownDocumentHeadings', 'slugifyMarkdownHeading',
  'newConversationRequestId', 'containsSensitiveCredentialPattern', 'isPluginSummaryActive', 'CONTEXT_REF_MAX_TOTAL_BYTES', 'MAX_CONTEXT_REFERENCES_PER_INPUT',
  'validateEditToolResult', 'workspaceFileRef', 'selectionReference', 'selectionSizeIssue', 'isRecord', 'asRecord', 'parseStrictArray', 'isPosInt', 'isNonNegInt',
  'readString', 'readNonEmptyString', 'readTrimmedString', 'readTrimmedStrings', 'readEnumValue',
  'formatErrorMessage', 'utf8ByteLength', 'truncateText', 'pad2',
  'getBoundedCacheEntry', 'putBoundedCacheEntry',
] as const
