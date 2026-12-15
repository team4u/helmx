/**
 * Frontend extension surface: base UI, micro interactions, runtime metadata and plugin sub-slots.
 * Each extension point is referenced and rendered via named exports from client.tsx
 * (the host shares the React runtime; this package does not import React types).
 * `UI_SURFACES` is the single descriptor of every `ctx.ui` surface (see the registry section).
 */

import type { ModelCatalog, ModelExecutionMode, ModelTurnTraceSource, Profile } from './assets.js'
import type { ContextReference } from './context-reference.js'
import type { ConversationAttachmentRef, ConversationEntry, ConversationScope, ConversationSummary, ToolResultTruncation, WhenBusy } from './conversation.js'
import type { NodeInfo } from './env-rpc.js'
import type { HelmxLocale, LocaleTranslator, LocalizedText } from './locale.js'
import type { PluginSummary } from './plugin-dto.js'
import { isOmniboxSurfaceKind, type OmniboxSurfaceKind } from './search.js'
import { isReservedPluginCommandShortcut, parsePluginCommandShortcut } from './shortcut.js'
import { isPlainObject } from './utils.js'

/** Reserved CSS text export name kept by the compiler; the loader mounts it onto the page only after validating the module. */
export const PLUGIN_CLIENT_CSS_EXPORT = '__helmxClientCss' as const

/** Named export reference inside a plugin client.tsx build artifact. */
export interface ClientComponentRef {
  /** Source module path relative to the plugin clientRoot (e.g. 'client.tsx', 'panels/Status.tsx'; absolute paths / escaping the root via ../ are forbidden). */
  module: string
  /** Named export name. */
  export: string
}

/**
 * Common shape of all UI extension points (client.tsx track only: the declarative JSON spec track has moved out of the kernel and is provided by the builtin:json-render plugin via markdown code blocks).
 *
 * Display copy fields (`title` and the per-surface `label` / `description`) are
 * `LocalizedText`: a plain string or a per-locale map resolved by the host UI
 * via its active locale. They never influence execution. The registration
 * boundary validates them with `parseNonEmptyLocalizedText` (supported locale
 * keys, non-blank copy) — invalid declarations are rejected, never silently
 * stripped.
 */
export interface UiSpecBase {
  /** Extension-point-unique ID (final addressing is <extension>:<pluginId>/<id>). */
  id: string
  /** Display copy for the extension (resolved by the active UI locale). */
  title?: LocalizedText
  /** client.tsx component reference (requires the plugin definition to provide clientRoot). */
  client?: ClientComponentRef
  /** Conversation scope: render this extension point only for matching conversations (or when no conversation context exists). */
  scope?: ConversationScope
}

// 1. sidebar.item & sidebar.section

/**
 * Host-resolved sidebar badge tone vocabulary (drives badge coloring on the
 * activity rail, mobile quick nav and sidebar view rows). Plugins put one of
 * these strings into the doc field referenced by `SidebarItemBadgeSpec.toneField`.
 */
export const SIDEBAR_BADGE_TONES = ['error', 'warn', 'accent', 'ok', 'neutral'] as const
export type SidebarBadgeTone = (typeof SIDEBAR_BADGE_TONES)[number]

/**
 * Sidebar item attention badge: a generic doc-driven declaration (zero plugin-id
 * knowledge on the host). The host subscribes to the contributing plugin's
 * public doc and derives a count badge / quiet activity dot from plain fields.
 */
export interface SidebarItemBadgeSpec {
  /** Public doc name of this plugin to subscribe to. */
  doc: string
  /** Numeric counter field on the doc (top-level key, e.g. 'attentionCount'). Values > 0 show a count badge. */
  countField: string
  /** Optional tone field on the doc (values: SidebarBadgeTone 'error' | 'warn' | 'accent' | 'ok' | 'neutral'). */
  toneField?: string
  /**
   * Optional boolean field: when count === 0 and doc[dotField] === true, render
   * a subtle tone indicator dot (no number) for quiet background activity.
   */
  dotField?: string
  /** Optional LocalizedText or plain string summary field on the doc appended to the button tooltip / aria-label. */
  summaryField?: string
}

/** Single source of truth of allowed top-level keys on `SidebarItemBadgeSpec`. */
export const SIDEBAR_ITEM_BADGE_FIELDS = [
  'doc',
  'countField',
  'toneField',
  'dotField',
  'summaryField',
] as const satisfies readonly (keyof SidebarItemBadgeSpec)[]

export type SidebarItemBadgeField = (typeof SIDEBAR_ITEM_BADGE_FIELDS)[number]

type _AssertAllSidebarBadgeFieldsListed =
  Exclude<keyof SidebarItemBadgeSpec, SidebarItemBadgeField> extends never ? true : never
const _assertAllSidebarBadgeFieldsListed: _AssertAllSidebarBadgeFieldsListed = true
void _assertAllSidebarBadgeFieldsListed

export interface SidebarItemSpec extends UiSpecBase {
  label: LocalizedText
  icon?: string
  /** Click target, e.g. 'conversation:1', 'conversation:profile:assistant', 'screen:builtin:triggers/triggers'. */
  target?: string
  order?: number
  /**
   * Doc-driven attention badge declaration: the host subscribes to this
   * plugin's public doc and renders a generic count badge (or quiet activity
   * dot) on the sidebar view row and a pure StatusLight dot on the
   * activity-rail quick entry — no plugin-id special casing anywhere.
   */
  badge?: SidebarItemBadgeSpec
  /**
   * Independent top-level Activity Rail entry: the host promotes this screen
   * item out of the Views space into its own Activity Rail button, keeping
   * its highlight, space memory, and list entry
   * strictly mutually exclusive with the Views space — no plugin-id special
   * casing anywhere. Rendering still requires the referenced screen to exist
   * among the enabled plugin's contributions (a disabled plugin's items vanish
   * with its contributions), and navigation goes through standard host routing.
   */
  quickEntry?: boolean
}

// 2. screen (full-screen custom view, supports left/right split view side by side)

/** Valid live status light tones for declarative workspace tab item status (mirrors `@helmx/ui` `STATUS_LIGHT_TONES`; `null`/omitted = calm). */
export const WORKSPACE_TAB_STATUS_TONES = [
  'working',
  'background',
  'blocked',
  'done',
  'failed',
  'aborted',
  'pending',
  'idle',
] as const

export type WorkspaceTabStatusTone = (typeof WORKSPACE_TAB_STATUS_TONES)[number]

/**
 * Discrete entry inside a public doc array for `ScreenSpec.activity` and
 * `workspaceTabs.itemStatus`. Strictly discrete fields — NEVER millisecond timestamps
 * or high-frequency telemetry.
 */
export interface ScreenActivityItem {
  /** Stable identifier within the screen (matched against `params[keyParam]` for multi-doc tabs). */
  id: string
  /** Optional human-readable display title (string or LocalizedText; falls back to `id`). */
  title?: LocalizedText
  /** Optional concise secondary line (e.g. target node/endpoint, short error/result preview). */
  subtitle?: LocalizedText
  /** Optional HelmxIcon name overriding `workspaceTabs.itemIcon` / `screen.icon`. */
  icon?: string
  /** Live status light tone (`null`/omitted = calm, excluded from Global Activity Overview). */
  statusTone?: WorkspaceTabStatusTone | null
  /** Optional localized status label (tooltip on tab light / status text in Activity Overview). */
  statusLabel?: LocalizedText
  /**
   * Optional explicit deep-link `sp.*` query params merged over `defaultParams` and
   * `{ [itemParam]: item.id }`.
   */
  params?: Record<string, string>
}

/** Zero-breaking alias for existing multi-doc tab status producers (e.g. `builtin:terminal`). */
export type WorkspaceTabStatusItem = ScreenActivityItem

/** Dismissible tones supported by declarative plugin activity `markRead`. */
export const SCREEN_ACTIVITY_MARK_READ_TONES = ['done', 'failed'] as const
export type ScreenActivityMarkReadTone = (typeof SCREEN_ACTIVITY_MARK_READ_TONES)[number]

/**
 * Declarative host-invocable mark-read action for plugin activity items
 * (shared by `ScreenSpec.activity` and `ScreenSpec.workspaceTabs.itemStatus`;
 * zero plugin-ID hardcoding on the host).
 */
export interface ScreenActivityMarkReadSpec {
  /** Action ID registered by this plugin (invoked via `invokePluginAction(pluginId, actionId, input)`). */
  actionId: string
  /** Input field receiving the activity item's `id` (defaults to `'id'`; e.g. `'runId'`). */
  itemIdParam?: string
  /** Optional boolean input field set to `true` for batch mark-all-read (e.g. `'all'`). */
  allParam?: string
  /** Activity status tones eligible for mark-read (defaults to `['done']`; e.g. `['done', 'failed']`). */
  tones?: ScreenActivityMarkReadTone[]
}

