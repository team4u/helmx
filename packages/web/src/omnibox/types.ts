/**
 * Unified data contract for the clean-slate Helmx Omnibox (zero React / DOM deps).
 * Replaces the legacy PaletteCommandRow | PaletteSearchHitRow split with a single
 * OmniboxItem model carrying weighted search terms, context affinity metadata,
 * typed intents, optional secondary actions, and sync/async zone metadata.
 */
import type { StatusLightTone } from '@helmx/ui'
import type {
  CommandSpec,
  ConversationSummary,
  OmniboxContextMatch,
  OmniboxSurfaceKind,
  ScreenActivityMarkReadSpec,
} from '@helmx/protocol/browser'
import type { FocusedPanel, ResolvedTarget } from '../lib/types.js'

export const OMNIBOX_SCOPES = ['all', 'activity', 'tabs', 'conversations', 'pages', 'commands'] as const
export type OmniboxScope = (typeof OMNIBOX_SCOPES)[number]
export type DedicatedOmniboxScope = Exclude<OmniboxScope, 'all'>

export type OmniboxKind =
  | 'tab'
  | 'page'
  | 'setting'
  | 'command'
  | 'conversation'
  | 'message'
  | 'resource'

export type OmniboxGroupKey =
  | 'top-hit'
  | 'activity-needs'
  | 'activity-done'
  | 'activity-running'
  | 'open-tabs'
  | 'closed-tabs'
  | 'surface-context'
  | 'context'
  | 'recent'
  | 'quick'
  | 'pages'
  | 'commands'
  | 'conversations'
  | 'resources'
  | 'files'
  | 'messages'

export type OmniboxSectionOrderKey =
  | 'pages'
  | 'commands'
  | 'conversations'
  | 'resources'
  | 'files'
  | 'messages'

export type OmniboxZone = 'top' | 'sync' | 'async'

export type OmniboxBadgeTone = 'neutral' | 'ok' | 'warn' | 'accent'

export interface OmniboxStatusBadge {
  label: string
  tone?: OmniboxBadgeTone
}

export interface OmniboxItemAffinity {
  surfaces?: ReadonlyArray<OmniboxSurfaceKind>
  pluginId?: string
  screenId?: string
  screenIds?: ReadonlyArray<string>
  conversationId?: number
  profileId?: string
  entityId?: string
}

export interface OmniboxActionConfirm {
  title: string
  description?: string
  confirmText?: string
  danger?: boolean
}

export interface OmniboxPluginActionIntent {
  type: 'plugin-action'
  pluginId: string
  actionId: string
  input?: Record<string, unknown>
  confirm?: OmniboxActionConfirm
  successNotice?: string
}

export type OmniboxIntent =
  | {
      type: 'activate-tab'
      tabKey: string
      /** Optional target used ONLY when the user explicitly requests split (`Mod+Enter`). */
      splitTarget?: ResolvedTarget
    }
  | {
      type: 'reopen-closed-tab'
      tabKey: string
      /** Optional target used ONLY when the user explicitly requests split (`Mod+Enter`). */
      splitTarget?: ResolvedTarget
    }
  | {
      type: 'navigate'
      target: ResolvedTarget
      focusAnchor?: string
      highlightEntryId?: string
    }
  | {
      type: 'workbench'
      tab: string
      conversationId?: number
      params?: Record<string, unknown>
    }
  | {
      type: 'run'
      run: () => void
      /** Prevents Dialog onCloseAutoFocus from reclaiming focus when the command focuses another target (e.g. composer, shortcuts modal, model picker). */
      skipCloseAutoFocus?: boolean
    }
  | {
      type: 'preview'
      pluginId: string
      spec: CommandSpec
    }
  | {
      type: 'workspace-file'
      conversationId: number
      path: string
      startLine?: number
      endLine?: number
    }
  | OmniboxPluginActionIntent

export interface OmniboxSecondaryAction {
  label: string
  icon?: string
  intent: OmniboxIntent
}

export interface OmniboxSearchTerms {
  /** Primary display titles & canonical labels across all locales (highest weight). */
  primary: ReadonlyArray<string>
  /** Breadcrumb / parent center / owning plugin names across all locales (medium weight). */
  breadcrumb?: ReadonlyArray<string>
  /** Descriptions, keywords, child model IDs, CLI paths, slash words, tags (lower weight). */
  aliases?: ReadonlyArray<string>
  /** Exact triggers eligible for Top Hit promotion (e.g. '/plan', canonical IDs). */
  exactTokens?: ReadonlyArray<string>
}

