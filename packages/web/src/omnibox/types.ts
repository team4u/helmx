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
export type OmniboxKind = 'tab' | 'page' | 'setting' | 'command' | 'conversation' | 'message' | 'resource'
export type OmniboxGroupKey =
  | 'top-hit' | 'activity-needs' | 'activity-done' | 'activity-running'
  | 'open-tabs' | 'closed-tabs' | 'surface-context' | 'context' | 'recent' | 'quick'
  | 'pages' | 'commands' | 'conversations' | 'resources' | 'files' | 'messages'
export type OmniboxSectionOrderKey = 'pages' | 'commands' | 'conversations' | 'resources' | 'files' | 'messages'
export type OmniboxZone = 'top' | 'sync' | 'async'
export type OmniboxBadgeTone = 'neutral' | 'ok' | 'warn' | 'accent'

export interface OmniboxStatusBadge { label: string; tone?: OmniboxBadgeTone }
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
  noticeLevel?: 'info' | 'success'
}
export type OmniboxIntent =
  | { type: 'new-topic'; blank?: boolean }
  | { type: 'activate-tab'; tabKey: string; splitTarget?: ResolvedTarget }
  | { type: 'reopen-closed-tab'; tabKey: string; splitTarget?: ResolvedTarget }
  | { type: 'navigate'; target: ResolvedTarget; focusAnchor?: string; highlightEntryId?: number }
  | { type: 'workbench'; tab: string; conversationId?: number; params?: Record<string, unknown> }
  | { type: 'run'; run: () => void; skipCloseAutoFocus?: boolean }
  | { type: 'preview'; pluginId: string; spec: CommandSpec }
  | { type: 'workspace-file'; conversationId: number; path: string; startLine?: number; endLine?: number }
  | OmniboxPluginActionIntent

export interface OmniboxSecondaryAction { label: string; icon?: string; intent: OmniboxIntent }
export interface OmniboxSearchTerms {
  primary: ReadonlyArray<string>
  breadcrumb?: ReadonlyArray<string>
  aliases?: ReadonlyArray<string>
  exactTokens?: ReadonlyArray<string>
}
export interface SearchHighlightSpan { start: number; end: number }
export interface HighlightSegment { text: string; highlighted: boolean }
export interface OmniboxProviderModelHint { id: string; name: string }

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
  readonly previewConversationId?: number
  readonly erroredConversationIds?: ReadonlyArray<number>
  readonly unreadConversationId?: number
  readonly pluginId?: string
  readonly pluginItemId?: string
  readonly markRead?: ScreenActivityMarkReadSpec
}

export interface OmniboxSettingIntentSwap {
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
  metaText?: string
  icon?: string
  statusBadge?: OmniboxStatusBadge
  shortcut?: string
  searchTerms: OmniboxSearchTerms
  intent: OmniboxIntent
  secondaryAction?: OmniboxSecondaryAction
  conv?: ConversationSummary
  snippetHighlights?: ReadonlyArray<SearchHighlightSpan>
  titleHighlights?: ReadonlyArray<SearchHighlightSpan>
  subtitleHighlights?: ReadonlyArray<SearchHighlightSpan>
  isAsync?: boolean
  providerScore?: number
  affinity?: OmniboxItemAffinity
  contextMatch?: OmniboxContextMatch
  emptyStateVisible?: boolean
  recentEligible?: boolean
  providerModels?: ReadonlyArray<OmniboxProviderModelHint>
  settingIntentSwap?: OmniboxSettingIntentSwap
  workspaceTabKey?: string
  workspaceTabActive?: boolean
  workspaceTabClosable?: boolean
  workspaceTabPreview?: boolean
  workspaceTabDirty?: boolean
  workspaceTabStatusTone?: StatusLightTone
  workspaceTabStatusLabel?: string
  workspaceTabMruRank?: number
  groupedSubtitle?: string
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
  sectionId?: string
  icon?: string
  count?: number
  zone: OmniboxZone
  items: OmniboxItem[]
  totalCount: number
  viewAllScope?: DedicatedOmniboxScope
  title?: string
  filterToSurfaceAction?: { label: string }
  directoryAction?: { label: string; target: ResolvedTarget }
  sectionAction?: { id: 'mark-all-done-read'; label: string }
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
  exactConversationId: number | null
  numericId: number | null
  hasSettingIntent: boolean
}

export interface OmniboxNavigationDispatch {
  target: ResolvedTarget
  split: boolean
  focusAnchor?: string
  highlightEntryId?: number
}

export type OmniboxEscapeAction =
  | 'ignore-ime' | 'cancel-rename' | 'close-preview' | 'clear-query'
  | 'clear-context-only' | 'reset-scope' | 'close-modal'

export interface OmniboxPreviewCommand { pluginId: string; spec: CommandSpec }

export function resolveIntentNavigation(
  intent: OmniboxIntent,
  activePanel: FocusedPanel,
  forceSplit: boolean,
): OmniboxNavigationDispatch | null {
  if (intent.type === 'activate-tab' || intent.type === 'reopen-closed-tab') {
    return forceSplit && intent.splitTarget !== undefined ? { target: intent.splitTarget, split: true } : null
  }
  if (intent.type !== 'navigate') return null
  return {
    target: intent.target,
    split: forceSplit || activePanel === 'split',
    ...(intent.focusAnchor !== undefined ? { focusAnchor: intent.focusAnchor } : {}),
    ...(intent.highlightEntryId !== undefined ? { highlightEntryId: intent.highlightEntryId } : {}),
  }
}