export interface ScreenActivitySpec {
  /** Plugin public doc name containing the `ScreenActivityItem[]` array. */
  doc: string
  /** Top-level array field on the doc (defaults to `'items'`). */
  itemsField?: string
  /**
   * Optional `sp.*` param key used both to build `{ [itemParam]: item.id }` deep links
   * and for member-level viewport viewing checks (e.g. `'run'`, `'edit'`).
   */
  itemParam?: string
  /**
   * Optional static `sp.*` query params merged underneath `itemParam` and `item.params`
   * when navigating to an item (e.g. `{ tab: 'runs' }`).
   */
  defaultParams?: Record<string, string>
  /**
   * Opt-in to host `useQuietNotifier` background browser notifications on transitions into
   * `blocked` | `done` | `failed`. Defaults to `false` so plugins already emitting
   * `NotificationEvent` directly (e.g. `builtin:workflow`) never double-notify.
   */
  quietNotify?: boolean
  /** Optional declarative mark-read action so host Activity/Omnibox preview can dismiss unread items. */
  markRead?: ScreenActivityMarkReadSpec
}

/**
 * Declarative doc-driven status light contract for multi-document workspace tabs:
 * the host subscribes to `doc` in global SSE `pluginDocs` and resolves each tab's
 * status light purely from `WorkspaceTabStatusItem` entries — so background, hidden
 * (`<Activity mode="hidden">`), evicted, and unvisited restored tabs stay live
 * without mounting or focusing the screen.
 */
export interface ScreenWorkspaceTabItemStatusSpec {
  /** Plugin public doc name containing the `WorkspaceTabStatusItem[]` array (e.g. `'summary'`). */
  doc: string
  /** Top-level array field on the doc (defaults to `'items'`; e.g. `'terminals'`). */
  itemsField?: string
  /** Optional key in `workspaceTabs.keyParams` matched against `item.id` (defaults to `keyParams[0]`). */
  keyParam?: string
  /**
   * Opt-in authoritative existence contract: when `true`, the doc array MUST represent the
   * complete live instance set (populated synchronously before `service.start()` completes;
   * offline or un-reconciled instances remain listed with an offline/starting status rather
   * than emitting an empty placeholder array). The host automatically prunes non-dirty
   * document tabs, right-stage frames, and `recentlyClosed` entries whose item is missing
   * on initial scene reconciliation or removed in subsequent doc updates.
   */
  pruneMissing?: boolean
  /** Optional declarative mark-read action so host Activity/Omnibox preview can dismiss unread items. */
  markRead?: ScreenActivityMarkReadSpec
}

/** Declarative multi-document workspace tab flattening spec for a plugin screen. */
export interface ScreenWorkspaceTabsSpec {
  /** Ordered non-empty unique `sp.*` param keys forming a document tab identity (e.g. `['vault', 'path']`). */
  keyParams: string[]
  /** Non-empty unique subset of `keyParams` that MUST be present & non-empty to spawn a document tab instead of the screen's base/index tab (e.g. `['path']`). Defaults to all `keyParams`. */
  requiredKeyParams?: string[]
  /** Default HelmxIcon name for document tabs before the screen reports a dynamic `tabIcon` (e.g. `'file-text'`). */
  itemIcon?: string
  /** Optional key in `keyParams` whose basename is used as immediate fallback tab label before dynamic `tabTitle` arrives (e.g. `'path'`). */
  titleParam?: string
  /** Optional declarative doc-driven live status light contract for peer document tabs. */
  itemStatus?: ScreenWorkspaceTabItemStatusSpec
}

export interface ScreenSpec extends UiSpecBase {
  label: LocalizedText
  icon?: string
  /** Optional display copy describing the screen (resolved by the active UI locale). */
  description?: LocalizedText
  /** Optional search keywords for Omnibox indexing (trimmed non-empty strings). */
  keywords?: string[]
  /** Opt-in: flatten document sub-routes of this screen into peer host workspace tabs. */
  workspaceTabs?: ScreenWorkspaceTabsSpec
  /** Opt-in: publish active/attention screen items to Global Activity Overview and host attention chrome. */
  activity?: ScreenActivitySpec
}

// 3. timeline.renderer (take over timeline entries by entry kind / metadata)
export interface TimelineRendererSpec extends UiSpecBase {
  /** Priority descending; same priority keeps contribution order, default 0. */
  priority?: number
  /** Entry kinds to take over; omit to take over all. */
  kinds?: string[]
  /** Take over entries whose entry.data.renderer equals this value (AND with kinds). */
  matchMeta?: { renderer: string }
  /** When true, adjacent timeline entries matched by this same renderer merge into a single card receiving `entries`. */
  coalesceAdjacent?: boolean
}

// 3.5 markdown.codeBlock (take over markdown code block rendering by fenced language)
export interface MarkdownCodeBlockSpec extends UiSpecBase {
  /** Fenced languages to take over (e.g. ['ui', 'json-render'], ['mermaid']; must be non-empty, no duplicates). */
  languages: string[]
  /** Priority descending; same priority keeps contribution order, default 0. On same-language multi-plugin conflicts the highest priority wins, ties go to the earlier contribution. */
  priority?: number
  /** Component reference (requires the plugin definition to provide clientRoot); falls back to a plain code block when no matching registration exists or the plugin is disabled. */
  client: ClientComponentRef
}

/** Standard props received by markdown.codeBlock components. */
export interface MarkdownCodeBlockProps {
  /** Lower-cased fenced language (exact match with declared languages; no substring/prefix matching). */
  language: string
  /** Raw code block text (trailing newline stripped; not parsed in any way — JSON validity is up to the component). */
  code: string
  /** Owning conversation context (undefined when rendered without a conversation). */
  conversationId?: number
  /** Visual chrome density (`'standalone'` default; `'embedded'` omits outer wrapper/header inside `<MarkdownEditor />`). */
  chrome?: 'standalone' | 'embedded'
  /** When `true`, interactive blocks disable mutating actions/submissions during editor preview. */
  readOnlyPreview?: boolean
}

// 4. tool.view (take over tool-call inline cards by toolName)
export interface ToolViewSpec extends UiSpecBase {
  priority?: number
  toolNames: string[]
  /**
   * Replaces the default row. Render `@helmx/ui` TimelineRow and pass through
   * `ToolViewProps.disclosure` so the host's input/output opens from the shared row.
   */
  replaceRow?: boolean
  /**
   * When true, keeps this tool view foldable inside `<StepGroup>` (and out of the
   * top-level conversation outline) instead of splitting step groups as a standalone milestone card.
   */
  foldable?: boolean
}

// 5. composer.completer
/**
 * Completions only insert text; they never execute commands carried by
 * candidates. Item labels are runtime data produced by plugin actions/docs
 * (not registration-time display metadata), so they stay plain strings.
 */
export interface ComposerCompletionItem {
  id: string
  label: string
  insertText: string
  hint?: string
  icon?: string
  reference?: ContextReference
}

/** Query actions receive only text and context identity (real conversations pass conversationId; the standby draft state may pass profileId). */
export interface ComposerCompletionQuery {
  query: string
  conversationId?: number
  profileId?: string
}

export interface ComposerCompletionResult {
  items: ComposerCompletionItem[]
}

/** Allowed composer completer trigger prefixes ('/' is reserved for host commands and skills). */
export const COMPOSER_COMPLETER_TRIGGERS = ['@', '#', ':'] as const
export type ComposerCompleterTrigger = (typeof COMPOSER_COMPLETER_TRIGGERS)[number]

/** Document source kinds supported by `ComposerCompletionSource`. */
export const COMPOSER_COMPLETER_DOC_KINDS = ['doc', 'sessionDoc'] as const
export type ComposerCompleterDocKind = (typeof COMPOSER_COMPLETER_DOC_KINDS)[number]

/** Document sources only read the contributing plugin's own public docs; itemsField is the top-level array field name. */
export type ComposerCompletionSource =
  | { kind: 'action'; actionId: string; actionPluginId?: string }
  | { kind: ComposerCompleterDocKind; name: string; itemsField: string }

/** Explicit semantic capability purpose optionally declared on a `composer.completer` contribution. */
export const COMPOSER_COMPLETER_PURPOSES = ['workspace-files'] as const
export type ComposerCompleterPurpose = (typeof COMPOSER_COMPLETER_PURPOSES)[number]

/** Completions are rendered uniformly by the host and accept no client callbacks or views. '/' is reserved for commands and skills. */
export interface ComposerCompleterSpec extends Omit<UiSpecBase, 'client'> {
  label: LocalizedText
  /** Optional HelmxIcon name for category directory and group headers. */
  icon?: string
  trigger: ComposerCompleterTrigger
  priority?: number
  source: ComposerCompletionSource
  /** Explicit semantic capability purpose so host surfaces (such as Omnibox) can discover it without plugin-ID hardcoding. */
  purpose?: ComposerCompleterPurpose
}