export interface SearchHighlightSpan {
  /** Inclusive UTF-16 start offset. */
  start: number
  /** Exclusive UTF-16 end offset (end > start). */
  end: number
}

export interface HighlightSegment {
  text: string
  highlighted: boolean
}

export interface OmniboxProviderModelHint {
  id: string
  name: string
}

export interface OmniboxActivityMeta {
  readonly bucket: 'needs_attention' | 'unread_done' | 'running'
  readonly sourceKind: 'conversation' | 'plugin'
  readonly statusTone: Exclude<StatusLightTone, 'aborted' | 'pending' | 'idle'>
  readonly statusLabel: string
  readonly sourceLabel: string
  readonly detail?: string
  readonly updatedAt?: number
  readonly openTabKey: string | null
  readonly rootConversationId?: number
  readonly rootTitle?: string
  readonly targetConversationId?: number
  /** Focused conversation ID for preview (e.g. errored representative child when `hasError && !hasWaiting`). */
  readonly previewConversationId?: number
  /** All errored conversation IDs in this tree (for whole-tree `clearError` CAS acknowledgement). */
  readonly erroredConversationIds?: ReadonlyArray<number>
  /** Root conversation ID eligible for `unread: false` mark-read. */
  readonly unreadConversationId?: number
  readonly pluginId?: string
  readonly pluginItemId?: string
  readonly markRead?: ScreenActivityMarkReadSpec
}

/**
 * Declarative intent swap for single-entity dedup items (e.g., Profiles,
 * screen-bearing Plugins) when browsing the Pages scope or querying with
 * settings/configuration intent.
 */
export interface OmniboxSettingIntentSwap {
  /** When true, also swaps primary/secondary when browsing the `pages` scope (e.g. Profiles). When false/omitted, swaps only on explicit setting/config query intent (e.g. plugin Screens). */
  swapInPagesScope?: boolean
  title?: string
  subtitle?: string
  intent: OmniboxIntent
  secondaryAction: OmniboxSecondaryAction
}

export interface OmniboxItem {
  id: string
  kind: OmniboxKind
  scope: DedicatedOmniboxScope
  group: OmniboxGroupKey
  title: string
  breadcrumb?: ReadonlyArray<string>
  subtitle?: string
  /** Optional trailing monospace metadata (e.g. `#42` on conversations/messages). */
  metaText?: string
  icon?: string
  statusBadge?: OmniboxStatusBadge
  shortcut?: string
  searchTerms: OmniboxSearchTerms
  intent: OmniboxIntent
  secondaryAction?: OmniboxSecondaryAction
  conv?: ConversationSummary
  /** Backend-provided UTF-16 highlight spans on message snippets (empty array = honest no-highlight). */
  snippetHighlights?: ReadonlyArray<SearchHighlightSpan>
  /** Computed UTF-16 highlight spans on `title` for the current query. */
  titleHighlights?: ReadonlyArray<SearchHighlightSpan>
  /** Computed UTF-16 highlight spans on `subtitle` for non-message items. */
  subtitleHighlights?: ReadonlyArray<SearchHighlightSpan>
  /** True for asynchronous backend hits (search or suggest). */
  isAsync?: boolean
  /** Backend provider relevance score (0..100). */
  providerScore?: number
  /** Declarative surface/entity affinity used by the unified matcher & ranker (zero plugin-ID hardcoding). */
  affinity?: OmniboxItemAffinity
  /** Explicit context match tier stamped by backend `/api/omnibox/search` or `/api/omnibox/suggest`. */
  contextMatch?: OmniboxContextMatch
  /** Whether this item appears in the curated empty-state view for `all` scope. */
  emptyStateVisible?: boolean
  /** Whether selecting this item records it for empty-state Recent recall. */
  recentEligible?: boolean
  /** Child model descriptors on provider entries for reverse model-to-provider search notes. */
  providerModels?: ReadonlyArray<OmniboxProviderModelHint>
  /** Optional primary/secondary swap under Pages scope or setting/config intent. */
  settingIntentSwap?: OmniboxSettingIntentSwap
  /** Canonical workspace tab key when this item maps to an open/closed workspace tab. */
  workspaceTabKey?: string
  /** True when this item is the currently active primary workspace tab. */
  workspaceTabActive?: boolean
  /** True when this item corresponds to a currently open, non-fixed closable workspace tab (`Alt+W`). */
  workspaceTabClosable?: boolean
  /** True when the open workspace tab is in unpinned preview state. */
  workspaceTabPreview?: boolean
  /** True when the open workspace tab has unsaved local edits / draft. */
  workspaceTabDirty?: boolean
  /** Live status tone on non-conversation open workspace tabs (e.g. multi-doc `itemStatus`). */
  workspaceTabStatusTone?: StatusLightTone
  /** Accessible status label paired with `workspaceTabStatusTone`. */
  workspaceTabStatusLabel?: string
  /** MRU position across open workspace tabs (`0` = active, `1` = previous active, ...). */
  workspaceTabMruRank?: number
  /** Deduplicated subtitle used inside grouped `tabs` sections (omits redundant app prefix). */
  groupedSubtitle?: string
  /** Structured Global Activity metadata (powers `activity` scope bucketing & tree/plugin preview). */
  activity?: OmniboxActivityMeta
}