// 6. workbench.panel (conversation-aware right-drawer panel)
export interface WorkbenchPanelBadgeSpec {
  /** Subscribed public doc name of this plugin. */
  doc: string
  /** Global numeric counter field name (reads docValue[countField]). */
  countField?: string
  /** Global badge tone field name (reads docValue[toneField], values: 'warn' | 'accent' | 'neutral'). */
  toneField?: string
  /**
   * Field name of the stats map indexed by conversation ID (reads
   * docValue[byConversationField][String(conversationId)], shaped as
   * { count: number; tone?: 'warn' | 'accent' | 'neutral'; footerText?: LocalizedText }).
   */
  byConversationField?: string
}

/** Single source of truth of allowed top-level keys on `WorkbenchPanelBadgeSpec`. */
export const WORKBENCH_PANEL_BADGE_FIELDS = [
  'doc',
  'countField',
  'toneField',
  'byConversationField',
] as const satisfies readonly (keyof WorkbenchPanelBadgeSpec)[]

export type WorkbenchPanelBadgeField = (typeof WORKBENCH_PANEL_BADGE_FIELDS)[number]

type _AssertAllWorkbenchBadgeFieldsListed =
  Exclude<keyof WorkbenchPanelBadgeSpec, WorkbenchPanelBadgeField> extends never ? true : never
const _assertAllWorkbenchBadgeFieldsListed: _AssertAllWorkbenchBadgeFieldsListed = true
void _assertAllWorkbenchBadgeFieldsListed

/** Container layout mode for `workbench.panel`: 'padded' (default scrolled padding) or 'full-bleed' (edge-to-edge canvas). */
export const WORKBENCH_PANEL_LAYOUTS = ['padded', 'full-bleed'] as const
export type WorkbenchPanelLayout = (typeof WORKBENCH_PANEL_LAYOUTS)[number]

/** Initial width hint when opening a `workbench.panel` on desktop when the user has not manually resized the right stage. */
export const WORKBENCH_PANEL_WIDTHS = ['compact', 'wide'] as const
export type WorkbenchPanelWidth = (typeof WORKBENCH_PANEL_WIDTHS)[number]

/** Explicit semantic capability purpose for a `workbench.panel` (opt-in host discovery contract; avoids plugin-id or visual/layout heuristics). */
export const WORKBENCH_PANEL_PURPOSES = ['workspace-changes'] as const
export type WorkbenchPanelPurpose = (typeof WORKBENCH_PANEL_PURPOSES)[number]

export interface WorkbenchPanelSpec extends UiSpecBase {
  label: LocalizedText
  icon?: string
  order?: number
  /** Container layout mode inside the right workbench surface (defaults to 'padded'). */
  layout?: WorkbenchPanelLayout
  /** Preferred desktop right-stage width when first opened without a stored drag ratio (defaults to 'compact'). */
  preferredWidth?: WorkbenchPanelWidth
  /** Explicit semantic capability purpose for host-to-workbench deep links (e.g. `'workspace-changes'`). */
  purpose?: WorkbenchPanelPurpose
  /** Dynamic badge and status bar config (drives workbench drawer tab counts, footer summaries and the top bar "Workbench" aggregate badge). */
  badge?: WorkbenchPanelBadgeSpec
}

// 7. commandPalette (⌘K) & settings.panel
export interface CommandSpec extends UiSpecBase {
  title: LocalizedText
  icon?: string
  /** Trigger word without /; also derives the composer slash menu. Must not override host reserved commands. */
  slash?: string
  /** When true (requires `slash`), `/<slash> <args>` accepts trailing freeform text instead of matching exact empty args only. */
  acceptsArgs?: boolean
  /** Target input field name populated from trailing args when invoking the bound action without a local handler (requires `acceptsArgs: true`). */
  argField?: string
  /** Display copy describing the command (resolved by the active UI locale). */
  description?: LocalizedText
  /** Short display shortcut label shown in the command palette and shortcuts modal (e.g. 'Ctrl+.', or screen-scoped bare 'N' when `screenIds` is non-empty; max 32 chars). */
  shortcut?: string
  /** Quick commands reuse the ctx.action endpoint. */
  actionId?: string
  actionPluginId?: string
  input?: Record<string, unknown>
  /** Declarative navigation target (trimmed non-empty string, max 512 chars, same syntax as `SidebarItemSpec.target`). */
  target?: string
  keywords?: string[]
  /** Optional Omnibox surfaces where this command has context affinity (non-empty unique list when declared). */
  surfaces?: OmniboxSurfaceKind[]
  /** Optional screen IDs where this command has context affinity (non-empty trimmed unique strings when declared). */
  screenIds?: string[]
}

export interface SettingsPanelSpec extends UiSpecBase {
  label: LocalizedText
  order?: number
  /** Optional display copy describing the settings panel (resolved by the active UI locale). */
  description?: LocalizedText
  /** Optional search keywords for Omnibox indexing (trimmed non-empty strings). */
  keywords?: string[]
}

/** Injects content into a named sub-slot of another plugin. */
export interface PluginSlotContributionSpec extends UiSpecBase {
  /** <ownerPluginId>/<slotName>, must contain exactly one /. */
  target: string
  /** Component reference (requires the plugin definition to provide clientRoot or prebuiltClientDir; slots only support the client track). */
  client: ClientComponentRef
  order?: number
  priority?: number
}

/** Namespace reserved by the host Profile detail drawer extension sub-slot (does not imply a builtin:profile plugin exists). */
export const PROFILE_DETAIL_SECTION_SLOT = 'builtin:profile/detail-section' as const

/** Namespace reserved by the host model provider detail drawer extension sub-slot (does not imply a builtin:model plugin exists). */
export const MODEL_PROVIDER_DETAIL_SECTION_SLOT = 'builtin:model/provider-detail-section' as const

/** Namespace reserved by the host node center; does not imply a builtin:node plugin exists. */
export const NODE_DETAIL_SECTION_SLOT = 'builtin:node/detail-section' as const

/** Namespace reserved by the host composer status row; does not imply a builtin:composer plugin exists.
 * Contribution components receive ComposerStatusSlotProps (real conversations
 * pass ComposerScopeProps with conversation + composer; standby drafts pass
 * effectiveModel + profileId) and render next to the read-only context usage
 * state; metrics such as builtin:token-speed and builtin:magpie quota
 * indicators are contributed through this slot; on mobile they also stay in
 * the toolbar status area (not folded into the more menu). */
export const COMPOSER_STATUS_SLOT = 'builtin:composer/status' as const

/** Namespace reserved by the host composer interactive toolbar; does not imply a builtin:composer plugin exists.
 * Intended strictly for compact active-state pills or minimal inline indicators inside
 * `.composer-toolbar-left` next to `ModelPicker` (real conversations pass
 * `conversation` + `composer`; standby drafts pass `effectiveModel`, `profileId`,
 * per-draft `draftMeta`, `setDraftMeta`, and `disabled`). */
export const COMPOSER_TOOLBAR_SLOT = 'builtin:composer/toolbar' as const

/** Namespace reserved by the host composer unified `+` menu; does not imply a builtin:composer plugin exists.
 * Intended for mode toggles and action items (`DropdownMenuItem`) mounted inside the unified
 * composer `+` DropdownMenu (real conversations pass `conversation` + `composer` + `onCloseMenu`;
 * standby drafts pass `effectiveModel`, `profileId`, `draftMeta`, `setDraftMeta`, `disabled`, and `onCloseMenu`). */
export const COMPOSER_MENU_SLOT = 'builtin:composer/menu' as const

/** Namespace reserved by the host composer top tray; does not imply a builtin:composer plugin exists.
 * Contribution components receive ComposerScopeProps (conversation + composer)
 * and render directly above the AskDock (not folded into a more menu on either
 * desktop or mobile); with nothing in flight they should return null to zero
 * the height. */
export const COMPOSER_DOCK_SLOT = 'builtin:composer/dock' as const

/** Namespace reserved by the host conversation overview card metadata area; does not imply a builtin:overview plugin exists.
 * Read-only badge/link pills (e.g. task number + column link) are contributed via ctx.ui.slot; heavy actions belong in the plugin's own screen/drawer. */
export const OVERVIEW_CARD_META_SLOT = 'builtin:overview/card-meta' as const

/** Namespace reserved by the host artifact and workspace-file preview toolbar (modal and right-stage surface); does not imply a builtin:preview plugin exists.
 * Contribution components receive PreviewToolbarSlotProps and render compact sm (28px) action buttons next to copy/download. */
export const PREVIEW_TOOLBAR_SLOT = 'builtin:preview/toolbar' as const