export interface OmniboxTabGroupBucket {
  id: string
  label: string
  icon?: string
  itemKeys: ReadonlyArray<string>
  directoryLabel?: string
  directoryTarget?: ResolvedTarget
}

export interface OmniboxSection {
  key: OmniboxGroupKey
  /** Optional unique React key override when multiple sections share the same `key` (e.g. grouped `tabs`). */
  sectionId?: string
  /** Optional Lucide icon shown before the section heading. */
  icon?: string
  /** Optional count rendered beside the section heading (e.g. semantic tab groups). */
  count?: number
  zone: OmniboxZone
  items: OmniboxItem[]
  /** Full number of matched items before Top-K truncation in `all` scope. */
  totalCount: number
  /** Dedicated scope tab to jump to when truncated (renders "View all N · Tab"). */
  viewAllScope?: DedicatedOmniboxScope
  /** Optional custom section header title (e.g. derived from `activeSurface.label` for `surface-context`). */
  title?: string
  /** Optional inline toggle button on the `surface-context` section header to activate Context Pill filtering. */
  filterToSurfaceAction?: {
    label: string
  }
  /** Optional trailing directory shortcut on multi-doc tab group headers. */
  directoryAction?: {
    label: string
    target: ResolvedTarget
  }
  /** Optional inline header action (e.g. `Mark all read` on `activity-done` bucket). */
  sectionAction?: {
    id: 'mark-all-done-read'
    label: string
  }
}

export type OmniboxScopeCounts = Record<OmniboxScope, number>

export type OmniboxPrefixMode = '>' | '#' | null

export interface ParsedOmniboxQuery {
  raw: string
  trimmed: string
  prefixMode: OmniboxPrefixMode
  effectiveScope: OmniboxScope
  searchText: string
  searchLower: string
  tokens: ReadonlyArray<string>
  /** Exact `#123` conversation pin (only when raw trimmed is `#<positive-int>`). */
  exactConversationId: number | null
  /** Plain positive integer query (e.g. `123`). */
  numericId: number | null
  /** True when the user's query expresses configuration/settings intent. */
  hasSettingIntent: boolean
}

export interface OmniboxNavigationDispatch {
  target: ResolvedTarget
  split: boolean
  focusAnchor?: string
  highlightEntryId?: string
}

export type OmniboxEscapeAction =
  | 'ignore-ime'
  | 'cancel-rename'
  | 'close-preview'
  | 'clear-query'
  | 'clear-context-only'
  | 'reset-scope'
  | 'close-modal'

export interface OmniboxPreviewCommand {
  pluginId: string
  spec: CommandSpec
}

export function resolveIntentNavigation(
  intent: OmniboxIntent,
  activePanel: FocusedPanel,
  forceSplit: boolean,
): OmniboxNavigationDispatch | null {
  if (intent.type === 'activate-tab' || intent.type === 'reopen-closed-tab') {
    if (forceSplit && intent.splitTarget !== undefined) {
      return {
        target: intent.splitTarget,
        split: true,
      }
    }
    return null
  }
  if (intent.type !== 'navigate') return null
  return {
    target: intent.target,
    split: forceSplit || activePanel === 'split',
    ...(intent.focusAnchor !== undefined ? { focusAnchor: intent.focusAnchor } : {}),
    ...(intent.highlightEntryId !== undefined ? { highlightEntryId: intent.highlightEntryId } : {}),
  }
}