/** Single source of truth of the 9 host-reserved sub-slot target identifiers. */
export const HOST_SLOT_TARGETS = [
  PROFILE_DETAIL_SECTION_SLOT,
  MODEL_PROVIDER_DETAIL_SECTION_SLOT,
  NODE_DETAIL_SECTION_SLOT,
  COMPOSER_STATUS_SLOT,
  COMPOSER_TOOLBAR_SLOT,
  COMPOSER_MENU_SLOT,
  COMPOSER_DOCK_SLOT,
  OVERVIEW_CARD_META_SLOT,
  PREVIEW_TOOLBAR_SLOT,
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

/** Single read-only protocol catalog of the 9 real host-mounted sub-slots. */
export const HOST_SLOT_CATALOG = Object.freeze([
  Object.freeze({
    target: PROFILE_DETAIL_SECTION_SLOT,
    ownerPluginId: 'builtin:profile',
    slotName: 'detail-section',
    mode: 'list',
    propsType: 'ProfileDetailSlotProps',
    conversationContext: 'none',
    description: 'Profile detail drawer extension section',
  }),
  Object.freeze({
    target: MODEL_PROVIDER_DETAIL_SECTION_SLOT,
    ownerPluginId: 'builtin:model',
    slotName: 'provider-detail-section',
    mode: 'list',
    propsType: 'ModelProviderDetailSlotProps',
    conversationContext: 'none',
    description: 'Model provider detail drawer extension section',
  }),
  Object.freeze({
    target: NODE_DETAIL_SECTION_SLOT,
    ownerPluginId: 'builtin:node',
    slotName: 'detail-section',
    mode: 'list',
    propsType: 'NodeDetailSlotProps',
    conversationContext: 'none',
    description: 'Existing node detail drawer extension section',
  }),
  Object.freeze({
    target: COMPOSER_STATUS_SLOT,
    ownerPluginId: 'builtin:composer',
    slotName: 'status',
    mode: 'list',
    propsType: 'ComposerStatusSlotProps',
    conversationContext: 'optional',
    description: 'Read-only telemetry row below composer (persisted conversation or standby draft)',
  }),
  Object.freeze({
    target: COMPOSER_TOOLBAR_SLOT,
    ownerPluginId: 'builtin:composer',
    slotName: 'toolbar',
    mode: 'list',
    propsType: 'ComposerToolbarSlotProps',
    conversationContext: 'optional',
    description: 'Compact interactive input controls inside composer toolbar (persisted conversation or standby draft)',
  }),
  Object.freeze({
    target: COMPOSER_MENU_SLOT,
    ownerPluginId: 'builtin:composer',
    slotName: 'menu',
    mode: 'list',
    propsType: 'ComposerMenuSlotProps',
    conversationContext: 'optional',
    description: 'Action and mode items inside the composer unified + dropdown menu (persisted conversation or standby draft)',
  }),
  Object.freeze({
    target: COMPOSER_DOCK_SLOT,
    ownerPluginId: 'builtin:composer',
    slotName: 'dock',
    mode: 'list',
    propsType: 'ComposerScopeProps',
    conversationContext: 'required',
    description: 'In-flight activity tray directly above AskDock in the composer',
  }),
  Object.freeze({
    target: OVERVIEW_CARD_META_SLOT,
    ownerPluginId: 'builtin:overview',
    slotName: 'card-meta',
    mode: 'list',
    propsType: 'OverviewCardMetaSlotProps',
    conversationContext: 'required',
    description: 'Read-only metadata pill area on conversation overview cards',
  }),
  Object.freeze({
    target: PREVIEW_TOOLBAR_SLOT,
    ownerPluginId: 'builtin:preview',
    slotName: 'toolbar',
    mode: 'list',
    propsType: 'PreviewToolbarSlotProps',
    conversationContext: 'optional',
    description: 'Compact toolbar actions inside artifact and workspace-file previews (modal and right-stage surface)',
  }),
] as const satisfies readonly HostSlotCatalogEntry[])

type _AssertAllHostSlotsCataloged =
  Exclude<HostSlotTarget, (typeof HOST_SLOT_CATALOG)[number]['target']> extends never
    ? true
    : never
const _assertAllHostSlotsCataloged: _AssertAllHostSlotsCataloged = true
void _assertAllHostSlotsCataloged

/** Only mounted for existing model providers; contains no API keys or plugin secrets. */
export interface ModelProviderDetailSlotProps {
  /** Provider ID currently inspected in the drawer (empty string only in new-custom creation mode). */
  providerId: string
  /** Owning plugin ID when the provider is plugin-managed (e.g. builtin:magpie). */
  pluginId?: string
  /** Whether the provider model catalog is dynamically contributed at runtime. */
  isDynamic: boolean
  /** Whether the drawer is creating a brand-new custom provider. */
  isNew: boolean
}

/** Only mounted for existing nodes; contains no node access tokens or other credentials. */
export interface NodeDetailSlotProps {
  nodeId: string
  isLocal: boolean
  isOnline: boolean
  isNew: boolean
}

/** Generic props passed to plugin client.tsx components for the target: PROFILE_DETAIL_SECTION_SLOT sub-slot (without concrete plugin business fields). */
export interface ProfileDetailSlotProps {
  /** The single Profile ID currently being viewed/edited (empty string in create mode). */
  profileId: string
  /** Whether the drawer is in new-Profile mode (not yet persisted). */
  isNew: boolean
  /** Whether the host drawer is in a saving/deleting disabled state. */
  disabled: boolean
}

/** Props passed to plugin client.tsx components for the target: OVERVIEW_CARD_META_SLOT sub-slot (read-only metadata pills on a host conversation overview card). */
export interface OverviewCardMetaSlotProps {
  /** Root conversation of the overview card. */
  rootConversation: ConversationSummary
  /** All conversation IDs in this tree (root included). */
  memberIds: ReadonlyArray<number>
}

/** Backing source currently displayed inside a host file or artifact preview. */
export type PreviewToolbarSlotSource =
  | {
      readonly kind: 'artifact'
      readonly artifactId: string
      readonly conversationId?: number
    }
  | {
      readonly kind: 'workspace-file'
      readonly conversationId: number
      readonly path: string
      readonly resolvedPath?: string
      readonly nodeId?: string
    }

/** Props passed to plugin client.tsx components for the target: PREVIEW_TOOLBAR_SLOT sub-slot. */
export interface PreviewToolbarSlotProps {
  /** Backing preview source (artifact or workspace file). */
  readonly source: PreviewToolbarSlotSource
  /** Display filename (basename for workspace files, metadata name or ID for artifacts). */
  readonly name: string
  /** Resolved MIME type (empty string when unknown). */
  readonly mime: string
  /** Whether the previewed file is treated as Markdown. */
  readonly markdown: boolean
  /** Whether the preview payload has finished loading without error. */
  readonly loaded: boolean
  /** Whether the text payload exceeded the inline preview text limit (1 MiB). */
  readonly textExceeded?: boolean
  /** Surface presentation (`modal` for PreviewModalShell, `surface` for PreviewSurfaceShell). */
  readonly surface: 'modal' | 'surface'
}

/** commandPalette `target` wire limit; the registration boundary already rejects violations, this is the read-side guard. */
const COMMAND_TARGET_MAX_LENGTH = 512
const COMMAND_SCREEN_ID_MAX_LENGTH = 256
const COMMAND_SINGLE_LINE_CONTROL_RE = /[\r\n\t\x00-\x1f\x7f]/

/** `UI_SURFACES.commandPalette.normalize`: canonicalizes valid non-reserved `shortcut` (allowing bare single-letter keys only when `screenIds` is non-empty), trims single-line `target`, and strips malformed `surfaces`/`screenIds` instead of trusting raw wire values. */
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
    const rawSurfaces = rawSpec['surfaces']
    if (
      !Array.isArray(rawSurfaces) ||
      rawSurfaces.length === 0 ||
      !rawSurfaces.every((item) => isOmniboxSurfaceKind(item)) ||
      new Set(rawSurfaces).size !== rawSurfaces.length
    ) {
      const { surfaces: _ignored, ...rest } = spec
      spec = rest
    }
  }
  if (Object.hasOwn(rawSpec, 'screenIds')) {
    const rawScreenIds = rawSpec['screenIds']
    if (
      !Array.isArray(rawScreenIds) ||
      rawScreenIds.length === 0 ||
      !rawScreenIds.every(
        (item) =>
          typeof item === 'string' &&
          item.length >= 1 &&
          item.length <= COMMAND_SCREEN_ID_MAX_LENGTH &&
          item === item.trim() &&
          !COMMAND_SINGLE_LINE_CONTROL_RE.test(item),
      ) ||
      new Set(rawScreenIds).size !== rawScreenIds.length
    ) {
      const { screenIds: _ignored, ...rest } = spec
      spec = rest
    }
  }
  if (Object.hasOwn(rawSpec, 'shortcut')) {
    const rawShortcut = rawSpec['shortcut']
    const allowBareKey = Array.isArray(spec.screenIds) && spec.screenIds.length > 0
    const parsed =
      typeof rawShortcut === 'string'
        ? parsePluginCommandShortcut(rawShortcut, { allowBareKey })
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

function isWorkbenchPanelPurpose(value: unknown): value is WorkbenchPanelPurpose {
  return typeof value === 'string' && (WORKBENCH_PANEL_PURPOSES as readonly string[]).includes(value)
}

/** `UI_SURFACES['workbench.panel'].normalize`: strips unknown or non-string `purpose` values instead of trusting raw wire payloads. */
function normalizeWorkbenchPanelSpec(baseUnknown: unknown, rawSpec: Record<string, unknown>): WorkbenchPanelSpec {
  let spec = baseUnknown as WorkbenchPanelSpec
  if (Object.hasOwn(rawSpec, 'purpose') && !isWorkbenchPanelPurpose(rawSpec['purpose'])) {
    const { purpose: _ignored, ...rest } = spec
    spec = rest
  }
  return spec
}

// ---------------------------------------------------------------------------
// UI surface registry: the single descriptor every ctx.ui contract derives from
// ---------------------------------------------------------------------------

/**
 * Serialized UI contribution (element of the ui array in event snapshots):
 * surface is the extension point name (e.g. 'sidebar.item', 'screen', 'timeline.renderer').
 */
export interface PluginUiContribution {
  pluginId: string
  surface: string
  spec: unknown
}

/**
 * Single source of truth of every `ctx.ui` extension surface, keyed by the wire
 * `surface` name (the identity carried by `PluginUiContribution` on HTTP/SSE).
 * Each descriptor binds the `ctx.ui.<method>` registration method and the phase
 * of the surface's dedicated `registerUi` checks relative to the shared scope /
 * client-reference checks (`early` runs before them, `late` right after; see
 * kernel `ui-spec-validators.ts`). An optional `normalize` hook is applied to
 * the spec when narrowing wire contributions.
 *
 * `UiSurfaceSpecs` below is the type-level half (spec type per surface); both are
 * locked bi-directionally at compile time, and the ctx.ui method set
 * (`PluginUiRegistry`), the known contribution union, the surface / method name
 * lists, the kernel's TypeBox schema table (`UI_SPEC_SCHEMAS`) and its validator
 * dispatch are all derived from this table — adding a surface means one entry
 * here plus one line in `UiSurfaceSpecs`, with no other hand-synced lists.
 */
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
/** When the surface's dedicated checks run inside `registerUi`: before (`early`) or after (`late`) the shared scope / client-reference checks. */
export type UiSurfacePhase = UiSurfaceDescriptor['phase']

/** Spec type per surface (type-level half of `UI_SURFACES`; keys are locked bi-directionally with `UiSurfaceName`). */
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

type _AssertSurfacesMatchSpecs = AssertExact<UiSurfaceName, keyof UiSurfaceSpecs>
const _assertSurfacesMatchSpecs: _AssertSurfacesMatchSpecs = true
void _assertSurfacesMatchSpecs

/** Known wire surface names in declaration order (derived from `UI_SURFACES`; keys of a frozen object). */
export const KNOWN_PLUGIN_UI_SURFACES: readonly UiSurfaceName[] = Object.keys(UI_SURFACES) as UiSurfaceName[]

/** ctx.ui registration method names in declaration order (derived from `UI_SURFACES`). */
export const PLUGIN_UI_METHOD_NAMES: readonly UiSurfaceMethodName[] = KNOWN_PLUGIN_UI_SURFACES.map(
  (surface) => UI_SURFACES[surface].method,
)

/**
 * Known UI contributions of the discriminated union (derived from `UI_SURFACES`
 * and `UiSurfaceSpecs`): covers every registered surface so consumers (e.g.
 * groupUiContributions) can skip `as unknown as` casts after the guard.
 */
export type KnownPluginUiContribution = {
  [S in UiSurfaceName]: { pluginId: string; surface: S; spec: UiSurfaceSpecs[S] }
}[UiSurfaceName]

/** ctx.ui: one registration method per `UI_SURFACES` entry, keyed by the descriptor's method name with the spec type resolved through `UiSurfaceSpecs`. */
export type PluginUiRegistry = {
  [S in UiSurfaceName as (typeof UI_SURFACES)[S]['method']]: (spec: UiSurfaceSpecs[S]) => void
}

const UI_SURFACE_INDEX: ReadonlyMap<string, UiSurfaceDescriptor> = new Map(
  KNOWN_PLUGIN_UI_SURFACES.map((surface) => [surface, UI_SURFACES[surface]]),
)

/** Descriptor of a known wire surface; unknown names (including prototype keys such as `__proto__`) return undefined. */
function findUiSurface(surface: string): UiSurfaceDescriptor | undefined {
  return UI_SURFACE_INDEX.get(surface)
}

/**
 * Validate and narrow a PluginUiContribution: checks the surface against
 * `UI_SURFACES` and a non-null plain-object spec, then returns the
 * discriminated-union member (applying the surface's `normalize` hook);
 * unknown surfaces or non-plain-object specs return undefined.
 */
export function parsePluginUiContribution(
  item: PluginUiContribution,
): KnownPluginUiContribution | undefined {
  if (item === null || typeof item !== 'object') return undefined
  const { pluginId, surface } = item
  if (typeof pluginId !== 'string' || typeof surface !== 'string') return undefined
  const rawSpec = item.spec
  if (!isPlainObject(rawSpec)) return undefined
  const descriptor = findUiSurface(surface)
  if (descriptor === undefined) return undefined
  const spec = 'normalize' in descriptor ? descriptor.normalize(item.spec, rawSpec) : item.spec
  // The descriptor lookup above is the runtime guard the cast rests on: spec is UiSurfaceSpecs[surface].
  return { pluginId, surface, spec } as KnownPluginUiContribution
}

// ---------------------------------------------------------------------------
// Standard component props (pure data shapes, consumed by client.tsx
// implementations and passed by the host; no React types imported)
// ---------------------------------------------------------------------------

/** screen: full-screen custom view (supports left/right split view side by side). */
export interface ScreenProps {
  pluginId: string
  screenId: string
  isSplit: boolean
  params: Readonly<Record<string, string>>
  /** undefined deletes the key; default replaces history, explicit push appends a new entry. */
  setParams(patch: Record<string, string | undefined>, options?: { push?: boolean }): void
}

/**
 * Screen params scope exposed by useScreenParams() inside a full-screen screen
 * component tree: the host ScreenHost establishes it around the mounted view
 * (main and split panes each bind their own scope; the URL hash stays the
 * single source of truth — params are the pane target's sp. / ssp. namespace
 * values, setParams is the very same implementation ScreenProps carries, no
 * second write path). Returns null outside a full-screen screen (e.g. a
 * component reused inside settings.panel) — honest absence, never a
 * fabricated no-op.
 */
export interface ScreenParamsScope {
  /** Deep-link params of the pane this component tree is mounted in (sp.* / ssp.* namespace). */
  readonly params: Readonly<Record<string, string>>
  /** Same contract as ScreenProps.setParams (bound to the owning pane). */
  setParams(patch: Record<string, string | undefined>, options?: { push?: boolean }): void
  /** Whether this component tree is mounted in the right split pane. */
  readonly isSplit: boolean
}

/** timeline.renderer: takes over rendering of a single timeline entry (or coalesced adjacent entries). */
export interface TimelineRendererProps {
  entry: ConversationEntry
  /** Present when the renderer spec enables `coalesceAdjacent` and 1+ entries were grouped into this card. */
  entries?: ReadonlyArray<ConversationEntry>
  conversationId: number
}

/** Host-owned input/output disclosure for a replacing tool view. */
export interface ToolViewDisclosure {
  open: boolean
  controls: string
  /** Accessible action name for the disclosure control. */
  label: string
  onToggle: () => void
}

/** tool.view: tool call data plus the host disclosure for replaceRow. */
export interface ToolViewProps {
  disclosure?: ToolViewDisclosure
  callId: string
  toolName: string
  input?: unknown
  status: 'running' | 'done' | 'error'
  result?: unknown
  /** Bounded UI presentation metadata persisted on toolResult.details (never carries bulky structuredOutput). */
  presentationMeta?: Readonly<Record<string, unknown>>
  /** Present when the result is a truncated preview from the detail endpoint; plugins must not treat result as the full original text. */
  resultTruncation?: ToolResultTruncation
  isError?: boolean
  startedAt?: number
  durationMs?: number
  artifactRef?: string
  conversationId: number
}

export interface ComposerController {
  readonly draft: string
  readonly attachments: ReadonlyArray<ConversationAttachmentRef>
  readonly sending: boolean
  setDraft(text: string): void
  insertText(text: string): void
  /** Omits text to submit the current draft with attachments; explicit text does not consume the original draft. Must reject on failure. */
  submit(text?: string, options?: { whenBusy?: WhenBusy }): Promise<void>
}

/** composer.pill / composer.widget: composer area extensions. */
export interface ComposerScopeProps {
  conversation: ConversationSummary
  composer: ComposerController
}

/** COMPOSER_STATUS_SLOT: real conversations pass ComposerScopeProps; standby drafts pass effectiveModel + profileId. */
export interface ComposerStatusSlotProps {
  conversation?: ConversationSummary
  composer?: ComposerController
  /** Effective model reference ('provider/model' or 'tier/<id>') on standby drafts before persistence. */
  effectiveModel?: string
  /** Profile ID on standby drafts before persistence. */
  profileId?: string
}

/** COMPOSER_TOOLBAR_SLOT: compact interactive input controls inside `.composer-toolbar-left`. */
export interface ComposerToolbarSlotProps {
  conversation?: ConversationSummary
  composer?: ComposerController
  /** Effective model reference ('provider/model' or 'tier/<id>') on standby drafts before persistence. */
  effectiveModel?: string
  /** Profile ID on standby drafts before persistence. */
  profileId?: string
  /** Per-draft input metadata map carried onto the first `submitInput` on standby drafts. */
  draftMeta?: Readonly<Record<string, unknown>>
  /** Update or clear a single entry in the standby draft's `inputMeta` map (`undefined` deletes). */
  setDraftMeta?: (key: string, value: unknown) => void
  /** True when the standby draft is locked/busy or ineligible for input controls. */
  disabled?: boolean
}

/** COMPOSER_MENU_SLOT: action and mode items rendered inside the composer unified `+` DropdownMenu. */
export interface ComposerMenuSlotProps extends ComposerToolbarSlotProps {
  /** Optional callback to close the host dropdown menu when a custom item needs explicit dismissal. */
  onCloseMenu?: () => void
}

/** workbench.panel: conversation-aware right-drawer panel. */
export interface WorkbenchPanelProps {
  conversation: ConversationSummary
  /** Optional transient focus/deep-link parameters passed via `ctx.openWorkbench(panelId, params)`. */
  params?: Readonly<Record<string, unknown>>
  /** Optional callback reporting whether this panel currently holds unsaved local edits (persists across `<Activity mode="hidden">`; cleared on frame unmount). */
  onDirtyChange?: (dirty: boolean) => void
}

// ---------------------------------------------------------------------------
// client.tsx track: runtime contract between host and plugin components
// (pure types, no React import)
// ---------------------------------------------------------------------------

/**
 * Host context inside client.tsx components (return value of usePluginContext()):
 * all capabilities come from the real host (callAction goes through
 * POST /api/actions, openScreen/openSplitScreen go through host navigation,
 * getPluginDoc is a one-shot read); no mocks.
 * For reactive doc subscriptions use usePluginDoc from the shared module
 * (import from '@helmx/plugin-client').
 */
export interface CallActionOptions {
  pluginId?: string
  conversationId?: number
}

export interface OpenScreenOptions {
  /** Workspace tab open mode (`'preview'` replaces clean preview slot; `'pinned'` keeps open). */
  tabMode?: 'preview' | 'pinned'
  /** Browser history entry behavior (`'push'` default or `'replace'`). */
  history?: 'push' | 'replace'
  /** Optional existing target string whose workspace tab should be replaced in place (e.g. after renaming a document). */
  replaceTarget?: string
}

export interface CloseScreenOptions {
  /** Bypass any registered `onBeforeTabClose` guard (e.g. after confirming discard or deleting the resource). */
  force?: boolean
}

export interface OpenWorkspaceFileOptions {
  /** Workspace-relative or absolute node path to preview. */
  readonly path: string
  /** Target conversation supplying `(nodeId, cwd)` authorization (defaults to current slot conversation). */
  readonly conversationId?: number
  /** Optional 1-based start line to highlight and scroll into view. */
  readonly startLine?: number
  /** Optional 1-based end line of highlight range. */
  readonly endLine?: number
}

/** Optional fields for `PluginClientContext.notify` to attach body copy, a View deep-link, or a dedupe tag. */
export interface PluginNotifyOptions {
  body?: string
  /** Declarative deep-link target rendered as the host's standard "View" button (e.g. `screen:<plugin>/<screen>?k=v`). */
  view?: string
  /** Optional deduplication tag replacing any existing toast with the same tag. */
  tag?: string
}

export interface OpenAgentStandbyOptions {
  /** Open in the right stage pane (split view; degrades to primary on narrow viewports with an empty right stage). */
  split?: boolean
  /**
   * Optional structured context references to stage as removable capsules at the top
   * of the target standby composer (deduplicated against already staged references).
   */
  references?: ReadonlyArray<ContextReference>
  /**
   * Optional text to stage into the target standby composer draft (never overwrites user text):
   * - empty draft -> set to `appendText`;
   * - non-empty draft -> append on a new line unless `dedupeToken` (or `appendText.trim()`) is already present.
   */
  appendText?: string
  /** Optional idempotency token checked against the existing draft before appending (e.g. `(topics/overview.md)`). */
  dedupeToken?: string
  /**
   * Optional compute node the standby draft is bound to (e.g. a Windows node that needs its own tooling
   * installed). Blank strings are ignored; otherwise the opened standby page targets this node.
   */
  nodeId?: string
  /** Optional working directory bound to the standby draft (used together with `nodeId`; blank strings are ignored). */
  cwd?: string
}

export interface PluginClientContext {
  pluginId: string
  /** Defaults to addressing the current plugin and slot conversation; can explicitly cross plugins. */
  callAction(actionId: string, input?: unknown, options?: CallActionOptions): Promise<unknown>
  /**
   * Authenticated HTTP fetch scoped to `/api/plugins/<encodeURIComponent(pluginId)>/routes<path>`.
   * The host injects the Bearer auth token without exposing it to plugin code.
   * `path` must start with `/` and stay strictly inside this plugin's route namespace
   * (traversal or attempts to escape the namespace are explicitly rejected).
   */
  fetchRoute(path: string, init?: RequestInit): Promise<Response>
  /**
   * Requests a single-use, resource-bound WebSocket channel ticket via
   * `POST /api/plugins/<encodeURIComponent(pluginId)>/channels/<encodeURIComponent(channelId)>/ticket`.
   * The host injects Bearer auth without exposing the raw token to plugin client code.
   */
  requestChannelTicket?(
    channelId: string,
    scope?: Record<string, unknown>,
  ): Promise<{ ticket: string; expiresAt: number }>
  /** Submits input to the target or current conversation; explicitly rejects when there is none. */
  submitInput(text: string, options?: { conversationId?: number; whenBusy?: WhenBusy }): Promise<void>
  /** Opens a target on the main screen (conversation:<id> / screen:<pluginId>/<screenId> etc.). */
  openScreen(target: string, options?: OpenScreenOptions): void
  /** Closes a matching primary workspace tab by target string (e.g. after deleting a background document). */
  closeScreen?(target: string, options?: CloseScreenOptions): void
  /** Opens a target in the right stage pane (split / right-stage view). */
  openSplitScreen(target: string): void
  /** Opens an agent's standby composer (`agent:<profileId>`), optionally staging text into the unsent draft and focusing the caret at the end. */
  openAgentStandby(profileId: string, options?: OpenAgentStandbyOptions): void
  /** Opens a conversation in the right stage pane (pushes onto the right stage stack or focuses it). */
  openConversationDrawer(conversationId: number): void
  /** Opens the artifact preview modal. */
  openArtifact(artifactId: string): void
  /** Opens a workspace or node file preview in the right stage (or modal on narrow viewports). */
  openWorkspaceFile?(options: OpenWorkspaceFileOptions): Promise<boolean>
  /**
   * Opens a workbench panel in the right stage (or switches to it in-place when inspecting a conversation there).
   * - `panelId`: local panel ID registered by this plugin (automatically qualified to
   *   `plugin:<pluginId>/<panelId>`), the built-in host tab (`'artifacts'`),
   *   or an explicit `'plugin:<id>/<panel>'` target;
   * - `params`: optional focus/deep-link payload delivered via `WorkbenchPanelProps.params`.
   */
  openWorkbench(panelId?: string, params?: Record<string, unknown>): void
  /** Closes the active workbench panel (returns to conversation tab if inside a right-stage conversation, or pops/closes the workbench frame). */
  closeWorkbench(): void
  /** Sends a global notification toast. */
  notify(message: string, tone?: 'info' | 'warning' | 'error', options?: PluginNotifyOptions): void
  /** Reads the current value of this plugin's public doc (one-shot Promise; for subscription updates use the usePluginDoc shared hook). */
  getPluginDoc(docName: string, pluginId?: string): Promise<unknown>
  getPluginSessionDoc(docName: string, options?: { conversationId?: number; pluginId?: string }): Promise<unknown>
  /** Provided only by composer-area extensions and their sub-slots. */
  composer?: ComposerController
  /** Current conversation ID (undefined for slots without conversation context, e.g. some settings.panel). */
  conversationId?: number
  /** Current host theme. */
  theme: 'light' | 'dark'
  /** Current host UI locale (normalized via HELMX_LOCALES / normalizeLocaleTag). */
  locale: HelmxLocale
  /** Minimal translator: resolves LocalizedText display copy for the current locale. */
  translate: LocaleTranslator
}

/**
 * Host shared modules importable by plugin client.tsx (the compiler virtualizes
 * them into `globalThis.__helmx_shared_ui` and `globalThis.__helmx_shared_plugin_client`,
 * sharing the same mechanism as React — never bundling a second React copy):
 *
 * 1. `@helmx/ui` (`UI_SHARED_EXPORTS`): standalone Quiet Surface Design System
 *    with zero dependency on plugin runtime contexts:
 *    - scope, state persistence & locale: UiScope / useUiScopeId / UiStateScope /
 *      usePersistedState / UiLocaleProvider / useUiLocale / useUiTranslator + protocol
 *      locale helpers (HELMX_LOCALES / DEFAULT_HELMX_LOCALE / isHelmxLocale /
 *      normalizeLocaleTag / parseLocalizedText / resolveLocalizedText /
 *      createLocaleTranslator);
 *    - accessibility & overlay primitives: Switch / Checkbox / Select / MultiSelect /
 *      Tabs family (Tabs / TabsList / TabsTrigger / TabsContent / TabCount / SegmentedControl) /
 *      Dialog family / ModalDialog / Popover family (incl. PopoverHeader / PopoverItem /
 *      useListKeyboardNav) / Tooltip family / DropdownMenu family /
 *      AlertDialog family / ConfirmDialog;
 *    - form, card, list & feedback primitives: ViewBoundary / Callout / StatusLight +
 *      STATUS_LIGHT_TONES / STATUS_LIGHT_PRIORITY / normalizeStatusLightTone /
 *      isKnownStatusLightStatus /
 *      Button / IconButton / Badge / ToggleChip / ToggleChipGroup / Kbd / Stack / Input / Textarea / Field /
 *      HelperText / ErrorText / Card / SelectCard / CardGrid / TriageCard / TriageCardGrid /
 *      TriageProjectPill / List / ListRow / WorkingSet* / MonoId / SearchBox / EmptyState / LoadingState;
 *    - layout shells: Screen / useScreenSidebarHosted / ScreenSection / ScreenToolbar /
 *      MasterDetail / BatchBar / DataTable / KvGrid / DetailDrawer / DockTray / DockTrayRow;
 *    - clipboard, icons & formatting: CopyButton / copyToClipboard / HelmxIcon /
 *      formatTime / formatCompactTimestamp / formatDurationMs / formatStopwatchMs /
 *      formatOffsetMs / resolveConversationTiming / formatBytes.
 *
 * 2. `@helmx/plugin-client` (`PLUGIN_CLIENT_SHARED_EXPORTS`, strictly disjoint from
 *    `UI_SHARED_EXPORTS`): pure plugin runtime hooks, inter-plugin slots & host-coupled widgets:
 *    - hooks: usePluginContext / usePluginLocale / usePluginTranslator / usePluginDoc /
 *      usePluginDocState / usePluginSessionDoc / usePluginSessionDocState /
 *      useToolActivity / useTimelineToolCalls / useConversations / useConversation /
 *      usePlugins / usePluginConfig / useScreenParams / useScreenDrawer /
 *      useHostModels / useHostNodes / useHostProfiles / useSharedNowMs / usePluginAction /
 *      usePluginCommand / usePanelShortcut / useComposerCommand;
 *    - host-coupled widgets & helpers: ModelPickerControl / formatModelShortName /
 *      resolveEffectiveThinkingLevel / resolveDefaultChainThinkingLevel /
 *      MarkdownView / MarkdownText / CodeBlockView / ToolCallDetails;
 *    - inter-plugin slot & scope wrappers: PluginSlot / PluginScope.
 */

/** Honest three-state lifecycle for reactive plugin doc / sessionDoc state hooks. */
export type PluginDocLoadStatus = 'loading' | 'ready' | 'error'

/** Reactive state returned by `usePluginDocState` and `usePluginSessionDocState`. */
export interface PluginDocState<T = unknown> {
  data: T | undefined
  status: PluginDocLoadStatus
  error?: string
  retry: () => void
}

/** usePlugins(): reactive snapshot of host plugin list and Screen contributions (SSE driven, no polling). */
export interface UsePluginsResult {
  /** Current plugin summaries of the host (kept in sync with SSE plugin.changed in real time). */
  plugins: PluginSummary[]
  /** Screen contribution list registered by currently enabled plugins (with owning pluginId). */
  screens: Array<{ pluginId: string; spec: ScreenSpec }>
}


// ---------------------------------------------------------------------------
// Host capability slices: read-only host facts shared with plugin views
// (reactively read through stable host handles — never as churning Context
// data members; an absent capability means "unknown", never fabricated data)
// ---------------------------------------------------------------------------

/**
 * Normalized per-model view of the host model catalog: the exact shape the
 * host derives from `GET /api/models` (single implementation of the
 * normalization stays in the host; the SDK forwards the same reference, never
 * a copy or a mock). Contract single source of this shape — web may alias its
 * legacy descriptor to it, parallel field sets are forbidden.
 */
export interface HostModelEntry {
  /** Full `'provider/modelId'` reference (the value stored in configs / overrides). */
  id: string
  provider: string
  modelId: string
  /** false = listed in the catalog but currently unusable (render dimmed), not "removed". */
  available: boolean
  /** Host-side model disable-filter annotation (independent from `available`). */
  disabled?: boolean
  /** Display label (defaults to modelId). */
  label?: string
  /** Capability table of thinking levels in display order; carries no profile-effective values. */
  thinkingLevels: readonly string[]

  /** Real known model context window (tokens); omitted when unknown. */
  contextWindow?: number
  /** Model execution mode (omitted when `'llm'`; explicitly `'agent_turn'` for stateful agent-turn providers). */
  executionMode?: ModelExecutionMode
  /** Optional default compute node ID hint declared by a runtime provider model. */
  defaultNodeId?: string
  /** Optional default working directory hint declared by a runtime provider model. */
  defaultCwd?: string
  /** Optional external turn trace sessionDoc source declared by the registering plugin provider. */
  turnTrace?: ModelTurnTraceSource
}

/**

 * useHostModels(): reactive read-only model catalog slice — normalized
 * entries plus the global default chain (the top-level fields of
 * `ModelCatalog`; per-model thinking levels are already embedded in each
 * entry, so the catalog's separate `thinkingLevels` map is not carried). The
 * slice is a faithful read-only view of one `GET /api/models` response.
 * `undefined` = the capability is not injected or the catalog has not
 * finished its first load (render unknown/loading and disable selection,
 * never a fabricated empty catalog); a slice with `models: []` = loaded and
 * genuinely empty — the two states are strictly distinct. Dynamic refresh,
 * when offered, is the handle's optional refreshModels action.
 */
export interface HostModelsSlice extends Omit<ModelCatalog, 'models' | 'thinkingLevels'> {
  models: ReadonlyArray<HostModelEntry>
}

/**
 * useHostNodes(): reactive read-only compute node list slice (`GET /api/nodes` /
 * SSE `snapshot.nodes` + `node.changed`; never exposes node access tokens).
 * Preserves the same honest three-state semantics as `HostModelsSlice`:
 * `undefined` = capability is not injected or initial load has not completed
 * (render unknown/loading and disable selection, never fabricate an empty list);
 * `[]` = loaded and genuinely empty.
 */
export type HostNodesSlice = ReadonlyArray<NodeInfo>

/**
 * useHostProfiles(): reactive read-only Profile catalog slice (`GET /api/profiles` /
 * SSE `profile.changed`; excludes `SYSTEM.md` bodies).
 * Preserves the same honest three-state semantics as `HostModelsSlice`:
 * `undefined` = capability is not injected or initial load has not completed
 * (render unknown/loading and disable selection, never fabricate an empty list);
 * `[]` = loaded and genuinely empty.
 */
export type HostProfilesSlice = ReadonlyArray<Profile>

/** Execution status of a timeline tool call summary. */
export type TimelineToolCallStatus = 'running' | 'done' | 'error'

/**
 * Lightweight, toolName-sharded summary of one tool call in the active timeline
 * (returned by `useTimelineToolCalls(toolName)`).
 * Omits bulky `result` text and truncation payloads; carries only bounded UI metadata.
 */
export interface TimelineToolCallSummary {
  callId: string
  toolName: string
  /** Chronological 0-based position of this tool call within the loaded timeline. */
  index: number
  status: TimelineToolCallStatus
  input?: unknown
  /** Bounded UI metadata persisted on toolResult.details (never carries raw result text). */
  presentationMeta?: Readonly<Record<string, unknown>>
}

/** GET /api/plugins/:id/client.mjs response metadata (HTTP error envelope on failure, never JS). */
export interface PluginClientModuleInfo {
  pluginId: string
  /** Requested module relative path. */
  module: string
  /** Build artifact content hash (including all local dependencies; recompiled when sources change). */
  contentHash: string
}

/** Host reserved in-conversation slash command triggers (plugin command.slash must not occupy them). */
export const RESERVED_SLASH_COMMANDS = ['new', 'clear', 'compact'] as const

/** Single source of truth of runtime symbols exported by @helmx/ui for plugin client.tsx and web consumers. */
export const UI_SHARED_EXPORTS = [
  'UiScope',
  'useUiScopeId',
  'UiStateScope',
  'usePersistedState',
  'UiLocaleProvider',
  'useUiLocale',
  'useUiTranslator',
  'HELMX_LOCALES',
  'DEFAULT_HELMX_LOCALE',
  'isHelmxLocale',
  'normalizeLocaleTag',
  'parseLocalizedText',
  'resolveLocalizedText',
  'createLocaleTranslator',
  'Switch',
  'Checkbox',
  'Select',
  'MultiSelect',
  'Tabs',
  'TabsList',
  'TabsTrigger',
  'TabsContent',
  'TabCount',
  'SegmentedControl',
  'TabStrip',
  'openTab',
  'pinTab',
  'activateTab',
  'reorderTab',
  'closeTab',
  'closeOtherTabs',
  'closeTabsToRight',
  'closeAllClosableTabs',
  'pruneTabs',
  'updateTabMeta',
  'computeKeptAliveKeys',
  'Dialog',
  'DialogPortal',
  'DialogOverlay',
  'DialogContent',
  'DialogTitle',
  'DialogDescription',
  'DialogClose',
  'DialogTrigger',
  'isImeComposingEvent',
  'ModalDialog',
  'Popover',
  'PopoverRoot',
  'PopoverTrigger',
  'PopoverAnchor',
  'PopoverPortal',
  'PopoverClose',
  'PopoverContent',
  'PopoverHeader',
  'PopoverItem',
  'CompletionPopoverShell',
  'useListKeyboardNav',
  'useArrowItemNavigation',
  'Tooltip',
  'TooltipProvider',
  'TooltipRoot',
  'TooltipTrigger',
  'TooltipContent',
  'DropdownMenu',
  'DropdownMenuRoot',
  'DropdownMenuTrigger',
  'DropdownMenuPortal',
  'DropdownMenuContent',
  'DropdownMenuItem',
  'DropdownMenuSeparator',
  'DropdownMenuLabel',
  'DropdownMenuGroup',
  'PointDropdownMenu',
  'isEditableContextMenuTarget',
  'isKeyboardContextMenuEvent',
  'shouldBypassContextMenu',
  'resolveKeyboardContextMenuPoint',
  'resolveContextMenuPoint',
  'useContextMenuTrigger',
  'AlertDialog',
  'AlertDialogPortal',
  'AlertDialogOverlay',
  'AlertDialogContent',
  'AlertDialogTitle',
  'AlertDialogDescription',
  'AlertDialogAction',
  'AlertDialogCancel',
  'AlertDialogTrigger',
  'ConfirmDialog',
  'KeepAliveBoundary',
  'useKeepAliveBoundary',
  'useKeepAliveCleanup',
  'ViewBoundary',
  'Callout',
  'StatusLight',
  'TimelineRow',
  'TimelineRowAction',
  'ModelBadge',
  'ExecutionCard',
  'STATUS_LIGHT_TONES',
  'STATUS_LIGHT_PRIORITY',
  'normalizeStatusLightTone',
  'isKnownStatusLightStatus',
  'Button',
  'IconButton',
  'SplitButton',
  'Badge',
  'ToggleChip',
  'ToggleChipGroup',
  'Kbd',
  'Stack',
  'Input',
  'Textarea',
  'MarkdownEditor',
  'MarkdownFrontmatterCard',
  'extractMarkdownFrontmatter',
  'composeMarkdownWithFrontmatter',
  'TemplateSlotBuilderPopover',
  'preloadMarkdownEditorRuntime',
  'createMarkdownEditorLoader',
  'Field',
  'HelperText',
  'ErrorText',
  'Card',
  'SelectCard',
  'CardGrid',
  'TriageCard',
  'TriageCardGrid',
  'TriageProjectPill',
  'TRIAGE_CARD_SELECTOR',
  'TRIAGE_CARD_TRIGGER_SELECTOR',
  'TRIAGE_CARD_ACTION_SELECTOR',
  'List',
  'ListRow',
  'WorkingSetActionBar',
  'WorkingSetControlRow',
  'WorkingSetGroupTrigger',
  'WorkingSetSection',
  'WorkingSetList',
  'WorkingSetRow',
  'WORKING_SET_SECTION_HEAD_SELECTOR',
  'WORKING_SET_SECTION_TOGGLE_SELECTOR',
  'WORKING_SET_ROW_SELECTOR',
  'WORKING_SET_ROW_TRIGGER_SELECTOR',
  'WORKING_SET_ROW_ACTION_SELECTOR',
  'MonoId',
  'SearchBox',
  'EmptyState',
  'LoadingState',
  'Screen',
  'useScreenSidebarHosted',
  'useScreenTabHost',
  'ScreenSection',
  'ScreenToolbar',
  'PaneToolbar',
  'SelectionAskBar',
  'useSelectionAsk',
  'MasterDetail',
  'BatchBar',
  'DataTable',
  'KvGrid',
  'DetailDrawer',
  'DockTray',
  'DockTrayRow',
  'ZoomPanStage',
  'DiffView',
  'buildTextDiffHunks',
  'computeWordDiffSegments',
  'decorateDiffHunks',
  'CopyButton',
  'copyToClipboard',
  'HelmxIcon',
  'formatTime',
  'formatCompactTimestamp',
  'formatDurationMs',
  'formatStopwatchMs',
  'formatOffsetMs',
  'resolveConversationTiming',
  'formatBytes',
  'normalizeProjectPathKey',
  'formatProjectPathLabel',
  'formatShortcutDisplay',
  'isPinnedOpenClick',
  'isSplitOpenClick',
  'isSplitOpenKey',
  'createNavigableItemHandlers',
  'useHorizontalSwipe',
  'useTabSwipe',
] as const

/** Single source of truth of runtime symbols exported by @helmx/plugin-client for plugin client.tsx (disjoint from UI_SHARED_EXPORTS). */
export const PLUGIN_CLIENT_SHARED_EXPORTS = [
  'usePluginContext',
  'usePluginLocale',
  'usePluginTranslator',
  'usePluginDoc',
  'usePluginDocState',
  'usePluginSessionDoc',
  'usePluginSessionDocState',
  'useToolActivity',
  'useTimelineToolCalls',
  'useConversations',
  'useConversation',
  'usePlugins',
  'usePluginConfig',
  'useScreenParams',
  'useScreenDrawer',
  'useHostModels',
  'useHostNodes',
  'useHostProfiles',
  'useSharedNowMs',
  'usePluginAction',
  'ModelPickerControl',
  'SchemaFieldControl',
  'SchemaForm',
  'TemplateSlotComposer',
  'resolveTemplateSlotComposerCopy',
  'mergeTemplateSlotComposerCopy',
  'parsePromptTemplate',
  'hasTemplateSlots',
  'createTemplateSession',
  'updateTemplateSessionValue',
  'renderTemplateText',
  'findFirstMissingRequiredSlot',
  'isTemplateUntouched',
  'findTemplateSlotOccurrences',
  'formatTemplateSlotToken',
  'DirectoryPickerModal',
  'DirectoryInput',
  'formatModelShortName',
  'resolveEffectiveThinkingLevel',
  'resolveDefaultChainThinkingLevel',
  'resolveModelPickerCopy',
  'resolveSchemaFieldCopy',
  'resolveSchemaFormCopy',
  'mergeSchemaFormCopy',
  'SCHEMA_FORM_ENUM_UNSET_VALUE',
  'allowsUnsetChoice',
  'toSchemaFieldSpec',
  'resolveSchemaFieldPlaceholder',
  'extractSchemaFormFields',
  'buildSchemaFormInitialState',
  'buildSchemaFormInitialValues',
  'validateAndBuildSchemaFormPayload',
  'serializeSchemaFormValuesToJson',
  'hydrateSchemaFormValuesFromJson',
  'resolveBrowseNodeTarget',
  'resolveDirectoryPickerCopy',
  'cleanStringListValues',
  'usePanelShortcut',
  'usePluginCommand',
  'useComposerCommand',
  'PluginSlot',
  'PluginScope',
  'MarkdownView',
  'MarkdownText',
  'CodeBlockView',
  'ToolCallDetails',
] as const
